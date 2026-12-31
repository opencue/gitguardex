// Merge gate for `gx ship` / `gx branch finish --gate-review`.
//
// One pass, no AI review: push, open or reuse the PR, close the review threads
// GitGuardex itself left open, mark the PR ready, wait for green CI and GitHub's
// own "mergeable" verdict, then let the caller merge. It throws to block, and the
// finish() catch then skips the merge for that branch. Synchronous, to match
// finish(). `gx pr-review` still reviews on request; it never holds a merge.

const { run } = require('../core/runtime');
const { TOOL_NAME } = require('../context');
const pr = require('../pull-request/index');
const prReview = require('../review/pull-request');
const { mapWorktreePathsByBranch } = require('../git');

const DEFAULT_GATE_TIMEOUT_SECONDS = 1800; // 30 min — CI can be slow.
const DEFAULT_GATE_POLL_SECONDS = 15;
const DEFAULT_NO_CHECKS_GRACE_SECONDS = 60; // let CI register check runs after promote.
// A fast bot status can be green, or GitHub can say BLOCKED, before the real
// check runs exist. The gate accepts neither verdict earlier than this.
const CHECK_REGISTRATION_SECONDS = 60;
const DEFAULT_PR_HEAD_TIMEOUT_SECONDS = 60;
const DEFAULT_PR_HEAD_POLL_SECONDS = 2;
// GitHub mergeStateStatus values that mean "mergeable under current protection".
const MERGEABLE_STATES = new Set(['CLEAN', 'HAS_HOOKS']);
// mergeStateStatus values that mean "GitHub will not allow this merge as-is".
// UNSTABLE = a non-required check is failing/pending; BLOCKED = required review/
// check unmet; DIRTY = conflicts; BEHIND = base moved. All fail closed.
const BLOCKED_STATES = new Set(['DIRTY', 'BLOCKED', 'BEHIND', 'UNSTABLE']);

function disabledActionsFallback(repoRoot) {
  const config = run('git', ['config', '--local', '--type=bool', '--get', 'multiagent.ciFallbackWhenDisabled'], {
    cwd: repoRoot, allowFailure: true,
  });
  return config.status === 0 && String(config.stdout || '').trim() === 'true'
    && pr.githubActionsWorkflowsDisabled(repoRoot);
}

function gateLog(message) {
  console.log(`[${TOOL_NAME}] [gate] ${message}`);
}

function reportProgress(progress, method, stage, detail) {
  if (progress && typeof progress[method] === 'function') {
    progress[method](stage, detail);
  }
}

function requireGhAction(result, failureMessage) {
  if (result && result.ok === false) {
    throw new Error(`${failureMessage}${result.output ? `\n${result.output}` : ''}`);
  }
}

/** The commit checked out in `cwd`, or '' when git cannot answer. */
function readHeadSha(cwd) {
  const result = run('git', ['-C', cwd, 'rev-parse', 'HEAD'], { cwd, allowFailure: true });
  return result.status === 0 ? String(result.stdout || '').trim() : '';
}

function readBaseSha(cwd, baseBranch) {
  const result = run(
    'git',
    ['-C', cwd, 'ls-remote', '--exit-code', 'origin', `refs/heads/${baseBranch}`],
    {
      cwd,
      allowFailure: true
    }
  );
  return result.status === 0
    ? String(result.stdout || '')
        .trim()
        .split(/\s+/)[0]
    : '';
}

/** Worktree holding `branch`, or `repoRoot` when git cannot tell us. */
function resolveWorktreeForBranch(repoRoot, branch) {
  try {
    return mapWorktreePathsByBranch(repoRoot).get(branch) || repoRoot;
  } catch (_error) {
    return repoRoot;
  }
}

/** Wait until GitHub exposes the pushed commit before fetching the PR diff. */
function waitForPullRequestHead(repoRoot, branch, expectedHeadSha, options = {}) {
  const expected = String(expectedHeadSha || '').trim();
  if (!expected) return { status: 'missing-head' };

  const timeoutSeconds = options.timeoutSeconds || DEFAULT_PR_HEAD_TIMEOUT_SECONDS;
  const pollSeconds = options.pollSeconds || DEFAULT_PR_HEAD_POLL_SECONDS;
  const sleep = options.sleep || ((seconds) => run('sleep', [String(seconds)], { cwd: repoRoot }));
  const now = options.now || (() => Date.now());
  // Avoid fetching the full statusCheckRollup on every 2-second poll.
  const getStatus = options.getStatus || ((r, b) => pr.getPrHeadOid(r, b));
  const deadline = now() + timeoutSeconds * 1000;
  let snapshot;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    snapshot = getStatus(repoRoot, branch);
    if (snapshot && options.expectBase && snapshot.base !== options.expectBase) {
      return { status: 'wrong-base', pr: snapshot };
    }
    if (snapshot?.headSha === expected) return { status: 'current', pr: snapshot };
    if (now() >= deadline) {
      return snapshot ? { status: 'stale-head', pr: snapshot } : { status: 'no-pr' };
    }
    sleep(pollSeconds);
  }
}

/**
 * Poll the PR's CI until it settles. Fail-closed: red checks, timeout, or a
 * check-less PR (after a grace window) all return a non-green status the caller
 * turns into a block. A just-promoted PR whose checks have not registered yet
 * keeps polling rather than being misread as check-less.
 *
 * With checkNames, wait for the configured names and accept GitHub's
 * mergeable UNSTABLE verdict. Wait for pending test merge checks and accept
 * their success directly when GitHub reports the PR is mergeable.
 *
 * Default fail-closed semantics:
 *  - any failed OR cancelled check blocks (a cancelled required check is NOT a pass);
 *  - GitHub's mergeStateStatus is authoritative — BLOCKED/DIRTY/BEHIND/UNSTABLE block;
 *  - when GitHub gives no verdict (mss absent/UNKNOWN) we require EVERY check to be an
 *    explicit success (no `other` states like ACTION_REQUIRED slipping through);
 *  - a check-less PR is only declared `no-checks` after a grace window, so a freshly
 *    promoted PR whose checks have not registered yet is not misread.
 *
 * @returns {{status: 'green'|'checks-failed'|'merge-blocked'|'no-checks'|'stale-head'|'wrong-base'|'timeout'|'no-pr', pr?: object, mergeChecksPassed?: boolean}}
 */
function waitForGreenCi(repoRoot, branch, options = {}) {
  const timeoutSeconds = options.timeoutSeconds || DEFAULT_GATE_TIMEOUT_SECONDS;
  const pollSeconds = options.pollSeconds || DEFAULT_GATE_POLL_SECONDS;
  const requireChecks = options.requireChecks !== false;
  const graceSeconds = options.noChecksGraceSeconds || DEFAULT_NO_CHECKS_GRACE_SECONDS;
  const sleep = options.sleep || ((seconds) => run('sleep', [String(seconds)], { cwd: repoRoot }));
  const now = options.now || (() => Date.now());
  const checkNames = options.checkNames?.length ? new Set(options.checkNames) : null;
  const getStatus = options.getStatus || ((r, b) => pr.getPullRequestStatus(r, b, checkNames));
  // Commit this wait is allowed to judge. Set when the run itself pushed (an
  // auto-fix round), where the checks GitHub reports can still belong to the
  // commit that push replaced.
  const expectHeadSha = String(options.expectHeadSha || '').trim();
  const expectBase = options.expectBase;
  // Checks already failing on the base branch. Empty (the default) reproduces
  // the original absolute-green behavior exactly.
  const baseline = options.baselineFailures instanceof Set ? options.baselineFailures : new Set();
  const baselineMode = baseline.size > 0;
  // In baseline and named-check modes, UNSTABLE can describe an optional
  // check outside the gate's scope. GitHub still enforces required checks.
  // BLOCKED is only trusted when all failed checks are known baseline failures
  // and GitHub still says the branch is mergeable; DIRTY/BEHIND stay blocking
  // either way.
  const blockedStates = baselineMode || checkNames
    ? new Set([...BLOCKED_STATES].filter((state) => state !== 'UNSTABLE'))
    : BLOCKED_STATES;
  const trustedStates = baselineMode || checkNames
    ? new Set([...MERGEABLE_STATES, 'UNSTABLE'])
    : MERGEABLE_STATES;

  const start = now();
  const deadline = start + timeoutSeconds * 1000;
  const graceDeadline = start + graceSeconds * 1000;
  const registrationDeadline = start + (options.registrationSeconds || 0) * 1000;
  let workflowsJustConfirmedDisabled = false;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const confirmedBeforeSnapshot = workflowsJustConfirmedDisabled;
    workflowsJustConfirmedDisabled = false;
    const snap = getStatus(repoRoot, branch);
    if (!snap) return { status: 'no-pr' };
    // A verdict about the wrong commit is not a verdict. Judge nothing — not
    // green, not even a failure — until the PR head matches the commit we
    // pushed. Fail closed on a missing headSha too: unable to prove the rollup
    // is current is the same risk as knowing it is not.
    if (expectHeadSha && snap.headSha !== expectHeadSha) {
      if (now() >= deadline) return { status: 'stale-head', pr: snap };
      sleep(pollSeconds);
      // eslint-disable-next-line no-continue
      continue;
    }
    if (expectBase && snap.base !== expectBase) return { status: 'wrong-base', pr: snap };
    const mss = snap.mergeStateStatus;
    const mergeable = !snap.isDraft && snap.mergeable === 'MERGEABLE';
    // The test merge commit can have a different rollup from the PR head.
    if (options.verifyMergeChecks && !snap.isDraft && snap.mergeable !== 'CONFLICTING' &&
        mss !== 'DIRTY' && mss !== 'BEHIND') {
      const mergeChecks = options.verifyMergeChecks();
      if (mergeChecks === 'pending') {
        if (now() >= deadline) return { status: 'timeout', pr: snap };
        sleep(pollSeconds);
        // eslint-disable-next-line no-continue
        continue;
      }
      if (mergeChecks === 'passed' && mergeable && (!mss || trustedStates.has(mss))) {
        return { status: 'green', pr: snap, mergeChecksPassed: true };
      }
    }
    const c = snap.checks;
    // A failed or cancelled check is terminal and never a pass — UNLESS it is
    // already failing on the base branch, in which case this change did not
    // introduce it. A failing check with no resolvable name always blocks: an
    // unnameable failure cannot be proven pre-existing.
    const failedNames = Array.isArray(snap.failedNames) ? snap.failedNames : [];
    // Coerce every counter: a snapshot missing one would make the sums NaN, and
    // `NaN > 0` is false — which would wave a failing check straight through.
    const count = (key) => Number(c[key]) || 0;
    const failingCount = count('failed') + count('cancelled');
    const waivedCount = count('waived');
    const billingWaivedNames = Array.isArray(snap.billingWaivedNames)
      ? snap.billingWaivedNames
      : [];
    const namedWaivers = waivedCount > 0 && billingWaivedNames.length === waivedCount;
    const settled = count('pending') === 0 && now() >= registrationDeadline;
    const namedFailures = failedNames.length === failingCount;
    const novelFailures = failedNames.filter((name) => !baseline.has(name));
    const onlyBaselineFailures =
      baselineMode && failingCount > 0 && namedFailures && novelFailures.length === 0;
    if (failingCount > 0) {
      if (!baselineMode || !namedFailures || novelFailures.length > 0) {
        return { status: 'checks-failed', pr: snap, newFailures: novelFailures };
      }
    }

    const accountedNames = checkNames && new Set([
      ...(snap.successNames || []),
      ...(snap.skippedNames || []),
      ...billingWaivedNames,
      ...(onlyBaselineFailures ? failedNames : [])
    ]);
    const namedReady = !checkNames || options.checkNames.every((name) => accountedNames.has(name));
    // In baseline mode GitHub can still call the PR BLOCKED solely because a
    // known-red, non-required check failed. If every failure is already in the
    // base baseline and GitHub still says the branch is mergeable, that state is
    // the same "no new failures" verdict as UNSTABLE.
    const baselineBlockedByKnownChecks =
      !checkNames && mss === 'BLOCKED' && mergeable && onlyBaselineFailures;
    const unstableOnlyBecauseBillingChecksWereWaived =
      mss === 'UNSTABLE' &&
      namedWaivers &&
      failingCount === 0 &&
      count('pending') === 0 &&
      count('other') === 0 &&
      count('skipped') === 0 &&
      count('success') + waivedCount === count('total');
    // GitHub says this can't merge as-is. Some BLOCKED/UNSTABLE snapshots are
    // just "required checks are still pending" immediately after a draft PR is
    // promoted to ready, so wait for pending checks to settle before treating
    // those states as terminal. DIRTY/BEHIND do not self-resolve within a finish
    // run and stay immediate blockers.
    if (mss && (mss === 'DIRTY' || mss === 'BEHIND')) {
      return { status: 'merge-blocked', pr: snap };
    }
    if (
      mss &&
      blockedStates.has(mss) &&
      settled &&
      namedReady &&
      !baselineBlockedByKnownChecks &&
      !unstableOnlyBecauseBillingChecksWereWaived
    ) {
      return { status: 'merge-blocked', pr: snap };
    }

    const hasChecks = c.total > 0;
    // Trust GitHub's CLEAN/HAS_HOOKS verdict; with no verdict, demand all-success
    // (every check SUCCESS, zero `other`/ambiguous states).
    //
    // Baseline mode widens both halves by exactly the failures already proven
    // pre-existing: UNSTABLE joins the trusted verdicts, and the no-verdict
    // fallback accounts every check as success-or-cleared-failure. `other` must
    // still be zero either way — an ambiguous state is never a pass.
    const waiversAccountedFor = waivedCount === 0 || namedWaivers;
    const allAccountedFor =
      waiversAccountedFor &&
      (baselineMode
        ? count('other') === 0 &&
          count('success') + failingCount + waivedCount + count('skipped') === count('total')
        : count('other') === 0 &&
          count('success') + waivedCount + count('skipped') === count('total'));
    const trusted =
      waiversAccountedFor &&
      (baselineBlockedByKnownChecks ||
        unstableOnlyBecauseBillingChecksWereWaived ||
        (mss ? trustedStates.has(mss) : allAccountedFor));

    if (settled && namedReady && mergeable && hasChecks && trusted) {
      const result = { status: 'green', pr: snap };
      if (namedWaivers) result.billingWaivedNames = billingWaivedNames;
      return result;
    }
    if (settled && mergeable && !(snap.hasAnyChecks ?? hasChecks) && (mss ? MERGEABLE_STATES.has(mss) : true)) {
      if (!requireChecks) return { status: 'green', pr: snap };
      // No checks yet — give CI a grace window to create check runs before
      // concluding the PR is genuinely check-less (avoids the promote->merge race).
      if (now() >= graceDeadline) {
        if (expectHeadSha && MERGEABLE_STATES.has(mss)) {
          if (confirmedBeforeSnapshot) return { status: 'green', pr: snap, requiresLocalPreflight: true };
          if ((options.disabledActionsFallback || disabledActionsFallback)(repoRoot)) {
            // A check or head change may have arrived during the workflow API call.
            if (now() >= deadline) return { status: 'timeout', pr: snap };
            workflowsJustConfirmedDisabled = true;
            // eslint-disable-next-line no-continue
            continue;
          }
        }
        return { status: 'no-checks', pr: snap };
      }
    }
    if (now() >= deadline) return { status: 'timeout', pr: snap };
    sleep(pollSeconds);
  }
}

/**
 * Enforce the merge gate for `branch`. Throws (blocking the merge) unless the PR
 * has green CI AND GitHub reports it mergeable. Returns
 * `{ prNumber }` on pass; the caller then proceeds to the real merge.
 */
function runReviewGate(args, deps = {}) {
  const publish = deps.publishEvidence ||
    (deps.openPullRequest ? null : require('../pull-request/evidence').mergeEvidence);
  let target;
  let checkingBody;
  const refresh = (gatePhase) => {
    if (!publish || !target?.head || !target.base) return;
    try {
      const publication = publish(args.repoRoot, String(target.number), {
        post: true, expectedHead: target.head, expectedBase: target.base,
        expectedBaseBranch: args.baseBranch, gatePhase, checkingBody,
      });
      if (gatePhase === 'checking') checkingBody = publication?.body;
    } catch {
      // Comments are advisory. GitHub permissions, outages, or a moved PR
      // must not alter the gate outcome or leak API details to the PR.
      if (!args.options?.agentQuiet) gateLog(`PR #${target.number}: merge status comment not refreshed`);
    }
  };
  try {
    const result = enforceReviewGate(args, deps, (number, head, base, phase) => {
      target = { number, head, base };
      if (phase) refresh(phase);
    });
    refresh('checked');
    return result;
  } catch (error) {
    refresh('paused');
    throw error;
  }
}

function enforceReviewGate(
  { repoRoot, worktreePath, branch, baseBranch, options = {}, progress, preflight },
  deps,
  observePr
) {
  // Quiet mode suppresses successful narration, never warnings or blocking errors.
  const logProgress = options.agentQuiet ? () => {} : gateLog;
  const openPullRequest = deps.openPullRequest || pr.openPullRequest;
  const markReady = deps.markPullRequestReady || pr.markPullRequestReady;
  const resolveThreads = deps.resolveOwnReviewThreads || prReview.resolveOwnReviewThreads;
  const waitGreen = deps.waitForGreenCi || waitForGreenCi;
  const readBaseline = deps.baselineFailures || pr.baselineFailures;
  const headSha = deps.readHeadSha || readHeadSha;
  const baseSha = deps.readBaseSha || readBaseSha;
  const waitHead = deps.waitForPullRequestHead || waitForPullRequestHead;
  const requireChecks = !options.allowNoChecks;
  // repoRoot may be the primary checkout sitting on a protected base.
  const cwd = worktreePath || resolveWorktreeForBranch(repoRoot, branch);

  // 1. Ensure a PR exists for the pushed commit.
  reportProgress(progress, 'start', 'pr', 'pushing branch and opening or reusing a PR');
  let opened;
  try {
    opened = openPullRequest({ repoRoot, branch, base: baseBranch, push: true });
  } catch (error) {
    reportProgress(progress, 'fail', 'pr', error.message);
    throw error;
  }
  const prNumber = opened.pr.number;
  const pushedHeadSha = headSha(cwd);
  const reviewedBaseSha = baseSha(cwd, baseBranch);
  observePr(prNumber, pushedHeadSha, reviewedBaseSha);
  if (!reviewedBaseSha) {
    throw new Error('review gate: cannot resolve the remote base commit. Refusing to merge.');
  }
  // The post-push PR lookup can already confirm visibility.
  if (
    !pushedHeadSha ||
    opened.pr.headRefOid !== pushedHeadSha ||
    opened.pr.baseRefName !== baseBranch
  ) {
    const headSync = waitHead(repoRoot, branch, pushedHeadSha, {
      timeoutSeconds: options.gateHeadTimeoutSeconds,
      pollSeconds: options.gateHeadPollSeconds
    });
    if (headSync.status !== 'current') {
      const seen = headSync.pr?.headSha || 'unknown';
      reportProgress(progress, 'fail', 'pr', `PR head is still ${seen}`);
      throw new Error(
        `review gate: PR #${prNumber} still reports head ${seen}, not the pushed commit ` +
          `${pushedHeadSha || 'unknown'}. Refusing to merge.`
      );
    }
  }
  reportProgress(progress, 'complete', 'pr', `PR #${prNumber}`);
  reportProgress(progress, 'skip', 'review', 'not part of finish');
  reportProgress(progress, 'skip', 'autofix', 'not part of finish');
  if (options.smart || options.gateAutofix || options.reviewProvider || options.reviewModel) {
    logProgress('AI review and auto-fix no longer run in finish; their flags have no effect');
  }

  // 2. Branch protection can require resolved conversations. Threads an earlier
  //    `gx pr-review` opened must not hold the merge; human threads still do.
  const threads = resolveThreads(prNumber, repoRoot);
  if (threads.ok === false) {
    gateLog(
      `PR #${prNumber}: could not close every GitGuardex review thread` +
        `${threads.output ? ` (${threads.output})` : ''}; GitHub's merge state decides`
    );
  } else if (threads.resolved > 0) {
    logProgress(`PR #${prNumber}: closed ${threads.resolved} GitGuardex review thread(s)`);
  }

  // 3. Promote draft -> ready so required CI checks fire.
  if (opened.pr.isDraft !== false) {
    requireGhAction(
      markReady(repoRoot, prNumber),
      `review gate: could not mark PR #${prNumber} ready. Refusing to merge.`
    );
  }

  // 4. Wait for CI to settle green + GitHub to report mergeable. waitForGreenCi
  //    is fully fail-closed (failed/cancelled checks, blocked mergeStateStatus,
  //    timeout, and check-less PRs all return non-green statuses).
  //    With --gate-baseline, checks already red on the base branch are excluded
  //    from that judgement, so a repo whose base is red can still gate on the
  //    only question that matters: does this change ADD a failure?
  let baselineFailures = new Set();
  if (options.gateBaseline) {
    const baseline = readBaseline(repoRoot, baseBranch);
    baselineFailures = baseline.failing;
    gateLog(
      baselineFailures.size > 0
        ? `baseline from ${baseline.source}: ${baselineFailures.size} check(s) already failing — [${[...baselineFailures].join(', ')}]`
        : `baseline from ${baseline.source}: no known failures — every failing check counts as new`
    );
  }

  reportProgress(progress, 'start', 'ci', 'waiting for required GitHub checks');
  observePr(prNumber, pushedHeadSha, reviewedBaseSha, 'checking');
  const revision = { reviewedHeadSha: pushedHeadSha, reviewedBaseSha };
  // Promotion has already started remote CI. Run the pinned local preflight
  // now instead of serializing it after the CI wait. Neither pass replaces the
  // other, and the final publish step rechecks fingerprint and revision.
  if (preflight) {
    try {
      preflight(revision);
    } catch (error) {
      reportProgress(progress, 'fail', 'preflight', error.message);
      throw error;
    }
  }
  let ci;
  try {
    ci = waitGreen(repoRoot, branch, {
      timeoutSeconds: options.gateTimeoutSeconds,
      pollSeconds: options.gatePollSeconds,
      requireChecks,
      baselineFailures,
      registrationSeconds: CHECK_REGISTRATION_SECONDS,
      expectHeadSha: pushedHeadSha
    });
  } catch (error) {
    reportProgress(progress, 'fail', 'ci', error.message);
    throw error;
  }
  failUnlessGreen(ci, { prNumber, baseBranch, options, progress, pushedHeadSha });

  if (headSha(cwd) !== pushedHeadSha || baseSha(cwd, baseBranch) !== reviewedBaseSha) {
    throw new Error('review gate: source or base changed while CI ran. Rerun the finish before merging.');
  }
  const mss = ci.pr && ci.pr.mergeStateStatus;
  const billingChecksWaived = Array.isArray(ci.billingWaivedNames) ? ci.billingWaivedNames : [];
  if (billingChecksWaived.length > 0) {
    reportProgress(
      progress,
      'complete',
      'ci',
      `${billingChecksWaived.length} GitHub billing-blocked check(s) waived; local preflight required`
    );
    gateLog(
      `PR #${prNumber}: GitHub billing prevented [${billingChecksWaived.join(', ')}] from starting. ` +
        'Proceeding only with mandatory repository preflight.'
    );
    return { prNumber, ...revision, billingChecksWaived, requiresLocalPreflight: true };
  }
  if (ci.requiresLocalPreflight) {
    reportProgress(progress, 'complete', 'ci', 'GitHub Actions workflows disabled; local preflight required');
    gateLog(`PR #${prNumber}: GitHub confirms workflows are disabled. Proceeding only with mandatory repository preflight.`);
    return { prNumber, ...revision, requiresLocalPreflight: true };
  }
  reportProgress(progress, 'complete', 'ci', `green${mss ? `, mergeStateStatus=${mss}` : ''}`);
  logProgress(
    `PR #${prNumber}: CI green${mss ? ` + mergeStateStatus=${mss}` : ''} — proceeding to merge`
  );
  return { prNumber, ...revision };
}

/** Throw a fail-closed block unless waitForGreenCi settled green. */
function failUnlessGreen(ci, { prNumber, baseBranch, options = {}, progress, pushedHeadSha }) {
  if (ci.status === 'checks-failed') {
    reportProgress(progress, 'fail', 'ci', 'checks failed or were cancelled');
    const novel =
      Array.isArray(ci.newFailures) && ci.newFailures.length > 0
        ? ` New failure(s) vs '${baseBranch}': ${ci.newFailures.join(', ')}.`
        : '';
    throw new Error(
      `review gate: CI checks failed/cancelled on PR #${prNumber}. Refusing to merge.${novel}` +
        (options.gateBaseline
          ? ''
          : ' Pass --gate-baseline to ignore failures already red on the base branch.')
    );
  }
  if (ci.status === 'merge-blocked') {
    const mss = (ci.pr && ci.pr.mergeStateStatus) || 'BLOCKED';
    const mssHints = {
      DIRTY: `resolve conflicts first (${TOOL_NAME} pr sync, or merge the base branch)`,
      BEHIND: `update the branch to head of base (${TOOL_NAME} pr sync)`,
      BLOCKED: 'required reviews or conversations are unresolved',
      UNSTABLE: 'wait for non-required checks or investigate failing ones'
    };
    const hint = mssHints[mss] || 'check branch-protection requirements';
    reportProgress(progress, 'fail', 'ci', `mergeStateStatus=${mss}`);
    throw new Error(
      `review gate: GitHub reports mergeStateStatus=${mss} for PR #${prNumber} ` +
        `(not mergeable under branch protection — ${hint}). Refusing to merge.`
    );
  }
  if (ci.status === 'no-checks') {
    reportProgress(progress, 'fail', 'ci', 'no CI checks configured');
    throw new Error(
      `review gate: PR #${prNumber} has no CI checks configured. Refusing to merge an ` +
        'unverified PR. Pass --allow-no-checks to override.'
    );
  }
  if (ci.status === 'stale-head') {
    const seen = (ci.pr && ci.pr.headSha) || 'unknown';
    reportProgress(progress, 'fail', 'ci', `stale PR head ${seen}`);
    throw new Error(
      `review gate: PR #${prNumber} still reports head ${seen}, not the pushed commit ` +
        `${pushedHeadSha}. Refusing to merge — the checks GitHub is reporting describe a ` +
        'commit that push replaced, so their green says nothing about the code being merged.'
    );
  }
  if (ci.status === 'wrong-base') {
    const seen = ci.pr?.base || 'unknown';
    reportProgress(progress, 'fail', 'ci', `unexpected PR base ${seen}`);
    throw new Error(`CI gate: PR #${prNumber} targets '${seen}', expected '${baseBranch}'. Refusing to merge.`);
  }
  if (ci.status === 'timeout') {
    reportProgress(progress, 'fail', 'ci', 'timed out');
    throw new Error(`review gate: timed out waiting for CI to go green on PR #${prNumber}.`);
  }
  if (ci.status !== 'green') {
    reportProgress(progress, 'fail', 'ci', ci.status);
    throw new Error(`review gate: PR #${prNumber} not in a mergeable state (${ci.status}).`);
  }
}

/**
 * Named pull-request CI checks in place of the local preflight: push, open or
 * reuse the PR, mark it ready, and wait, fail-closed, for green checks and a
 * mergeable state. No AI review. The local preflight is skipped only when every
 * check in `options.ciChecks` passed on the test merge commit for this head
 * and base; otherwise the result asks for the local preflight.
 */
function enforceCiGate({ repoRoot, worktreePath, branch, baseBranch, options = {}, progress }, deps = {}) {
  const openPullRequest = deps.openPullRequest || pr.openPullRequest;
  const markReady = deps.markPullRequestReady || pr.markPullRequestReady;
  const waitGreen = deps.waitForGreenCi || waitForGreenCi;
  const readBaseline = deps.baselineFailures || pr.baselineFailures;
  const headSha = deps.readHeadSha || readHeadSha;
  const baseSha = deps.readBaseSha || readBaseSha;
  const mergeCheckStatus = deps.mergeCheckStatus || pr.mergeCheckStatus;
  const waitHead = deps.waitForPullRequestHead || waitForPullRequestHead;
  const cwd = worktreePath || resolveWorktreeForBranch(repoRoot, branch);
  const ciChecks = [...new Set((options.ciChecks || []).map((name) => String(name).trim()).filter(Boolean))];
  if (ciChecks.length === 0) throw new Error('CI gate: no named CI checks configured.');

  reportProgress(progress, 'start', 'pr', 'pushing branch and opening or reusing a PR');
  let opened;
  try {
    opened = openPullRequest({ repoRoot, branch, base: baseBranch, push: true });
  } catch (error) {
    reportProgress(progress, 'fail', 'pr', error.message);
    throw error;
  }
  const prNumber = opened.pr.number;
  const pushedHeadSha = headSha(cwd);
  if (!pushedHeadSha) throw new Error('CI gate: cannot resolve the pushed commit. Refusing to merge.');
  const needsPromotion = opened.pr.isDraft !== false;
  if (needsPromotion || opened.pr.headRefOid !== pushedHeadSha) {
    const sync = waitHead(repoRoot, branch, pushedHeadSha, {
      timeoutSeconds: options.gateHeadTimeoutSeconds,
      pollSeconds: options.gateHeadPollSeconds,
      expectBase: baseBranch
    });
    if (sync.status === 'wrong-base') {
      const seen = sync.pr?.base || 'unknown';
      reportProgress(progress, 'fail', 'pr', `unexpected PR base ${seen}`);
      throw new Error(`CI gate: PR #${prNumber} targets '${seen}', expected '${baseBranch}'. Refusing to merge.`);
    }
    if (sync.status !== 'current') {
      const seen = sync.pr?.headSha || 'unknown';
      reportProgress(progress, 'fail', 'pr', `PR head is still ${seen}`);
      throw new Error(`CI gate: PR #${prNumber} still reports head ${seen}, not ${pushedHeadSha}. Refusing to merge.`);
    }
  }
  reportProgress(progress, 'complete', 'pr', `PR #${prNumber}`);
  reportProgress(progress, 'skip', 'review', 'named CI checks replace the local preflight; no AI review requested');
  reportProgress(progress, 'skip', 'autofix', 'no AI review requested');
  if (needsPromotion) {
    requireGhAction(
      markReady(repoRoot, prNumber),
      `CI gate: could not mark PR #${prNumber} ready so its checks run. Refusing to merge.`
    );
  }

  let baselineFailures = new Set();
  if (options.gateBaseline) baselineFailures = readBaseline(repoRoot, baseBranch).failing;
  reportProgress(progress, 'start', 'ci', `waiting for ${ciChecks.join(', ')}`);
  let testedBaseSha;
  let ci;
  try {
    ci = waitGreen(repoRoot, branch, {
      timeoutSeconds: options.gateTimeoutSeconds,
      pollSeconds: options.gatePollSeconds,
      requireChecks: true,
      baselineFailures,
      checkNames: ciChecks,
      expectHeadSha: pushedHeadSha,
      expectBase: baseBranch,
      verifyMergeChecks: () => {
        testedBaseSha = baseSha(cwd, baseBranch);
        if (!testedBaseSha) throw new Error('CI gate: cannot resolve the remote base commit. Refusing to merge.');
        return mergeCheckStatus(repoRoot, prNumber, testedBaseSha, pushedHeadSha, ciChecks);
      }
    });
  } catch (error) {
    reportProgress(progress, 'fail', 'ci', error.message);
    throw error;
  }
  failUnlessGreen(ci, { prNumber, baseBranch, options, progress, pushedHeadSha });
  const reviewedBaseSha = baseSha(cwd, baseBranch);
  if (!reviewedBaseSha) throw new Error('CI gate: cannot resolve the remote base commit. Refusing to merge.');
  const revision = { prNumber, reviewedHeadSha: pushedHeadSha, reviewedBaseSha };
  const passed = new Set(Array.isArray(ci.pr?.successNames) ? ci.pr.successNames : []);
  const missing = ciChecks.filter((name) => !passed.has(name));
  const waived = Array.isArray(ci.billingWaivedNames) ? ci.billingWaivedNames : [];
  let fallback = '';
  if (testedBaseSha && reviewedBaseSha !== testedBaseSha) fallback = `'${baseBranch}' moved while CI ran`;
  else if (!ci.mergeChecksPassed) {
    if (waived.length > 0 || ci.requiresLocalPreflight) fallback = 'GitHub checks did not run';
    else if (missing.length > 0) fallback = `named check(s) did not pass: ${missing.join(', ')}`;
    else fallback = 'named checks did not verify the current test merge commit';
  }
  if (fallback) {
    reportProgress(progress, 'complete', 'ci', `${fallback}; local preflight required`);
    if (!options.agentQuiet) gateLog(`PR #${prNumber}: ${fallback}; running the local preflight`);
    return { ...revision, requiresLocalPreflight: true };
  }
  const mss = ci.pr && ci.pr.mergeStateStatus;
  reportProgress(progress, 'complete', 'ci', `${ciChecks.join(', ')} green${mss ? `, mergeStateStatus=${mss}` : ''}`);
  if (!options.agentQuiet) gateLog(`PR #${prNumber}: ${ciChecks.join(', ')} green; merging without the local preflight`);
  return revision;
}

module.exports = {
  runReviewGate,
  enforceCiGate,
  waitForGreenCi,
  waitForPullRequestHead,
  DEFAULT_GATE_TIMEOUT_SECONDS,
  MERGEABLE_STATES
};
