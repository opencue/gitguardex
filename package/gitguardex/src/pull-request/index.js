// PR-from-worktree helpers.
//
// Centralizes the operations that the agent + worktree flow needs to drive a
// pull request: detecting the PR for the current branch, opening one
// idempotently, pushing + syncing, enabling auto-merge, and polling CI / merge
// state. The agent-branch-finish.sh script historically owned most of this;
// these helpers expose the same primitives to the JS CLI so `gx pr ...` can be
// driven without invoking the shell flow.

const _ctx = require('../context');
const { run } = require('../core/runtime');
const {
  resolveRepoRoot,
  currentBranchName,
  hasOriginRemote,
  resolveFinishBaseBranch,
} = require('../git');
const { repoApiPath } = require('../github/api');
const { FAILING_CONCLUSIONS, summarizeStatusCheckRollup } = require('./checks');

const BILLING_BLOCKED_JOB_MESSAGE = /^The job was not started because recent account payments have failed or your spending limit needs to be increased\. Please check the ['"]Billing & plans['"] section in your settings\.?$/i;

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_POLL_TIMEOUT_MS = 10 * 60 * 1000;

class PrError extends Error {
  constructor(message, { code = 'pr-error', cause = null } = {}) {
    super(message);
    this.name = 'PrError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

function ghAvailable() {
  const result = run(_ctx.GH_BIN, ['--version'], { allowFailure: true });
  return result.status === 0;
}

function ghAuthStatus() {
  const result = run(_ctx.GH_BIN, ['auth', 'status'], { allowFailure: true });
  return {
    authenticated: result.status === 0,
    output: ((result.stdout || '') + (result.stderr || '')).trim(),
  };
}

function ghJson(repoRoot, args, runner = run) {
  const result = runner(_ctx.GH_BIN, args, { cwd: repoRoot, allowFailure: true });
  if (result.status !== 0) {
    return { ok: false, error: (result.stderr || result.stdout || '').trim(), data: null };
  }
  const raw = (result.stdout || '').trim();
  if (!raw) return { ok: true, data: null, error: null };
  try {
    return { ok: true, data: JSON.parse(raw), error: null };
  } catch (error) {
    return { ok: false, data: null, error: `gh JSON parse: ${error.message}` };
  }
}

function githubActionsWorkflowsDisabled(repoRoot, runner = run) {
  const result = runner(_ctx.GH_BIN, [
    'api',
    repoApiPath(repoRoot, 'actions/workflows?per_page=100', runner),
    '--paginate',
    '--slurp',
  ], { cwd: repoRoot, timeout: 60_000, allowFailure: true });
  if (result.status !== 0) return false;

  try {
    const pages = JSON.parse(String(result.stdout || ''));
    if (!Array.isArray(pages) || !pages.length || !pages.every((page) => Array.isArray(page?.workflows))) return false;
    const workflows = pages.flatMap((page) => page.workflows);
    return workflows.length > 0
      && pages.every((page) => page.total_count === workflows.length)
      && workflows.every((workflow) => Number.isSafeInteger(workflow?.id) && workflow.state === 'disabled_manually')
      && new Set(workflows.map((workflow) => workflow.id)).size === workflows.length;
  } catch (_error) {
    return false;
  }
}

function githubActionsJobId(check) {
  if (String(check?.__typename || '') !== 'CheckRun') return '';
  if (!String(check?.name || '').trim()) return '';
  const state = String(check?.conclusion || '').toUpperCase();
  if (!FAILING_CONCLUSIONS.has(state)) return '';

  try {
    const url = new URL(String(check?.detailsUrl || ''));
    if (url.protocol !== 'https:' || url.hostname !== 'github.com') return '';
    const match = url.pathname.match(/\/actions\/runs\/\d+\/job\/(\d+)(?:\/|$)/);
    return match ? match[1] : '';
  } catch (_error) {
    return '';
  }
}

function githubCheckRunAnnotationsPath(job, expectedCheckRunId) {
  try {
    const url = new URL(String(job?.check_run_url || ''));
    if (url.protocol !== 'https:' || url.hostname !== 'api.github.com') return '';
    const match = url.pathname.match(/^\/repos\/[^/]+\/[^/]+\/check-runs\/(\d+)\/?$/);
    return match && match[1] === String(expectedCheckRunId)
      ? `check-runs/${match[1]}/annotations`
      : '';
  } catch (_error) {
    return '';
  }
}

function commitCheckRuns(repoRoot, headSha, runner = run) {
  const sha = String(headSha || '').trim();
  if (!/^[0-9a-f]{7,64}$/i.test(sha)) return [];

  const result = runner(_ctx.GH_BIN, [
    'api',
    repoApiPath(repoRoot, `commits/${sha}/check-runs?per_page=100`, runner),
  ], { cwd: repoRoot, timeout: 60_000, allowFailure: true });
  if (result.status !== 0) return [];

  try {
    const payload = JSON.parse(String(result.stdout || ''));
    const checkRuns = Array.isArray(payload?.check_runs) ? payload.check_runs : [];
    return Number(payload?.total_count) === checkRuns.length ? checkRuns : [];
  } catch (_error) {
    return [];
  }
}

function matchingCheckRunId(check, checkRuns) {
  const matches = checkRuns.filter((candidate) => String(candidate?.app?.slug || '') === 'github-actions'
    && String(candidate?.name || '') === String(check?.name || '')
    && String(candidate?.details_url || '') === String(check?.detailsUrl || '')
    && String(candidate?.status || '').toUpperCase() === String(check?.status || '').toUpperCase()
    && String(candidate?.conclusion || '').toUpperCase() === String(check?.conclusion || '').toUpperCase());
  if (matches.length !== 1) return '';
  const id = String(matches[0]?.id || '');
  return /^\d+$/.test(id) ? id : '';
}

function isBillingBlockedCheckRun(repoRoot, check, expectedCheckRunId, runner = run) {
  const jobId = githubActionsJobId(check);
  if (!jobId || !expectedCheckRunId) return false;

  const jobResult = runner(_ctx.GH_BIN, [
    'api',
    repoApiPath(repoRoot, `actions/jobs/${jobId}`, runner),
  ], { cwd: repoRoot, timeout: 60_000, allowFailure: true });
  if (jobResult.status !== 0) return false;

  let job;
  try {
    job = JSON.parse(String(jobResult.stdout || ''));
  } catch (_error) {
    return false;
  }
  if (String(job?.status || '').toLowerCase() !== 'completed'
    || String(job?.conclusion || '').toLowerCase() !== 'failure'
    || job?.runner_id !== 0
    || String(job?.runner_name || '') !== ''
    || !Array.isArray(job?.steps)
    || job.steps.length !== 0) return false;

  const annotationsPath = githubCheckRunAnnotationsPath(job, expectedCheckRunId);
  if (!annotationsPath) return false;

  const result = runner(_ctx.GH_BIN, [
    'api',
    repoApiPath(repoRoot, annotationsPath, runner),
  ], { cwd: repoRoot, timeout: 60_000, allowFailure: true });
  if (result.status !== 0) return false;

  let annotations;
  try {
    annotations = JSON.parse(String(result.stdout || ''));
  } catch (_error) {
    return false;
  }
  if (!Array.isArray(annotations) || annotations.length !== 1) return false;

  const [annotation] = annotations;
  return annotation?.path === '.github'
    && Number(annotation?.start_line) === 1
    && String(annotation?.annotation_level || '').toLowerCase() === 'failure'
    && String(annotation?.title || '') === ''
    && String(annotation?.raw_details || '') === ''
    && BILLING_BLOCKED_JOB_MESSAGE.test(String(annotation?.message || '').trim());
}

/**
 * Resolve the PR for `branch` if any exists on the origin remote.
 * Returns null when no PR is open (or any are merged / closed only).
 */
function findOpenPrForBranch(repoRoot, branch) {
  const result = ghJson(repoRoot, [
    'pr', 'list',
    '--head', branch,
    '--state', 'open',
    '--json', 'number,url,state,isDraft,mergeable,mergeStateStatus,reviewDecision,headRefName,headRefOid,baseRefName,title,statusCheckRollup',
    '--limit', '5',
  ]);
  if (!result.ok) {
    throw new PrError(`gh pr list failed: ${result.error}`, { code: 'gh-list-failed' });
  }
  const items = Array.isArray(result.data) ? result.data : [];
  if (items.length === 0) return null;
  return items[0];
}

/**
 * Resolve the most recent PR for `branch` regardless of state. Useful when
 * the agent has already merged a previous PR for this branch.
 */
function findLatestPrForBranch(repoRoot, branch) {
  const result = ghJson(repoRoot, [
    'pr', 'list',
    '--head', branch,
    '--state', 'all',
    '--json', 'number,url,state,isDraft,mergedAt,headRefName,baseRefName,title',
    '--limit', '5',
  ]);
  if (!result.ok) {
    throw new PrError(`gh pr list failed: ${result.error}`, { code: 'gh-list-failed' });
  }
  const items = Array.isArray(result.data) ? result.data : [];
  if (items.length === 0) return null;
  return items[0];
}

/**
 * List ALL open PRs for the repo on origin in a single gh call, so callers can
 * correlate many branches to their PRs without one gh round-trip per branch.
 * Best-effort: never throws. Returns `{ prs, error }` so callers can tell a
 * genuine "no open PRs" (`error: null`) from a failed lookup (gh missing /
 * unauthenticated / offline → `error` set, `prs: []`).
 * NB: `limit` (default 100) bounds correlation COVERAGE, not just payload size —
 * a repo with more than `limit` open PRs may leave some lanes showing pr:null.
 */
function listOpenPrsForRepo(repoRoot, { limit = 100 } = {}) {
  const result = ghJson(repoRoot, [
    'pr', 'list',
    '--state', 'open',
    '--json', 'number,url,state,isDraft,mergeable,mergeStateStatus,reviewDecision,headRefName,baseRefName,title',
    '--limit', String(limit),
  ]);
  if (!result.ok) return { prs: [], error: result.error || 'gh pr list failed' };
  if (!Array.isArray(result.data)) return { prs: [], error: null };
  return { prs: result.data, error: null };
}

function pushBranch(repoRoot, branch, { setUpstream = true } = {}) {
  const args = ['push'];
  if (setUpstream) args.push('-u');
  args.push('origin', branch);
  const result = run('git', args, { cwd: repoRoot, allowFailure: true });
  return {
    ok: result.status === 0,
    output: ((result.stdout || '') + (result.stderr || '')).trim(),
  };
}

function defaultPrTitleFromCommit(repoRoot, branch) {
  const result = run('git', ['log', '-1', '--pretty=%s', branch], {
    cwd: repoRoot, allowFailure: true,
  });
  if (result.status !== 0) return branch;
  const subject = (result.stdout || '').trim();
  return subject || branch;
}

function defaultPrBodyFromCommits(repoRoot, branch, baseBranch) {
  const result = run('git', [
    'log',
    `${baseBranch}..${branch}`,
    '--pretty=format:- %s',
  ], { cwd: repoRoot, allowFailure: true });
  const list = (result.stdout || '').trim();
  return [
    '## Summary',
    list || '- (no commits between base and branch yet)',
    '',
    '## Test plan',
    '- [ ] verified locally',
  ].join('\n');
}

/**
 * True when every commit of `branch` is already in `base`: reachable from a
 * merged PR of this branch, or present there as the same patch. After a squash
 * merge the commits themselves never reach base, so "ahead of base" alone makes
 * a landed branch look like new work.
 */
function branchAlreadyLanded(repoRoot, branch, base) {
  const git = (...args) => run('git', args, { cwd: repoRoot, allowFailure: true });
  const merged = ghJson(repoRoot, [
    'pr', 'list', '--state', 'merged', '--head', branch, '--base', base,
    '--json', 'headRefOid,isCrossRepository', '--limit', '100',
  ]);
  // An unanswered lookup must not end in a duplicate PR.
  if (!merged.ok) throw new PrError(`gh pr list failed: ${merged.error}`, { code: 'gh-list-failed' });
  const landedHeads = (Array.isArray(merged.data) ? merged.data : [])
    .filter((pr) => pr.isCrossRepository === false && /^[0-9a-f]{40,64}$/.test(pr.headRefOid || ''))
    .map((pr) => pr.headRefOid)
    .filter((oid) => git('cat-file', '-e', `${oid}^{commit}`).status === 0
      || git('fetch', '--quiet', 'origin', oid).status === 0);
  git('fetch', '--quiet', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`);
  const unlanded = git(
    'rev-list', '--count', '--no-merges', '--cherry-pick', '--right-only',
    `refs/remotes/origin/${base}...refs/heads/${branch}`, ...landedHeads.map((oid) => `^${oid}`),
  );
  return unlanded.status === 0 && (unlanded.stdout || '').trim() === '0';
}

/**
 * Create (or fetch existing) PR for the current worktree branch. Idempotent:
 * if an open PR is already associated with the branch, returns it without
 * creating a duplicate.
 *
 * @param {object} options
 * @param {string} options.repoRoot
 * @param {string} options.branch
 * @param {string} [options.base]
 * @param {string} [options.title]
 * @param {string} [options.body]
 * @param {boolean} [options.draft]
 * @param {boolean} [options.push]
 */
function openPullRequest(options) {
  const repoRoot = options.repoRoot;
  const branch = options.branch;
  if (!repoRoot) throw new PrError('repoRoot required', { code: 'bad-arg' });
  if (!branch) throw new PrError('branch required', { code: 'bad-arg' });

  if (!ghAvailable()) {
    throw new PrError('gh CLI not installed. Install from https://cli.github.com/', {
      code: 'gh-missing',
    });
  }
  const auth = ghAuthStatus();
  if (!auth.authenticated) {
    throw new PrError(
      `GitHub CLI is not authenticated. Run 'gh auth login' or set GITHUB_TOKEN.\n${auth.output}`,
      { code: 'gh-unauthenticated' },
    );
  }
  if (!hasOriginRemote(repoRoot)) {
    throw new PrError('No `origin` remote configured for this repo', {
      code: 'no-origin',
    });
  }

  const base = options.base || resolveFinishBaseBranch(repoRoot, branch);
  // Checked before the push: it would recreate a remote branch deleted on merge.
  if (branchAlreadyLanded(repoRoot, branch, base) && !findOpenPrForBranch(repoRoot, branch)) {
    throw new PrError(
      `Every commit of '${branch}' is already in '${base}'; not opening another PR. The branch is kept.`,
      { code: 'already-landed' },
    );
  }

  // Push BEFORE looking for an existing PR, not only on the create path. The
  // merge gate calls this on every run and then reviews the PR's REMOTE head,
  // so skipping the push once a PR exists made a rerun re-review the old head:
  // the gate's own "fix the findings, rerun" loop could never converge, and it
  // reported the identical finding while the fix sat unpushed on disk
  // (lifted.sk-storefront #512). `push: false` still opts out.
  if (options.push !== false) {
    const push = pushBranch(repoRoot, branch);
    if (!push.ok) {
      throw new PrError(`git push failed:\n${push.output}`, { code: 'push-failed' });
    }
  }

  // Try to find an existing open PR first.
  const existing = findOpenPrForBranch(repoRoot, branch);
  if (existing) {
    return { created: false, pr: existing };
  }

  const title = options.title || defaultPrTitleFromCommit(repoRoot, branch);
  const body = options.body || defaultPrBodyFromCommits(repoRoot, branch, base);

  const args = [
    'pr', 'create',
    '--base', base,
    '--head', branch,
    '--title', title,
    '--body', body,
  ];
  if (options.draft !== false) args.push('--draft');

  const result = run(_ctx.GH_BIN, args, { cwd: repoRoot, allowFailure: true });
  if (result.status !== 0) {
    throw new PrError(
      `gh pr create failed:\n${(result.stderr || result.stdout || '').trim()}`,
      { code: 'gh-create-failed' },
    );
  }

  // gh pr create prints the PR URL as its last (or only) non-empty line.
  // Parse it to avoid a second list-API round-trip on the happy path.
  const createStdout = (result.stdout || '').trim();
  const urlMatch = createStdout.match(/https:\/\/github\.com\/[^\s]+\/pull\/\d+/);
  if (urlMatch) {
    const prUrl = urlMatch[0];
    const viewResult = ghJson(repoRoot, [
      'pr', 'view', prUrl,
      '--json', 'number,url,state,isDraft,mergeable,mergeStateStatus,reviewDecision,headRefName,headRefOid,baseRefName,title,statusCheckRollup',
    ]);
    if (viewResult.ok && viewResult.data) {
      return { created: true, pr: viewResult.data };
    }
  }

  // Fall back to a list lookup when the stdout URL is absent or the view call failed.
  const created = findOpenPrForBranch(repoRoot, branch);
  if (!created) {
    throw new PrError('PR appears to have been created but could not be located on origin', {
      code: 'pr-lookup-failed',
    });
  }
  return { created: true, pr: created };
}

/**
 * Fetch the live status of the PR for `branch`. Returns null when no open PR
 * exists. Status checks are summarized.
 */
function getPullRequestStatus(repoRoot, branch, checkNames) {
  const pr = findOpenPrForBranch(repoRoot, branch);
  if (!pr) return null;

  let checkRuns;
  const expectedCheckRunId = (check) => {
    if (!checkRuns) checkRuns = commitCheckRuns(repoRoot, pr.headRefOid);
    return matchingCheckRunId(check, checkRuns);
  };

  const checks = pr.statusCheckRollup;
  const rollup = summarizeStatusCheckRollup(checkNames && Array.isArray(checks) ? checks.filter(
    (check) => checkNames.has(String(check?.name || check?.context || '').trim()),
  ) : checks, {
    isWaived: (check) => isBillingBlockedCheckRun(repoRoot, check, expectedCheckRunId(check)),
  });

  return {
    number: pr.number,
    url: pr.url,
    state: pr.state,
    isDraft: pr.isDraft,
    mergeable: pr.mergeable,
    mergeStateStatus: pr.mergeStateStatus,
    reviewDecision: pr.reviewDecision,
    title: pr.title,
    head: pr.headRefName,
    // The commit the rollup above describes. Callers that pushed during the run
    // need it to tell "CI is green on my code" from "CI is green on the commit
    // my push replaced".
    headSha: pr.headRefOid || '',
    base: pr.baseRefName,
    checks: rollup.summary,
    ...(checkNames ? { hasAnyChecks: Boolean(checks?.length), skippedNames: rollup.skippedNames } : {}),
    failedNames: rollup.failedNames,
    successNames: rollup.successNames,
    billingWaivedNames: rollup.waivedNames,
    supersededChecks: rollup.supersededCount,
  };
}

/** Read the named check verdict on the test merge commit for this exact base and head. */
function mergeCheckStatus(repoRoot, prNumber, baseSha, headSha, checkNames, runner = run) {
  const result = ghJson(repoRoot, [
    'api', 'graphql', '--paginate', '--slurp',
    '-F', 'owner={owner}', '-F', 'repo={repo}', '-F', `number=${prNumber}`,
    '-f', `query=query($owner: String!, $repo: String!, $number: Int!, $endCursor: String) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) {
          potentialMergeCommit {
            oid
            parents(first: 2) { totalCount nodes { oid } }
            statusCheckRollup {
              contexts(first: 100, after: $endCursor) {
                pageInfo { hasNextPage endCursor }
                totalCount
                nodes {
                  __typename
                  ... on CheckRun { name status conclusion startedAt completedAt detailsUrl }
                  ... on StatusContext { context state createdAt }
                }
              }
            }
          }
        }
      }
    }`,
  ], runner);
  const pages = result.data;
  if (!result.ok || !Array.isArray(pages) || !pages.length) return 'unverified';
  const commits = pages.map((page) => page?.data?.repository?.pullRequest?.potentialMergeCommit);
  const contexts = commits.map((commit) => commit?.statusCheckRollup?.contexts);
  const oid = commits[0]?.oid;
  if (!oid || commits.some((commit, index) => {
    const parents = commit?.parents;
    return pages[index]?.errors?.length || commit?.oid !== oid || parents?.totalCount !== 2 ||
      parents.nodes?.[0]?.oid !== baseSha || parents.nodes?.[1]?.oid !== headSha ||
      !Array.isArray(contexts[index]?.nodes) ||
      contexts[index].pageInfo?.hasNextPage !== (index < pages.length - 1);
  })) return 'unverified';
  const nodes = contexts.flatMap((page) => page.nodes);
  if (!contexts.every((page) => page.totalCount === nodes.length)) return 'unverified';

  const named = new Set(checkNames);
  const checks = nodes.filter((check) => named.has(String(check?.name || check?.context || '').trim()));
  const { summary, successNames } = summarizeStatusCheckRollup(checks);
  if (summary.pending > 0) return 'pending';
  return summary.success === summary.total && checkNames.every((name) => successNames.includes(name))
    ? 'passed'
    : 'unverified';
}

/**
 * Lightweight poll for the open PR's head and base, without a check rollup.
 */
function getPrHeadOid(repoRoot, branch) {
  const result = ghJson(repoRoot, [
    'pr', 'list',
    '--head', branch,
    '--state', 'open',
    '--json', 'headRefOid,baseRefName',
    '--limit', '1',
  ]);
  if (!result.ok || !Array.isArray(result.data) || !result.data.length) return null;
  return { headSha: result.data[0].headRefOid || '', base: result.data[0].baseRefName };
}

/**
 * Check outcomes recorded against `ref` (a branch name or SHA).
 *
 * Returns `{ failing, total }` — `total` matters as much as `failing`, because
 * "no checks ran here" and "checks ran and all passed" are different facts and
 * only the second one is a usable baseline. Covers check-runs (GitHub Actions)
 * and legacy commit statuses (external CI).
 *
 * Best effort: an unreachable API yields `{ failing: ∅, total: 0 }`, which the
 * caller reads as "unknown", never as "green".
 */
function checkOutcomes(repoRoot, ref, runner = run) {
  const failing = new Set();
  let total = 0;
  const collect = (result) => {
    if (result.status !== 0) return;
    for (const line of String(result.stdout || '').split('\n')) {
      if (!line.trim()) continue;
      const [state, ...rest] = line.split('\t');
      const name = rest.join('\t').trim();
      if (!name) continue;
      total += 1;
      if (FAILING_CONCLUSIONS.has(String(state || '').trim().toUpperCase())) {
        failing.add(name);
      }
    }
  };

  collect(runner(_ctx.GH_BIN, [
    'api', '--paginate',
    repoApiPath(repoRoot, `commits/${ref}/check-runs?per_page=100`, runner),
    '-q', '.check_runs[] | select(.status == "completed") | "\\(.conclusion)\\t\\(.name)"',
  ], { cwd: repoRoot, timeout: 60_000, allowFailure: true }));

  collect(runner(_ctx.GH_BIN, [
    'api',
    repoApiPath(repoRoot, `commits/${ref}/status`, runner),
    '-q', '.statuses[] | "\\(.state)\\t\\(.context)"',
  ], { cwd: repoRoot, timeout: 60_000, allowFailure: true }));

  return { failing, total };
}

/** Head SHA of the most recently merged PR into `baseBranch`, or ''. */
function lastMergedPrHead(repoRoot, baseBranch, runner = run) {
  const result = runner(_ctx.GH_BIN, [
    'api',
    // GitHub cannot sort by merge time; `updated` desc correlates with it far
    // better than the `created` desc default, which would rank a long-lived PR
    // by when it was opened.
    repoApiPath(
      repoRoot,
      `pulls?base=${encodeURIComponent(baseBranch)}&state=closed&sort=updated&direction=desc&per_page=10`,
      runner,
    ),
    '-q', '[.[] | select(.merged_at != null)][0].head.sha // ""',
  ], { cwd: repoRoot, timeout: 60_000, allowFailure: true });
  if (result.status !== 0) return '';
  return String(result.stdout || '').trim();
}

/**
 * The set of check names already failing on the base — the baseline a PR's
 * failures are measured against.
 *
 * Reads TWO sources and unions them:
 *
 *  1. the base branch's own HEAD, and
 *  2. the head of the most recently merged PR into that base.
 *
 * Both are needed. Many repos (this one included) trigger CI only on
 * `pull_request`, so the base branch HEAD never gets the jobs that matter —
 * yet it may still carry an unrelated check-run or two, which makes any
 * "does the base have checks?" heuristic answer yes and hide the gap. The last
 * merged PR is the newest CI verdict on what is now base code, so a failure
 * there is by definition already in the base.
 *
 * @returns {{failing: Set<string>, source: string}} `source` is for logging.
 */
function baselineFailures(repoRoot, baseBranch, runner = run) {
  const sources = [];
  const failing = new Set();
  let observed = 0;

  const direct = checkOutcomes(repoRoot, baseBranch, runner);
  if (direct.total > 0) {
    observed += direct.total;
    for (const name of direct.failing) failing.add(name);
    sources.push(`branch '${baseBranch}'`);
  }

  const sha = lastMergedPrHead(repoRoot, baseBranch, runner);
  if (sha) {
    const merged = checkOutcomes(repoRoot, sha, runner);
    if (merged.total > 0) {
      observed += merged.total;
      for (const name of merged.failing) failing.add(name);
      sources.push(`last merged PR (${sha.slice(0, 7)})`);
    }
  }

  return {
    failing,
    source: observed > 0 ? sources.join(' + ') : 'unavailable',
  };
}

function enableAutoMerge(repoRoot, prNumber, { strategy = 'squash' } = {}) {
  const flag = strategy === 'merge'
    ? '--merge'
    : strategy === 'rebase' ? '--rebase' : '--squash';
  const result = run(_ctx.GH_BIN, [
    'pr', 'merge', String(prNumber),
    '--auto', flag, '--delete-branch',
  ], { cwd: repoRoot, allowFailure: true });
  return {
    ok: result.status === 0,
    output: ((result.stdout || '') + (result.stderr || '')).trim(),
  };
}

function markPullRequestReady(repoRoot, prNumber) {
  const result = run(_ctx.GH_BIN, ['pr', 'ready', String(prNumber)], {
    cwd: repoRoot, allowFailure: true,
  });
  return {
    ok: result.status === 0,
    output: ((result.stdout || '') + (result.stderr || '')).trim(),
  };
}

function markPullRequestDraft(repoRoot, prNumber) {
  const result = run(_ctx.GH_BIN, ['pr', 'ready', '--undo', String(prNumber)], {
    cwd: repoRoot, allowFailure: true,
  });
  return {
    ok: result.status === 0,
    output: ((result.stdout || '') + (result.stderr || '')).trim(),
  };
}

/**
 * Watch a PR's CI + merge state until it merges, fails, or times out.
 *
 * Returns a structured result; does not throw on non-success states. Used by
 * `gx pr watch`. `onEvent` is called for every poll tick with the current
 * status snapshot, so callers can render progress.
 */
async function watchPullRequest(options) {
  const {
    repoRoot,
    branch,
    intervalMs = DEFAULT_POLL_INTERVAL_MS,
    timeoutMs = DEFAULT_POLL_TIMEOUT_MS,
    onEvent = () => {},
  } = options;

  const deadline = Date.now() + timeoutMs;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const snapshot = getPullRequestStatus(repoRoot, branch);
    if (!snapshot) {
      const latest = findLatestPrForBranch(repoRoot, branch);
      if (latest && latest.state === 'MERGED') {
        onEvent({ phase: 'merged', pr: latest });
        return { status: 'merged', pr: latest };
      }
      if (latest && latest.state === 'CLOSED') {
        onEvent({ phase: 'closed', pr: latest });
        return { status: 'closed', pr: latest };
      }
      onEvent({ phase: 'no-pr', pr: null });
      return { status: 'no-pr', pr: null };
    }

    onEvent({ phase: 'polling', pr: snapshot });

    const { checks } = snapshot;
    if (checks.failed > 0 || checks.cancelled > 0) {
      return { status: 'checks-failed', pr: snapshot };
    }
    if (checks.waived > 0 && checks.pending === 0) {
      return { status: 'billing-blocked', pr: snapshot };
    }
    if (
      !snapshot.isDraft
      && snapshot.mergeable === 'MERGEABLE'
      && (snapshot.mergeStateStatus === 'CLEAN' || snapshot.mergeStateStatus === 'HAS_HOOKS')
      && checks.total > 0
      && checks.success + (checks.skipped || 0) === checks.total
    ) {
      // CI is green and PR is non-draft + mergeable; the merge itself will be
      // driven by auto-merge or a separate `gh pr merge` invocation.
      onEvent({ phase: 'ready', pr: snapshot });
    }

    if (Date.now() >= deadline) {
      return { status: 'timeout', pr: snapshot };
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function resolveRepoAndBranch(target) {
  const repoRoot = resolveRepoRoot(target || process.cwd());
  const branch = currentBranchName(repoRoot);
  return { repoRoot, branch };
}

module.exports = {
  PrError,
  ghAvailable,
  ghAuthStatus,
  findOpenPrForBranch,
  findLatestPrForBranch,
  listOpenPrsForRepo,
  pushBranch,
  openPullRequest,
  getPullRequestStatus,
  mergeCheckStatus,
  getPrHeadOid,
  githubActionsWorkflowsDisabled,
  githubActionsJobId,
  isBillingBlockedCheckRun,
  checkOutcomes,
  baselineFailures,
  enableAutoMerge,
  markPullRequestReady,
  markPullRequestDraft,
  watchPullRequest,
  resolveRepoAndBranch,
  defaultPrTitleFromCommit,
  defaultPrBodyFromCommits,
};
