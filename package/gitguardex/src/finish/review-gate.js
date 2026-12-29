// Opt-in merge gate for `gx branch finish --gate-review` / `gx ship`.
//
// `gx branch finish` trusts server-side branch protection for the actual merge,
// which can fail open (it merged PR #610 to main with red preflight tests). When
// `--gate-review` is set, this module enforces a REAL local gate BEFORE the merge
// runs: a clean AI review (fail-closed) AND green CI AND GitHub reporting the PR
// mergeable under branch protection. It throws to block; the finish() catch then
// skips the merge for that branch. Synchronous, to match finish().

const { run } = require('../core/runtime');
const { TOOL_NAME, fs, path } = require('../context');
const { commonGitDirectory } = require('../worktree/start');
const pr = require('../pull-request/index');
const prReview = require('../review/pull-request');
const { bugHunterStatusLine } = require('../review/bug-hunter');
const { readPublishedImprovements, DISMISS_PREFIX } = require('../pull-request/value-history');
const reviewFix = require('../review/fix');
const { reviewReceipt } = require('./review-receipt');
const { mapWorktreePathsByBranch } = require('../git');

const DEFAULT_GATE_TIMEOUT_SECONDS = 1800; // 30 min — CI can be slow.
const DEFAULT_GATE_POLL_SECONDS = 15;
const DEFAULT_NO_CHECKS_GRACE_SECONDS = 60; // let CI register check runs after promote.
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

/**
 * A review that never reached the PR does not count as a review.
 *
 * `runPrReview` can come back `posted: false` — GitHub auth unavailable to the
 * runner, or any path that writes a local artifact instead of posting. Treating
 * that as a pass makes two failures look like success: an in-memory verdict
 * cannot be audited after the merge, and a provider that returned nothing is
 * indistinguishable from a clean review.
 */
function requirePostedReview(review, prNumber) {
  if (review.posted) return;
  const why =
    review.reason === 'github-auth-unavailable'
      ? 'GitHub auth was unavailable to the review runner'
      : `the review runner reported posted=${JSON.stringify(review.posted)}`;
  throw new Error(
    `review gate: the AI review was not posted to PR #${prNumber} (${why}). Refusing to merge — ` +
      'an unposted review leaves no evidence the diff was examined, and a provider that returns ' +
      'nothing then looks exactly like a clean pass.' +
      (review.artifactPath ? `\nLocal artifact: ${review.artifactPath}` : '') +
      '\nFix the provider/auth issue and re-run, or bypass with --skip-review-gate.'
  );
}

/** The commit checked out in `cwd`, or '' when git cannot answer. */
function readHeadSha(cwd) {
  const result = run('git', ['-C', cwd, 'rev-parse', 'HEAD'], { cwd, allowFailure: true });
  return result.status === 0 ? String(result.stdout || '').trim() : '';
}

function readTreeSha(cwd, revision) {
  if (!revision) return '';
  const result = run('git', ['rev-parse', '--verify', `${revision}^{tree}`], {
    cwd,
    allowFailure: true
  });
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
    const settled = count('pending') === 0;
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
 * Files that carried a blocking finding earlier but can no longer be accounted
 * for: not edited by any auto-fix, and not mentioned by the latest review.
 *
 * Exists because provider output varies run to run. Observed in the wild: a HIGH
 * ("the compact card drops the set-total price line") blocked round 2, the fix
 * round edited a different file entirely, and round 3 just did not report it —
 * flipping the gate to pass with the bug still in the branch. Absence of a
 * finding is not evidence of a fix.
 *
 * @param {Set<string>} blockedPaths every file that has held a blocking finding
 * @param {Set<string>} repairedPaths every file an auto-fix actually edited
 * @param {Array<object>} currentFindings the latest review's findings, any severity
 * @returns {string[]} paths whose disappearance is unexplained
 */
function resolveCarriedFindings(blockedPaths, repairedPaths, currentFindings) {
  const stillReported = new Set(
    (Array.isArray(currentFindings) ? currentFindings : [])
      .map((finding) => finding && finding.path)
      .filter(Boolean)
  );
  return [...blockedPaths]
    .filter((path) => !repairedPaths.has(path) && !stillReported.has(path))
    .sort();
}

/**
 * Enforce the merge gate for `branch`. Throws (blocking the merge) unless the PR
 * passes a clean AI review AND green CI AND GitHub reports it mergeable. Returns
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
  const runPrReview = deps.runPrReview || prReview.runPrReview;
  const markReady = deps.markPullRequestReady || pr.markPullRequestReady;
  const markDraft = deps.markPullRequestDraft || pr.markPullRequestDraft;
  const evaluate = deps.evaluateReviewGate || prReview.evaluateReviewGate;
  const resolveThreads = deps.resolveOutdatedReviewThreads || prReview.resolveOutdatedReviewThreads;
  const waitGreen = deps.waitForGreenCi || waitForGreenCi;
  const readBaseline = deps.baselineFailures || pr.baselineFailures;
  const runFix = deps.runReviewFix || reviewFix.runReviewFix;
  const pushBranch = deps.pushBranch || pr.pushBranch;
  const headSha = deps.readHeadSha || readHeadSha;
  const treeSha = deps.readTreeSha || readTreeSha;
  const baseSha = deps.readBaseSha || readBaseSha;
  const waitHead = deps.waitForPullRequestHead || waitForPullRequestHead;

  const provider = options.reviewProvider;
  const requireChecks = !options.allowNoChecks;
  // Fix rounds are opt-in and bounded: an unfixable finding must fall through to
  // the block rather than spin the provider forever.
  const maxFixRounds = options.gateAutofix ? Math.max(1, options.gateAutofixRounds || 3) : 0;
  // Fixes are edits to the checked-out branch, so they run in the worktree that
  // holds it — repoRoot may be the primary checkout sitting on a protected base.
  const fixCwd = worktreePath || resolveWorktreeForBranch(repoRoot, branch);

  // 1. Ensure a PR exists (push + open as draft, so promoting to ready is what
  //    starts CI and we control when that happens).
  reportProgress(progress, 'start', 'pr', 'pushing branch and opening or reusing a PR');
  let opened;
  try {
    opened = openPullRequest({ repoRoot, branch, base: baseBranch, push: true });
  } catch (error) {
    reportProgress(progress, 'fail', 'pr', error.message);
    throw error;
  }
  const prNumber = opened.pr.number;
  const initialHeadSha = headSha(fixCwd);
  const reviewedBaseSha = baseSha(fixCwd, baseBranch);
  observePr(prNumber, initialHeadSha, reviewedBaseSha);
  if (!reviewedBaseSha) {
    throw new Error('review gate: cannot resolve the remote base commit. Refusing to merge.');
  }
  // The post-push PR lookup can already confirm visibility. The review still
  // checks the exact PR's live head before spending a provider call.
  if (
    !initialHeadSha ||
    opened.pr.headRefOid !== initialHeadSha ||
    opened.pr.baseRefName !== baseBranch
  ) {
    const initialHeadSync = waitHead(repoRoot, branch, initialHeadSha, {
      timeoutSeconds: options.gateHeadTimeoutSeconds,
      pollSeconds: options.gateHeadPollSeconds
    });
    if (initialHeadSync.status !== 'current') {
      const seen = initialHeadSync.pr?.headSha || 'unknown';
      reportProgress(progress, 'fail', 'pr', `PR head is still ${seen}`);
      throw new Error(
        `review gate: PR #${prNumber} still reports head ${seen}, not the pushed commit ` +
          `${initialHeadSha || 'unknown'}. Refusing to review a stale PR diff.`
      );
    }
  }
  reportProgress(progress, 'complete', 'pr', `PR #${prNumber}`);
  logProgress(`PR #${prNumber}: enforcing review + CI gate before merge`);
  const getReceipt = (head) => (
    opened.pr.baseRefName === baseBranch && opened.pr.url
      ? (deps.reviewReceipt || reviewReceipt)(repoRoot, {
        prNumber, prUrl: opened.pr.url, baseBranch, head, base: reviewedBaseSha,
      }, options)
      : null
  );
  const readPending = deps.readPendingImprovements || ((head) =>
    deps.runPrReview ? [] : readPublishedImprovements(repoRoot, prNumber, run, { head, base: reviewedBaseSha })
  );
  const reusable = !options.smart && opened.pr.headRefOid === initialHeadSha && readPending(initialHeadSha)?.length === 0
    ? getReceipt(initialHeadSha)?.read()
    : null;

  // 1b. The default keeps the PR draft while review is pending. The explicit
  //     `--no-gate-serial-ci` fast mode promotes first so CI overlaps the review:
  //     draft state is the only GitHub-side hard barrier this gate controls before
  //     its verdict, so even green CI cannot be merged manually or by automation.
  //     Undefined stays serial as a fail-safe for direct/internal callers.
  const serialCi = options.gateSerialCi !== false;
  if (!reusable && serialCi && opened.pr.isDraft === false) {
    requireGhAction(
      markDraft(repoRoot, prNumber),
      `review gate: could not hold PR #${prNumber} as draft before review. Refusing to merge.`
    );
    logProgress(`PR #${prNumber}: held as draft while the review runs`);
  }
  if (!serialCi && !(reusable && opened.pr.isDraft === false)) {
    requireGhAction(
      markReady(repoRoot, prNumber),
      `review gate: could not promote PR #${prNumber} before review. Refusing to merge.`
    );
    logProgress(`PR #${prNumber}: promoted to ready — CI runs alongside the review`);
  }

  // 2. AI review — FAIL CLOSED. A provider error / timeout / unparseable output
  //    throws here; convert it to a block, never a silent pass.
  //
  //    With --gate-autofix, a dirty verdict gets up to `maxFixRounds` repair
  //    rounds: fix in the worktree, push, then RE-REVIEW with a fresh provider
  //    run so the fixer never grades its own homework.
  let review = reusable ? { findings: [] } : undefined;
  let verdict = reusable ? { clean: true, blocking: [] } : undefined;
  // Files that have carried a blocker, and files an auto-fix has
  // actually edited. A blocking finding that vanishes from a later round is only
  // treated as repaired when its file was touched — see resolveCarriedFindings.
  const blockedPaths = new Set();
  const blockedTrees = new Set();
  let rejectionDir;
  if (options.smart) {
    // One marker per tree keeps concurrent rejections across worktrees and retries.
    const common = (deps.commonGitDirectory || commonGitDirectory)(repoRoot);
    rejectionDir = path.join(common, 'guardex', 'rejected-trees', String(prNumber));
    fs.mkdirSync(rejectionDir, { recursive: true });
    for (const tree of fs.readdirSync(rejectionDir)) blockedTrees.add(tree);
    const initialTree = treeSha(fixCwd, initialHeadSha);
    if (!initialTree) throw new Error('Cannot track smart repair progress; refusing to continue.');
    if (blockedTrees.has(initialTree))
      throw new Error('review gate: file content already blocked by review. Change the tree before retrying.');
  }
  const previousBugHunter = new Set();
  const findingIdentity = ({ path, line, message }) => JSON.stringify([path, line, message]);
  const repairedPaths = new Set();
  // A finding with no .path cannot be keyed into blockedPaths, so it needs its
  // own flag: if one ever blocked a round and then disappears, the gate must
  // fail closed rather than silently treating its absence as a fix.
  let hasPathlessBlocker = false;
  let pendingImprovements = [];
  let autofixAttempted = false;
  // Pin CI from the first review, and advance only after a reviewed autofix.
  let pushedHeadSha = initialHeadSha;
  const assertReviewedRevision = () => {
    if (headSha(fixCwd) !== pushedHeadSha || baseSha(fixCwd, baseBranch) !== reviewedBaseSha) {
      throw new Error(
        'review gate: source or base changed during review. Rerun the review gate before merging.'
      );
    }
  };
  for (let round = 0; !reusable && round <= maxFixRounds; round += 1) {
    reportProgress(
      progress,
      'start',
      'review',
      options.smart ? `smart review round ${round + 1}, repair budget: ${Number.isFinite(maxFixRounds) ? maxFixRounds : 'until clean'}` : `round ${round + 1}/${maxFixRounds + 1} via ${provider || 'codex (auto)'}`
    );
    try {
      review = runPrReview({
        target: repoRoot,
        pr: prNumber,
        provider,
        post: true,
        ...(options.smart ? { smart: true, repairRound: round + 1, baseBranch } : {}),
        requireCompleteDiff: true,
        expectedBaseSha: reviewedBaseSha,
        expectedHeadSha: pushedHeadSha,
        ...(pendingImprovements.length ? { pendingImprovements } : {}),
        model: options.reviewModel,
        timeoutMs: options.reviewTimeoutMs,
        agentQuiet: options.agentQuiet,
        // abide's AGENTS.md verdicts ride along with the AI review; `act`
        // verdicts block like a high finding. --no-gate-abide turns them off.
        abide: options.gateAbide !== false
      });
    } catch (err) {
      reportProgress(progress, 'fail', 'review', err.message);
      throw new Error(
        `review gate: AI review did not complete (${err.message}). Refusing to merge.`
      );
    }
    // Evidence check, before anything is spent on this review. A review that
    // did not reach the PR cannot be audited afterwards, and a provider that
    // returned nothing then looks exactly like a clean pass — which is how
    // lifted.sk-storefront #463, #465 and #466 each merged carrying zero
    // reviews while this gate announced it was enforcing one.
    //
    // Here rather than after the loop: `posted` is known the moment the first
    // review returns and its cause does not change between rounds, so deferring
    // would burn every --gate-autofix round and push agent-authored fix commits
    // before refusing. It also keeps the error honest when the review is both
    // unposted and dirty, where the blocking-findings message would otherwise
    // send the operator to a PR that has no review on it.
    try {
      requirePostedReview(review, prNumber);
    } catch (error) {
      reportProgress(progress, 'fail', 'review', error.message);
      throw error;
    }

    if (pendingImprovements.length && !Array.isArray(review.pendingImprovements)) {
      const message = 'Required PR improvements were not re-verified. Refusing to merge.';
      reportProgress(progress, 'fail', 'review', message);
      throw new Error(`review gate: ${message}`);
    }
    pendingImprovements = review.pendingImprovements ?? [];
    verdict = evaluate(review.findings, { bugHunter: review.bugHunter, pendingImprovements });
    const bugHunterFindings = review.bugHunter?.findings ?? [];
    for (const finding of bugHunterFindings) previousBugHunter.add(findingIdentity(finding));
    if (
      verdict.blocking.length === 0 &&
      (verdict.bugHunterIncomplete ||
        (previousBugHunter.size && review.bugHunter?.status !== 'clean'))
    ) {
      const status = review.bugHunter?.status === 'unavailable' ? bugHunterStatusLine(review.bugHunter) : '';
      const message = (status || `BugHunter did not complete (${review.bugHunter?.status ?? 'missing'}).`) +
        ' Rerun with a complete BugHunter verdict.';
      reportProgress(progress, 'fail', 'review', message);
      throw new Error(`review gate: ${message} Refusing to merge.`);
    }
    for (const finding of verdict.blocking) {
      if (finding.improvement) continue;
      if (finding && finding.path) {
        blockedPaths.add(finding.path);
      } else if (finding) {
        hasPathlessBlocker = true;
      }
    }
    if (verdict.clean || (!options.smart && round === maxFixRounds)) break;
    const blockedTree = treeSha(fixCwd, pushedHeadSha);
    if (options.smart && !blockedTree) throw new Error('Cannot track smart repair progress; refusing to continue.');
    if (rejectionDir) fs.mkdirSync(path.join(rejectionDir, blockedTree), { recursive: true });
    if (blockedTree) blockedTrees.add(blockedTree);
    if (round === maxFixRounds) break;

    logProgress(
      `PR #${prNumber}: ${verdict.blocking.length} blocking finding(s) — auto-fix round ${round + 1}${Number.isFinite(maxFixRounds) ? '/' + maxFixRounds : ''}`
    );
    autofixAttempted = true;
    reportProgress(
      progress,
      'start',
      'autofix',
      `round ${round + 1}${Number.isFinite(maxFixRounds) ? '/' + maxFixRounds : ''}: ${verdict.blocking.length} blocking finding(s)`
    );
    let fix;
    try {
      fix = runFix({
        repoRoot: fixCwd,
        provider: review.provider || provider,
        model: !provider && review.provider === 'claude' ? null : undefined,
        agentQuiet: options.agentQuiet,
        findings: verdict.blocking,
        expectBranch: branch
      });
    } catch (err) {
      reportProgress(progress, 'fail', 'autofix', err.message);
      gateLog(`auto-fix failed: ${err.message}`);
      break;
    }
    if (fix.status !== 'fixed') {
      reportProgress(progress, 'fail', 'autofix', fix.reason || fix.status);
      gateLog(`auto-fix changed nothing (${fix.reason || fix.status})`);
      break;
    }
    // A different commit SHA can still restore previously blocked file content.
    const fixedTree = treeSha(fixCwd, headSha(fixCwd));
    if (options.smart && !fixedTree) throw new Error('Cannot verify smart repair progress; not pushing.');
    if (fixedTree && blockedTrees.has(fixedTree)) {
      const message = 'Auto-fix returned to file content already blocked by review; fix commit was not pushed.';
      reportProgress(progress, 'fail', 'autofix', message);
      reportProgress(progress, 'fail', 'review', message);
      throw new Error(`review gate: ${message} Resolve the remaining findings and rerun the gate.`);
    }
    for (const changed of fix.changedFiles) repairedPaths.add(changed);
    logProgress(
      `auto-fix committed ${fix.changedFiles.length} file(s): ${fix.changedFiles.slice(0, 5).join(', ')}`
    );
    const pushed = pushBranch(fixCwd, branch);
    if (!pushed.ok) {
      reportProgress(progress, 'fail', 'autofix', 'push failed');
      gateLog(`push after auto-fix failed: ${pushed.output}`);
      throw new Error(
        `review gate: push after auto-fix failed. Refusing to continue.\n${pushed.output || '(no output)'}`
      );
    }
    pushedHeadSha = headSha(fixCwd);
    observePr(prNumber, pushedHeadSha, reviewedBaseSha);
    const headSync = waitHead(repoRoot, branch, pushedHeadSha, {
      timeoutSeconds: options.gateHeadTimeoutSeconds,
      pollSeconds: options.gateHeadPollSeconds
    });
    if (headSync.status !== 'current') {
      const seen = headSync.pr?.headSha || 'unknown';
      reportProgress(progress, 'fail', 'autofix', `PR head is still ${seen}`);
      throw new Error(
        `review gate: PR #${prNumber} still reports head ${seen}, not the auto-fix commit ` +
          `${pushedHeadSha || 'unknown'}. Refusing to re-review a stale PR diff.`
      );
    }
    reportProgress(
      progress,
      'complete',
      'autofix',
      `${fix.changedFiles.length} file(s) fixed and pushed`
    );
  }

  if (!verdict.clean) {
    const incomplete = verdict.bugHunterIncomplete ? bugHunterStatusLine(review.bugHunter) : '';
    reportProgress(
      progress,
      'fail',
      'review',
      `${verdict.blocking.length} blocking finding(s) remain${incomplete ? ` · ${incomplete}` : ''}`
    );
    if (!autofixAttempted) {
      reportProgress(
        progress,
        'skip',
        'autofix',
        maxFixRounds > 0 ? 'no repair round completed' : 'disabled'
      );
    }
    const detail = verdict.blocking
      .map((f) =>
        f.improvement
          ? `  - REQUIRED PR IMPROVEMENT: ${f.message}`
          : `  - ${String(f.severity).toUpperCase()} ${f.path}:${f.line} ${f.message}`
      )
      .join('\n');
    const dismissalCommands = pendingImprovements
      .filter(({ reviewId }) => Number.isSafeInteger(reviewId) && reviewId > 0)
      .map(({ id, reviewId }) => `  ${DISMISS_PREFIX}${reviewId} ${id} ${pushedHeadSha} ${reviewedBaseSha} <reason>`);
    throw new Error(
      `review gate: ${verdict.blocking.length} blocking finding(s). Refusing to merge.\n${detail}\n` +
        (incomplete ? `${incomplete}\n` : '') +
        (maxFixRounds > 0
          ? 'Auto-fix did not clear them. Fix the remaining findings and rerun the gate.'
          : 'Fix the findings or rerun with --gate-autofix to let the agent repair them.') +
        (dismissalCommands.length
          ? '\nFor a false-positive required improvement, post its command with a reason as the first line of a GitHub Comment review (write access required):\n' +
            dismissalCommands.join('\n')
          : '')
    );
  }

  const survivingBugHunterFinding = previousBugHunter.size && review.findings.find(
    (finding) => previousBugHunter.has(findingIdentity(finding))
  );
  if (survivingBugHunterFinding) {
    const { path, line } = survivingBugHunterFinding;
    const message = `The primary review still reports a previous BugHunter finding: ${path}:${line}.`;
    reportProgress(progress, 'fail', 'review', message);
    throw new Error(`review gate: ${message} Refusing to merge.`);
  }
  const unexplained = resolveCarriedFindings(blockedPaths, repairedPaths, review.findings);
  if (unexplained.length > 0) {
    reportProgress(
      progress,
      'fail',
      'review',
      `${unexplained.length} finding(s) disappeared without a matching edit`
    );
    throw new Error(
      `review gate: ${unexplained.length} earlier blocking finding(s) disappeared without their file being changed. ` +
        `Refusing to merge — a finding that is merely absent from a later review is not a fixed finding.\n` +
        unexplained
          .map((p) => `  - ${p} (blocked earlier, never edited, no current finding)`)
          .join('\n') +
        '\nRe-run the review, fix these by hand, or bypass with --skip-review-gate.'
    );
  }
  // A pathless blocker (no .path on the finding) cannot be keyed into
  // blockedPaths or verified by resolveCarriedFindings. If one appeared in any
  // earlier round and is absent from the final clean verdict, it may still
  // exist — the gate must fail closed rather than read the silence as a fix.
  if (hasPathlessBlocker) {
    reportProgress(
      progress,
      'fail',
      'review',
      'blocking finding with no file path disappeared without explanation'
    );
    throw new Error(
      `review gate: a blocking finding with no file path was present in an earlier review round ` +
        `but is absent from the final round. ` +
        `Refusing to merge — a finding absent from one review is not a fixed finding.\n` +
        `Re-run the review, fix the issue by hand, or bypass with --skip-review-gate.`
    );
  }
  const threadResolution = reusable
    ? { ok: true, resolved: 0 }
    : resolveThreads(prNumber, repoRoot, review.findings);
  if (threadResolution.ok === false) {
    gateLog(
      `PR #${prNumber}: could not inspect outdated GitGuardex review threads` +
        `${threadResolution.output ? ` (${threadResolution.output})` : ''}; merge-state gate remains authoritative`
    );
  } else if (threadResolution.resolved > 0) {
    logProgress(
      `PR #${prNumber}: resolved ${threadResolution.resolved} outdated GitGuardex review thread(s)`
    );
  }
  reportProgress(
    progress,
    'complete',
    'review',
    reusable
      ? 'reused verified Codex review for unchanged head and base'
      : `clean review posted${threadResolution.resolved > 0 ? `; ${threadResolution.resolved} stale thread(s) resolved` : ''}`
  );
  if (!autofixAttempted) {
    reportProgress(progress, 'skip', 'autofix', 'not needed');
  }
  if (reusable) {
    logProgress(`PR #${prNumber}: reusing its verified Codex review (${reusable.count} non-blocking finding(s))`);
  } else {
    logProgress(
      `PR #${prNumber}: review clean (${review.findings.length} non-blocking finding(s)), posted to the PR`
    );
    const receipt = threadResolution.ok !== false && getReceipt(pushedHeadSha);
    if (receipt) {
      assertReviewedRevision();
      receipt.write(review);
    }
  }

  // 3. Promote draft -> ready so required CI checks fire. Already done in step
  //    1b unless serial CI held the draft barrier until the review came in clean.
  if (serialCi && !(reusable && opened.pr.isDraft === false)) {
    requireGhAction(
      markReady(repoRoot, prNumber),
      `review gate: could not promote PR #${prNumber} after a clean review. Refusing to merge.`
    );
    logProgress(`PR #${prNumber}: promoted to ready after a clean review`);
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
      expectHeadSha: pushedHeadSha
    });
  } catch (error) {
    reportProgress(progress, 'fail', 'ci', error.message);
    throw error;
  }
  failUnlessGreen(ci, { prNumber, baseBranch, options, progress, pushedHeadSha });

  assertReviewedRevision();
  if (readPending(pushedHeadSha)?.length !== 0) {
    throw new Error('review gate: required PR improvement history changed or is unavailable. Rerun before merging.');
  }
  if (reusable && getReceipt(pushedHeadSha)?.read()?.id !== reusable.id) {
    throw new Error('review gate: the saved Codex review changed during CI. Rerun before merging.');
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
      `PR #${prNumber}: review clean; GitHub billing prevented [${billingChecksWaived.join(', ')}] from starting. ` +
        'Proceeding only with mandatory repository preflight.'
    );
    return { prNumber, ...revision, billingChecksWaived, requiresLocalPreflight: true };
  }
  if (ci.requiresLocalPreflight) {
    reportProgress(progress, 'complete', 'ci', 'GitHub Actions workflows disabled; local preflight required');
    gateLog(`PR #${prNumber}: review clean; GitHub confirms workflows are disabled. Proceeding only with mandatory repository preflight.`);
    return { prNumber, ...revision, requiresLocalPreflight: true };
  }
  reportProgress(progress, 'complete', 'ci', `green${mss ? `, mergeStateStatus=${mss}` : ''}`);
  logProgress(
    `PR #${prNumber}: review clean + CI green${mss ? ` + mergeStateStatus=${mss}` : ''} — proceeding to merge`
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
      `review gate: PR #${prNumber} still reports head ${seen}, not the auto-fix commit ` +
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
  resolveCarriedFindings,
  waitForGreenCi,
  waitForPullRequestHead,
  DEFAULT_GATE_TIMEOUT_SECONDS,
  MERGEABLE_STATES
};
