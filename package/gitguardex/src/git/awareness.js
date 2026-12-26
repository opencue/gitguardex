#!/usr/bin/env node
'use strict';

// Git awareness: what an agent should know about its checkout without asking, and what changed there that it did not
// do itself. Runs as a Claude Code / Codex hook, behind `gx context`, and behind `gx pr subscribe`.
//
//   SessionStart      the whole picture: branch, base, unpushed work, files, a half-done merge, the pull request
//   UserPromptSubmit  only what changed since the agent last looked; silent when nothing did
//   PostToolUse       only news from GitHub, so a long turn hears about a red check too
//   Stop              remembers the checkout, so the next prompt can tell the agent's own work from someone else's
//   watch             (Stop, background) wakes an idle session when its subscribed pull request needs it
//
// `gx claude install` copies this one file into the target repo as `.claude/hooks/git_awareness.cjs`, so it uses
// nothing but Node and works where gx is not installed. GitHub is asked by a detached process, through `gh` and never
// with `git fetch`: a background fetch would race the agent's own fetch for the ref lock and would silently weaken
// `push --force-with-lease`. The answers are cached under the shared .git directory, outside every working tree.
//
// Contract: never break the agent. Anything unexpected ends silently with exit 0; only `watch` exits 2, which is how
// a hook wakes a session.

const { execFile, spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const VERSION = 1;
const DIR = 'gitguardex-awareness';
const GIT_TIMEOUT_MS = 4_000;
const GH_TIMEOUT_MS = 15_000;
/** How old GitHub's answer may get: shorter while checks run, longer after a failed lookup. */
const FRESH_MS = { running: 120_000, idle: 300_000, failed: 600_000 };
/** A session start waits this long for GitHub's first answer, never after a failed one. */
const START_WAIT_MS = 3_000;
const LOCK_STALE_MS = 60_000;
const HOOK_LOCK_STALE_MS = 10_000;
/** From this age on, an answer of GitHub is told with its age. */
const OLD_MS = 10 * 60_000;
/** Checks register one after the other. Green counts once nothing was added for this long. */
const SETTLED_MS = 3 * 60_000;
const KEEP_MS = 14 * 86_400_000;
const WATCH_EVERY_MS = 90_000;
const WATCH_FOR_MS = 4 * 3_600_000 - 5 * 60_000;
const WATCHER_GONE_MS = 5 * 60_000;
/** The session that subscribed may be in a long turn, and then nothing watches yet. */
const OWNER_GONE_MS = 60 * 60_000;
const MAX_TEXT = 3_000;
const MAX_FILES = 8;
const MAX_STAMPED = 300;
const EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop']);
const FAILED = new Set([
  'failure',
  'error',
  'timed_out',
  'cancelled',
  'action_required',
  'startup_failure'
]);
/** Bookkeeping of gx and its hooks. It changes all the time and is nobody's work. */
const OWN_FILES = /^\.(omx|omc)\/|^\.(claude|codex)\/hooks\/(state|__pycache__)\//;
const NOT_STARTED =
  /job was not started because recent account payments have failed or your spending limit/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const short = (sha) => String(sha || '').slice(0, 7);

function ago(at) {
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 90) return `${plural(minutes, 'minute')} ago`;
  const hours = Math.round(minutes / 60);
  return hours < 36 ? `${hours} hours ago` : `${Math.round(hours / 24)} days ago`;
}

/** Names and titles come from other people's commits: one line, no control characters, bounded. */
function plain(value, max = 100) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function list(items, max = MAX_FILES) {
  const shown = items.slice(0, max).map((item) => plain(item, 120));
  return shown.join(', ') + (items.length > max ? ` and ${items.length - max} more` : '');
}

// --- git --------------------------------------------------------------------------------------------------------

function gitEnv() {
  const env = {
    ...process.env,
    LC_ALL: 'C',
    // A background `git status` must not hold index.lock while the agent commits.
    GIT_OPTIONAL_LOCKS: '0',
    // In a partial clone git fetches a missing object by itself. No transport and no prompt from a hook; older
    // versions of git know only the last two settings.
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: 'none',
    GIT_TERMINAL_PROMPT: '0'
  };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX']) delete env[name];
  return env;
}

/** Output of a git command, or null when it fails. */
function git(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    env: gitEnv(),
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024
  });
  return result.status === 0 ? result.stdout.replace(/\n$/, '') : null;
}

function count(cwd, args) {
  const out = git(cwd, ['rev-list', '--count', ...args, '--']);
  return out === null ? null : Number(out);
}

const hasCommit = (cwd, sha) =>
  Boolean(sha) && git(cwd, ['cat-file', '-e', `${sha}^{commit}`]) !== null;
const isAncestor = (cwd, a, b) => git(cwd, ['merge-base', '--is-ancestor', a, b]) !== null;
const paths = (text) => (text || '').split('\0').filter(Boolean);

function place(cwd) {
  const out = git(cwd, ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir']);
  if (out === null) return null;
  const [top, gitDir, common] = out.split('\n');
  return { top, gitDir: path.resolve(cwd, gitDir), dir: path.join(path.resolve(cwd, common), DIR) };
}

/** `git status --porcelain=v2 --branch -z`: the branch and the files that differ from its last commit. */
function parseStatus(text) {
  const status = { head: null, branch: null, upstream: null, stash: 0, files: [] };
  const entries = text.split('\0');
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.startsWith('# ')) {
      const [, key, ...rest] = entry.split(' ');
      const value = rest.join(' ');
      if (key === 'branch.oid') status.head = value === '(initial)' ? null : value;
      else if (key === 'branch.head') status.branch = value === '(detached)' ? null : value;
      else if (key === 'branch.upstream') status.upstream = value;
      else if (key === 'stash') status.stash = Number(value) || 0;
      continue;
    }
    // Fields before the path: 8 for a change, 9 for a rename (its old name follows), 10 for a conflict.
    const skip = { 1: 8, 2: 9, u: 10, '?': 1 }[entry[0]];
    if (!skip) continue;
    const file = entry.split(' ').slice(skip).join(' ');
    if (entry[0] === '2') i += 1;
    if (OWN_FILES.test(file)) continue;
    const xy = entry[0] === '?' ? '??' : entry[0] === 'u' ? 'UU' : entry.slice(2, 4);
    status.files.push({ xy, file });
  }
  return status;
}

/** The branch that a rebase is moving. HEAD is detached until it ends. */
function rebasedBranch(gitDir) {
  for (const dir of ['rebase-merge', 'rebase-apply']) {
    try {
      const name = fs.readFileSync(path.join(gitDir, dir, 'head-name'), 'utf8').trim();
      if (name.startsWith('refs/heads/')) return name.slice('refs/heads/'.length);
    } catch {
      // no such rebase
    }
  }
  return null;
}

/** A merge, rebase or the like that was started here and not finished. */
function operationIn(gitDir) {
  const has = (name) => fs.existsSync(path.join(gitDir, name));
  const read = (name) => {
    try {
      return fs.readFileSync(path.join(gitDir, name), 'utf8').trim();
    } catch {
      return '';
    }
  };
  for (const [dir, at, end] of [
    ['rebase-merge', 'msgnum', 'end'],
    ['rebase-apply', 'next', 'last']
  ]) {
    if (!has(dir)) continue;
    const step = read(`${dir}/${at}`);
    return step ? `rebase (step ${step} of ${read(`${dir}/${end}`)})` : 'rebase';
  }
  if (has('MERGE_HEAD')) return 'merge';
  if (has('CHERRY_PICK_HEAD')) return 'cherry-pick';
  if (has('REVERT_HEAD')) return 'revert';
  if (has('BISECT_LOG')) return 'bisect';
  return null;
}

/** The branch this work goes to: what gx recorded for it, else what the remote calls its default. */
function baseOf(cwd, branch) {
  const recorded =
    (branch && git(cwd, ['config', '--get', `branch.${branch}.guardexBase`])) ||
    git(cwd, ['config', '--get', 'multiagent.baseBranch']);
  if (recorded) return recorded;
  const head = git(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (head) return head.replace(/^origin\//, '');
  const known = new Set(
    (
      git(cwd, [
        'for-each-ref',
        '--format=%(refname)',
        ...['main', 'master', 'dev'].flatMap((name) => [
          `refs/remotes/origin/${name}`,
          `refs/heads/${name}`
        ])
      ]) || ''
    )
      .split('\n')
      .map((ref) => ref.replace(/^refs\/(heads|remotes\/origin)\//, ''))
  );
  return ['main', 'master', 'dev'].find((name) => known.has(name)) || null;
}

/** Everything about the checkout that needs no network, or null outside a repository. */
function readLocal(cwd, where = place(cwd)) {
  if (!where) return null;
  const { top, gitDir } = where;
  const raw = git(top, ['status', '--porcelain=v2', '--branch', '--show-stash', '-z']);
  if (raw === null) return null;
  const local = { top, where, ...parseStatus(raw), operation: operationIn(gitDir) };
  if (!local.branch) {
    local.branch = rebasedBranch(gitDir);
    local.rebasing = Boolean(local.branch);
  }
  // During a rebase HEAD stands somewhere else and the branch has not moved yet: what is told is about the branch.
  local.rev = local.rebasing ? `refs/heads/${local.branch}` : 'HEAD';
  if (local.rebasing) local.head = git(top, ['rev-parse', '--verify', '--quiet', local.rev]);
  local.base = baseOf(top, local.branch);
  const tracked = `refs/remotes/origin/${local.base}`;
  local.baseSha =
    local.base &&
    (git(top, ['rev-parse', '--verify', '--quiet', tracked]) ||
      git(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${local.base}`]));
  // No common commit means a shallow clone or an unrelated history: counting would invent numbers.
  local.mergeBase =
    local.head && local.baseSha ? git(top, ['merge-base', local.baseSha, local.rev]) : null;
  // Our copy of the pushed branch. Not the configured upstream: a branch cut from origin/main often tracks that.
  local.pushed =
    local.branch &&
    git(top, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${local.branch}`]);
  // It goes somewhere else than its name says, so nothing can be told about what is pushed.
  local.elsewhere =
    Boolean(local.upstream) &&
    ![`origin/${local.branch}`, `origin/${local.base}`, local.base].includes(local.upstream);
  local.aheadOfBase = local.mergeBase ? count(top, [`${local.baseSha}..${local.rev}`]) : null;
  local.behindBase = local.mergeBase ? count(top, [`${local.rev}..${local.baseSha}`]) : null;
  return local;
}

/** Changes on the base that this branch does not have yet, with GitHub's newer ones when they fit on ours. */
function baseNews(local, cache) {
  if (local.behindBase === null) return { behind: null, overlap: [] };
  const remote = cache?.base;
  const more =
    remote &&
    remote.name === local.base &&
    remote.from === local.baseSha &&
    remote.ahead > 0 &&
    !(hasCommit(local.top, remote.tip) && isAncestor(local.top, remote.tip, local.rev))
      ? remote
      : null;
  const behind = local.behindBase + (more?.ahead || 0);
  if (!behind || (!local.aheadOfBase && !local.files.length)) return { behind, overlap: [] };
  // Looking for renames reads file contents, which a partial clone may not have.
  const names = ['diff', '--name-only', '--no-renames', '-z'];
  const mine = new Set([
    ...paths(git(local.top, [...names, local.mergeBase, ...(local.rebasing ? [local.rev] : [])])),
    ...local.files.map(({ file }) => file)
  ]);
  const theirs = new Set([
    ...paths(git(local.top, [...names, local.mergeBase, local.baseSha])),
    ...(more?.files || [])
  ]);
  return { behind, overlap: [...mine].filter((file) => theirs.has(file)).sort() };
}

/**
 * The branch's last pull request as it concerns this checkout. A name can be used again after its pull request was
 * merged or closed, and then the old one says nothing about the work here: null.
 */
function pullRequestHere(local, pr) {
  if (!pr || pr.state === 'open') return pr || null;
  const { top, head, baseSha, mergeBase } = local;
  const merged = pr.state === 'merged';
  if (!hasCommit(top, pr.head)) return merged ? { ...pr, unknown: true } : null;
  if (pr.head === head) return { ...pr, extra: 0 };
  // Started from a base that already had it: new work under an old name.
  if (mergeBase && pr.head !== mergeBase && isAncestor(top, pr.head, mergeBase)) return null;
  if (isAncestor(top, head, pr.head)) {
    return baseSha && isAncestor(top, head, baseSha) ? null : { ...pr, extra: 0 };
  }
  if (!isAncestor(top, pr.head, head)) return null;
  const extra = count(top, [local.rev, `^${pr.head}`, ...(baseSha ? [`^${baseSha}`] : [])]);
  return extra ? { ...pr, extra } : null;
}

const pastOf = (top, ref) =>
  (git(top, ['log', '-g', '-n', '500', '--format=%H', ref, '--']) || '').split('\n');

/** The pushed branch has commits that the branch here does not, and why. Null when it has none. */
function apartFrom(local, tip, cache) {
  const { top, branch, rev } = local;
  // Not from GitHub, only our last copy of its branch: it may have been deleted there since.
  const confirmed = tip === cache?.tip;
  if (!hasCommit(top, tip)) return { sha: tip, why: 'missing', confirmed };
  if (isAncestor(top, tip, rev)) return null;
  const old = cache?.pr;
  if (confirmed && old && old.state !== 'open' && old.head === tip) {
    return { sha: tip, why: 'old', confirmed, number: old.number, state: old.state };
  }
  if (pastOf(top, `refs/heads/${branch}`).includes(tip)) {
    return { sha: tip, why: 'rewritten', confirmed };
  }
  return { sha: tip, why: 'unmerged', confirmed, commits: count(top, [`${rev}..${tip}`]) };
}

/** Whether our copy of the pushed branch is newer than GitHub's answer: a push or a fetch from here came after it. */
function copyIsNewer({ top, branch, pushed }, cache) {
  if (!cache?.answeredAt) return false;
  if (pushed !== (cache.pushed ?? null)) return true;
  // Right after a push GitHub may still name the commit before.
  if (!pushed || !cache.tip || cache.tip === pushed) return false;
  return (
    isAncestor(top, cache.tip, pushed) ||
    pastOf(top, `refs/remotes/origin/${branch}`).includes(cache.tip)
  );
}

/** GitHub's last answer, read against this checkout. */
function readRemote(local, cache) {
  const { behind, overlap } = baseNews(local, cache);
  const pr = pullRequestHere(local, cache?.pr);
  const landed = pr?.state === 'merged' && pr.extra === 0;
  const remote = {
    behind,
    // After a squash merge the branch and the base differ in every file the pull request had.
    overlap: landed ? [] : overlap,
    pr,
    apart: null,
    unpushed: null,
    // A clone of a single branch keeps no copy of the others, so a push from here shows only in GitHub's next answer.
    dated: !local.pushed,
    asOf: cache?.answeredAt || 0
  };
  if (local.elsewhere || !local.branch) return remote;
  const newer = copyIsNewer(local, cache);
  const tip = newer || !cache?.tip ? local.pushed : cache.tip;
  if (!newer && cache?.tip === null) remote.unpushed = local.aheadOfBase;
  else if (tip) {
    if (local.branch !== local.base && pr?.state !== 'merged') {
      remote.apart = apartFrom(local, tip, cache);
    }
    const known = hasCommit(local.top, tip) ? tip : local.pushed;
    const base = local.baseSha ? [`^${local.baseSha}`] : [];
    if (known) remote.unpushed = count(local.top, [local.rev, `^${known}`, ...base]);
  }
  return remote;
}

// --- GitHub -----------------------------------------------------------------------------------------------------

/** `{ slug, host }` of a GitHub remote. Any other host is never asked: that would tell GitHub about it. */
function githubRepo(url) {
  const match =
    /^(?:[a-z+]+:\/\/)?(?:[^@/]*@)?([^/:]+)(?::\d+(?=\/))?[:/](.+?)(?:\.git)?\/?$/i.exec(
      String(url || '')
    );
  if (!match) return null;
  const host = match[1].toLowerCase();
  const slug = match[2].split('/').slice(-2).join('/');
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug)) return null;
  if (/^(ssh\.)?github\.com$/.test(host)) return { slug, host: null };
  // A Claude Code cloud session reaches GitHub through a proxy at 127.0.0.1/git/<owner>/<repo>.
  if (host === '127.0.0.1') return match[2] === `git/${slug}` ? { slug, host: null } : null;
  // An SSH alias has no dot.
  if (host.includes('github') || host.endsWith('.ghe.com')) {
    return { slug, host: host.includes('.') ? host : null };
  }
  return null;
}

function ghApi(top, repo, route) {
  // Named even for github.com: with GH_HOST set, gh would ask that host about a repository it does not have.
  const args = ['api', '--hostname', repo.host || 'github.com', `repos/${repo.slug}/${route}`];
  const env = {
    ...process.env,
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    NO_COLOR: '1'
  };
  return new Promise((resolve, reject) => {
    execFile(
      process.env.GUARDEX_GH_BIN || 'gh',
      args,
      { cwd: top, env, timeout: GH_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          const failed = new Error(`gh ${route.split('?')[0]} failed`);
          failed.notFound = /HTTP 404/.test(stderr);
          return reject(failed);
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (parseError) {
          reject(parseError);
        }
      }
    );
  });
}

/** The last word of each reviewer: one open request for changes outweighs the approvals. */
function verdictOf(reviews) {
  const last = new Map();
  for (const review of reviews) {
    if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) {
      last.set(review.user?.login, review);
    }
  }
  const words = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes requested' };
  const open = [...last.values()].filter(({ state }) => words[state]);
  if (!open.length) return null;
  const newest = open.reduce((a, b) => (b.id > a.id ? b : a));
  const overall = open.find(({ state }) => state === 'CHANGES_REQUESTED') || newest;
  return { id: newest.id, newest: words[newest.state], overall: words[overall.state] };
}

async function checkRuns(api, sha) {
  const runs = [];
  for (let page = 1; page <= 5; page += 1) {
    const { check_runs = [], total_count = 0 } = await api(
      `commits/${sha}/check-runs?per_page=100&page=${page}`
    );
    runs.push(...check_runs);
    if (!check_runs.length || runs.length >= total_count) break;
  }
  return runs;
}

/**
 * Red runs that a newer one took the place of. Two workflows may both have a job called `build`, so for Actions the
 * workflow and its event have to be the same too.
 */
async function replacedRuns(api, sha, runs) {
  const newer = (run) =>
    runs.filter(
      ({ name, app, id }) => name === run.name && app?.slug === run.app?.slug && id > run.id
    );
  const red = runs.filter((run) => FAILED.has(run.conclusion) && newer(run).length);
  if (!red.length) return new Set();
  const { workflow_runs = [] } = await api(`actions/runs?head_sha=${sha}&per_page=100`).catch(
    () => ({})
  );
  const workflows = new Map(workflow_runs.map((run) => [run.check_suite_id, run]));
  const same = (a, b) => {
    if (a.app?.slug !== 'github-actions') return true;
    const [one, other] = [a, b].map((run) => workflows.get(run.check_suite?.id));
    const cancelled = a.conclusion === 'cancelled';
    if (!one || !other) return cancelled;
    // A concurrency group cancels across events; a failure stands until the same event passes.
    return one.workflow_id === other.workflow_id && (cancelled || one.event === other.event);
  };
  return new Set(red.filter((run) => newer(run).some((other) => same(run, other))));
}

async function checksOf(api, sha, before) {
  const [runs, { statuses = [] }] = await Promise.all([
    checkRuns(api, sha),
    api(`commits/${sha}/status?per_page=100`)
  ]);
  const replaced = await replacedRuns(api, sha, runs);
  const known = before?.sha === sha ? before : null;
  const total = runs.length + statuses.length;
  const last = Math.max(
    0,
    ...runs.map((run) => Date.parse(run.completed_at) || Date.now()),
    ...statuses.map((status) => Date.parse(status.updated_at) || Date.now())
  );
  const checks = {
    sha,
    passed: 0,
    running: 0,
    failed: [],
    notStarted: [],
    total,
    // A job that waits for another one is registered only after that one has ended.
    settled: (known?.total === total && !known.running) || Date.now() - last > SETTLED_MS
  };
  for (const run of runs) {
    if (replaced.has(run)) continue;
    if (run.status !== 'completed') checks.running += 1;
    else if (!FAILED.has(run.conclusion)) checks.passed += run.conclusion === 'success' ? 1 : 0;
    else {
      // An unpaid GitHub bill makes every job red without running it. That is no verdict on the code.
      const billing =
        known?.notStarted.includes(run.name) ||
        (run.app?.slug === 'github-actions' &&
          run.output?.annotations_count === 1 &&
          (await api(`check-runs/${run.id}/annotations`)).some((note) =>
            NOT_STARTED.test(note.message)
          ));
      checks[billing ? 'notStarted' : 'failed'].push(run.name);
    }
  }
  for (const { state, context } of statuses) {
    if (state === 'pending') checks.running += 1;
    else if (state === 'success') checks.passed += 1;
    else checks.failed.push(context);
  }
  return checks;
}

async function pullRequestOf(api, owner, branch, before) {
  const head = encodeURIComponent(`${owner}:${branch}`);
  const found = await api(`pulls?state=all&head=${head}&sort=updated&direction=desc&per_page=10`);
  const latest = found.find((pr) => pr.state === 'open') || found[0];
  if (!latest) return null;
  const pr = {
    number: latest.number,
    state: latest.merged_at ? 'merged' : latest.state,
    base: plain(latest.base.ref),
    head: latest.head.sha
  };
  if (pr.state !== 'open') return pr;
  // A token may be refused one of these. The others still count, and what was known of it stays.
  const known = before?.number === pr.number ? before : null;
  const [detail, reviews, checks] = await Promise.all([
    api(`pulls/${pr.number}`).catch(() => null),
    api(`pulls/${pr.number}/reviews?per_page=100`).catch(() => null),
    checksOf(api, pr.head, known?.checks).catch(() =>
      known?.checks?.sha === pr.head ? known.checks : null
    )
  ]);
  return {
    ...pr,
    draft: detail ? Boolean(detail.draft) : Boolean(known?.draft),
    // GitHub works this out after every push; until then keep the last answer.
    conflict: detail?.mergeable == null ? Boolean(known?.conflict) : detail.mergeable === false,
    // A review with a text of its own is a comment too.
    comments:
      detail && reviews
        ? (detail.comments || 0) +
          (detail.review_comments || 0) +
          reviews.filter(({ body }) => body).length
        : known?.comments || 0,
    review: reviews ? verdictOf(reviews) : known?.review || null,
    checks
  };
}

/** How far GitHub's base branch is ahead of our copy of it, and which files that changes. */
async function baseOnGitHub(api, local) {
  if (!local.base || !local.baseSha) return null;
  const name = local.base;
  const { commit } = await api(`branches/${encodeURIComponent(name)}`);
  const news = { name, from: local.baseSha, tip: commit.sha, ahead: 0, files: [] };
  if (commit.sha === local.baseSha || hasCommit(local.top, commit.sha)) return news;
  const diff = await api(`compare/${local.baseSha}...${commit.sha}?per_page=100`);
  if (diff.status !== 'ahead') return news;
  return {
    ...news,
    ahead: diff.ahead_by,
    files: (diff.files || []).map(({ filename }) => filename)
  };
}

async function askGitHub(local, before) {
  const repo = githubRepo(git(local.top, ['remote', 'get-url', 'origin']));
  if (!repo) return { off: true };
  const api = (route) => ghApi(local.top, repo, route);
  const owner = repo.slug.split('/')[0];
  const onBranch = local.branch && local.branch !== local.base;
  let error;
  const [pr, base] = await Promise.all([
    onBranch ? pullRequestOf(api, owner, local.branch, before?.pr) : null,
    baseOnGitHub(api, local).catch((reason) => {
      error = plain(reason.message);
      return null;
    })
  ]);
  // An open pull request already names the tip of its branch. Null: GitHub has no such branch.
  const branchTip = () =>
    api(`branches/${encodeURIComponent(local.branch)}`).then(
      (branch) => branch.commit.sha,
      (reason) => (reason.notFound ? null : undefined)
    );
  const tip = !onBranch ? undefined : pr?.state === 'open' ? pr.head : await branchTip();
  return { pr, base, tip, pushed: local.pushed, ...(error ? { error } : {}) };
}

// --- state on disk ----------------------------------------------------------------------------------------------

const hash = (value) =>
  crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 20);
const cacheFile = (dir, branch) => path.join(dir, `github-${hash(branch)}.json`);
const sessionFile = (dir, id, top) => path.join(dir, `session-${hash(`${id}\0${top}`)}.json`);
const watchFile = (dir, branch) => path.join(dir, `watch-${hash(branch)}.json`);

function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value?.v === VERSION ? value : null;
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  try {
    if (!fs.existsSync(path.dirname(file))) fs.mkdirSync(path.dirname(file));
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: VERSION, ...value }));
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false; // a read-only .git (some sandboxes): the agent simply gets no news
  }
}

function dropOld(dir) {
  try {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (Date.now() - fs.statSync(file).mtimeMs > KEEP_MS) fs.unlinkSync(file);
    }
  } catch {
    // another session cleaned up first, or nothing is there yet
  }
}

/** Only one process at a time holds `file`. */
function lock(file, stale = LOCK_STALE_MS) {
  try {
    if (Date.now() - fs.statSync(file).mtimeMs > stale) fs.unlinkSync(file);
  } catch {
    // no lock
  }
  try {
    if (!fs.existsSync(path.dirname(file))) fs.mkdirSync(path.dirname(file));
    fs.closeSync(fs.openSync(file, 'wx'));
    return true;
  } catch {
    return false;
  }
}

async function refresh(cwd) {
  const where = place(cwd);
  const local = readLocal(cwd, where);
  if (!local?.branch) return;
  const file = cacheFile(where.dir, local.branch);
  if (!lock(`${file}.lock`)) return;
  const before = readJson(file);
  try {
    const answer = await askGitHub(local, before);
    writeJson(file, {
      at: Date.now(),
      ...(answer.off ? {} : { answeredAt: Date.now() }),
      ...answer
    });
  } catch (error) {
    // Keep what was known, with its age; without gh or a network the agent still has the local half.
    writeJson(file, { ...before, at: Date.now(), error: plain(error.message) });
  } finally {
    fs.rmSync(`${file}.lock`, { force: true });
  }
}

function isFresh(cache) {
  if (!cache) return false;
  const checks = cache.pr?.checks;
  const moving = checks?.running || (checks?.passed && !checks.settled);
  const limit = cache.error || cache.off ? 'failed' : moving ? 'running' : 'idle';
  return Date.now() - cache.at < FRESH_MS[limit];
}

/** The value of `name` in a directory's `.env`. */
function dotEnv(dir, name) {
  try {
    const line = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*)$`, 'm').exec(
      fs.readFileSync(path.join(dir, '.env'), 'utf8')
    );
    return (line?.[1] || '')
      .replace(/\s+#.*$/, '')
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2');
  } catch {
    return '';
  }
}

/** Off (`0`), only what git knows (`local`), or with GitHub. GUARDEX_ON=0 turns it off with the rest. */
function mode({ top, dir }) {
  // `.env` is seldom committed, so a linked worktree has none: the one of the main checkout counts there.
  const setting = (name) =>
    (process.env[name]?.trim() || dotEnv(top, name) || dotEnv(path.resolve(dir, '../..'), name))
      .trim()
      .toLowerCase();
  const off = (value) => ['0', 'false', 'no', 'off'].includes(value);
  const own = setting('GUARDEX_GIT_AWARENESS');
  if (off(own) || off(setting('GUARDEX_ON'))) return 'off';
  return own === 'local' ? 'local' : 'full';
}

/** Ask GitHub in a process of its own, so no hook ever waits for the network. */
function refreshLater(where, branch, cache) {
  if (!branch || isFresh(cache) || mode(where) !== 'full') return false;
  spawn(process.execPath, [__filename, 'refresh'], {
    cwd: where.top,
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  })
    .on('error', () => {})
    .unref();
  return true;
}

// --- words ------------------------------------------------------------------------------------------------------

function checksText({ checks }, local) {
  if (!checks) return 'checks: unknown';
  const parts = [];
  if (checks.failed.length) parts.push(`${checks.failed.length} failed (${list(checks.failed)})`);
  if (checks.running) parts.push(`${checks.running} running`);
  if (checks.passed) parts.push(`${checks.passed} passed`);
  if (checks.notStarted.length) {
    parts.push(
      `${checks.notStarted.length} never started because of GitHub billing, so no verdict`
    );
  }
  if (!parts.length) return 'no checks yet';
  // After a commit or a push the last answer still speaks of the commit before.
  const of = checks.sha === local.head ? '' : ` of commit ${short(checks.sha)}`;
  return `checks${of}: ${parts.join(', ')}`;
}

function mergedText(pr, local) {
  const from = `new work needs a new branch from origin/${plain(local.base || pr.base)}`;
  if (pr.unknown) {
    return `Pull request #${pr.number}, the last one of this branch name, is merged into ${pr.base}; its final commit ${short(pr.head)} is not in this checkout.`;
  }
  if (pr.extra) {
    return `Pull request #${pr.number} of this branch is already merged into ${pr.base}, without the last ${plural(pr.extra, 'commit')} here. A push to ${plain(local.branch)} does not bring them to ${pr.base}: ${from}.`;
  }
  return `Pull request #${pr.number} of this branch is already merged into ${pr.base}. A further push to ${plain(local.branch)} does not reach ${pr.base}: ${from}.`;
}

function prText(pr, local, asOf) {
  if (pr.state === 'merged') return mergedText(pr, local);
  if (pr.state === 'closed')
    return `Pull request #${pr.number} of this branch was closed unmerged.`;
  const parts = [checksText(pr, local)];
  if (pr.review) parts.push(`review: ${pr.review.overall}`);
  if (pr.conflict) parts.push(`conflicts with ${pr.base}`);
  if (pr.comments) parts.push(plural(pr.comments, 'comment'));
  const old = Date.now() - asOf > OLD_MS ? ` ${ago(asOf)}, when GitHub last answered` : '';
  return `Pull request #${pr.number} into ${pr.base} ${old ? 'was' : 'is'} open${pr.draft ? ' (draft)' : ''}${old}; ${parts.join('; ')}.`;
}

function apartText({ sha, why, confirmed, commits, number, state }, local, { asOf, dated }) {
  const branch = plain(local.branch);
  const old = dated || Date.now() - asOf > OLD_MS;
  const when = old ? ` when it last answered (${ago(asOf)})` : '';
  const [is, has] = old ? ['was', 'had'] : ['is', 'has'];
  if (why === 'rewritten') {
    const there = !confirmed
      ? 'a plain push is rejected if GitHub still has the old commits'
      : `GitHub ${old ? 'had' : 'still has'} the old commits${when}, and rejects a plain push over them`;
    return `${branch} was rewritten here after its last push (rebase, amend or reset): ${there}.`;
  }
  if (!confirmed) {
    return `The last fetched copy of origin/${branch} (${short(sha)}) has ${plural(commits || 0, 'commit')} that ${commits === 1 ? 'is' : 'are'} not in the branch here.`;
  }
  if (why === 'missing') {
    return `On GitHub, ${branch} ${is} at ${short(sha)}${when}, which this checkout does not have: someone else pushed to it. A push is rejected until that is fetched and merged.`;
  }
  if (why === 'old') {
    return `On GitHub, ${branch} ${is} still the branch of ${state} pull request #${number}${when}. A plain push to that name is rejected while it is there.`;
  }
  return `On GitHub, ${branch} (${short(sha)}) ${has} ${plural(commits, 'commit')}${when} that this checkout has fetched but not merged. A push is rejected until then.`;
}

const overlapText = (overlap, base) =>
  `Files changed both here and in the newer ${base}: ${list(overlap)}.`;

function snapshot(local, remote) {
  const lines = [];
  const base = local.base && plain(local.base);
  const onBase = local.branch === local.base;
  if (!local.branch) {
    lines.push(
      `HEAD is detached at ${short(local.head)}: a commit made here belongs to no branch.`
    );
  } else if (local.rebasing) {
    lines.push(
      `Unfinished ${local.operation} of branch ${plain(local.branch)}: HEAD is detached until it ends.`
    );
  } else {
    const parts = [];
    const { pr, unpushed } = remote;
    const landed = pr?.state === 'merged' && pr.extra === 0;
    if (!onBase && local.aheadOfBase && !landed) {
      parts.push(`${plural(local.aheadOfBase, 'commit')} not in ${base}`);
    }
    if (unpushed && !landed) {
      const when = remote.dated ? ` when GitHub last answered (${ago(remote.asOf)})` : '';
      parts.push(`${unpushed} not pushed${when}`);
    }
    if (remote.behind) parts.push(`${remote.behind} behind ${onBase ? `origin/${base}` : base}`);
    const target = pr?.state === 'open' ? pr.base : base;
    const goes = onBase || !target ? '' : `, which goes to ${target}`;
    lines.push(
      `Branch ${plain(local.branch)}${goes}${parts.length ? `: ${parts.join(', ')}` : ''}.`
    );
  }
  if (remote.overlap.length) lines.push(overlapText(remote.overlap, base));
  if (local.operation && !local.rebasing) {
    lines.push(`Unfinished ${local.operation} in this checkout.`);
  }

  const conflicts = local.files.filter(({ xy }) => xy === 'UU').map(({ file }) => file);
  if (conflicts.length) lines.push(`Unresolved conflicts: ${list(conflicts)}.`);
  const dirty = local.files.filter(({ xy }) => xy !== 'UU').map(({ file }) => file);
  if (dirty.length) lines.push(`Uncommitted (${dirty.length}): ${list(dirty)}.`);
  else if (!conflicts.length) lines.push('Working tree clean.');
  if (local.stash) lines.push(`Stash: ${plural(local.stash, 'entry', 'entries')}.`);

  if (remote.pr) lines.push(prText(remote.pr, local, remote.asOf));
  if (remote.apart) lines.push(apartText(remote.apart, local, remote));
  if (local.head) {
    const log = (git(local.top, ['log', '-n', '3', '--format=%h %s']) || '').split('\n');
    lines.push(`Last commits: ${log.map((line) => plain(line, 80)).join(' | ')}`);
  }
  return lines;
}

// --- what changed -----------------------------------------------------------------------------------------------

/** What to remember of the checkout. A size and a time per changed file show an edit to an already changed one. */
function rememberLocal(local, baseline) {
  const files = {};
  for (const { xy, file } of local.files.slice(0, MAX_STAMPED)) {
    let stamp = '';
    try {
      const { size, mtimeMs } = fs.lstatSync(path.join(local.top, file));
      stamp = ` ${size} ${mtimeMs}`;
    } catch {
      // deleted
    }
    files[file] = `${xy}${stamp}`;
  }
  const { branch, head, operation } = local;
  return { branch, head, operation, files, total: local.files.length, baseline };
}

const rememberRemote = ({ pr, behind, overlap, apart }, { branch }, at = 0) => ({
  branch,
  pr,
  behind,
  overlap,
  apart,
  at
});

function localNews(before, local) {
  const lines = [];
  const now = rememberLocal(local);
  if (now.branch !== before.branch) {
    lines.push(
      `This checkout is now on ${now.branch ? plain(now.branch) : `a detached HEAD at ${short(now.head)}`}; it was on ${plain(before.branch) || 'a detached HEAD'}.`
    );
  } else if (now.head !== before.head) {
    const added =
      hasCommit(local.top, before.head) && isAncestor(local.top, before.head, now.head)
        ? count(local.top, [`${before.head}..${now.head}`])
        : null;
    if (added) {
      const log = git(local.top, [
        'log',
        '-n',
        '3',
        '--format=%h %s',
        `${before.head}..${now.head}`
      ]);
      const titles = (log || '').split('\n').map((line) => plain(line, 80));
      lines.push(
        `${plural(added, 'new commit')} on ${plain(now.branch)}: ${titles.join(' | ')}${added > 3 ? ' | …' : ''}`
      );
    } else {
      lines.push(
        `${plain(now.branch)} was moved from ${short(before.head) || 'nothing'} to ${short(now.head)} (reset, rebase or amend).`
      );
    }
  }
  if (now.operation !== before.operation) {
    if (now.operation) lines.push(`Unfinished ${now.operation} in this checkout.`);
    else lines.push(`The ${before.operation} in this checkout is over.`);
  }
  if (Math.max(now.total, before.total) > MAX_STAMPED) {
    // Too many to compare one by one.
    if (now.total !== before.total) {
      lines.push(`The number of uncommitted files went from ${before.total} to ${now.total}.`);
    }
  } else {
    const files = Object.keys(now.files).filter((file) => now.files[file] !== before.files[file]);
    if (files.length) lines.push(`Uncommitted files changed: ${list(files)}.`);
    // After a commit or a branch switch the list empties by itself; only then is it no news.
    const gone = Object.keys(before.files).filter((file) => !(file in now.files));
    if (gone.length && now.head === before.head) {
      lines.push(`No longer different from the last commit: ${list(gone)}.`);
    }
  }
  if (!lines.length) return [];
  const since =
    before.baseline === 'stop'
      ? 'Since the end of your last turn (the user, another session or a background job)'
      : 'Since you last looked (your own work may be among it)';
  return [`${since}:`, ...lines];
}

/**
 * News from GitHub, and what the session knows once it was told: `{ lines, known }`.
 *
 * `quiet` leaves out what can wait for the next prompt, so a base branch that moves every ten minutes does not
 * interrupt a turn; what was left out stays news. Comments are only counted: their text is other people's, and the
 * agent reads it when it decides to. `floor` is the number of comments that do not wake an idle session.
 */
function remoteNews(seen, now, local, { quiet = false, floor = null, at = 0 } = {}) {
  const lines = [];
  const known = rememberRemote(now, local, at);
  // What was known about another branch says nothing about this one.
  const before = seen.branch === local.branch ? seen : { behind: now.behind, overlap: [] };
  const { pr } = now;
  const old = before.pr?.number === pr?.number ? before.pr : null;
  if (pr && pr.state !== 'open') {
    if (old?.state !== pr.state) lines.push(prText(pr, local));
  } else if (pr) {
    const { checks } = pr;
    const last = checks && old?.checks && old.checks.sha === checks.sha ? old.checks : null;
    const failed = checks ? checks.failed.filter((name) => !last?.failed.includes(name)) : [];
    const green = (it) =>
      it?.settled && it.passed && !it.running && !it.failed.length && !it.notStarted.length;
    if (failed.length) {
      lines.push(
        `Failed on pull request #${pr.number} (commit ${short(checks.sha)}): ${list(failed)}.`
      );
    } else if (green(checks) && !green(last)) {
      lines.push(
        `Checks on pull request #${pr.number}: all ${checks.passed} passed (commit ${short(checks.sha)}).`
      );
    }
    if (pr.conflict && !old?.conflict) {
      lines.push(`Pull request #${pr.number} now conflicts with ${pr.base}.`);
    }
    if (pr.review?.id > (old?.review?.id ?? 0)) {
      const { newest, overall } = pr.review;
      const still = newest === overall ? '' : `; another review still has ${overall}`;
      lines.push(`Review of pull request #${pr.number}: ${newest}${still}.`);
    } else if (
      old?.review?.overall === 'changes requested' &&
      pr.review?.overall !== 'changes requested'
    ) {
      lines.push(`The request for changes on pull request #${pr.number} was dismissed.`);
    }
    const told = old ? old.comments : (floor ?? pr.comments);
    if (pr.comments > Math.max(told, floor ?? 0)) {
      const comments = plural(pr.comments - told, 'new comment');
      lines.push(`${comments} on pull request #${pr.number}, any of your own included.`);
    } else if (pr.comments > told) known.pr = { ...pr, comments: told };
    if (!old && !lines.length) {
      if (quiet) known.pr = null;
      else lines.push(prText(pr, local, now.asOf));
    }
  }
  const theirs = ['missing', 'unmerged'].includes(now.apart?.why);
  if (theirs && now.apart.sha !== before.apart?.sha) {
    lines.push(apartText(now.apart, local, now));
  }
  const overlap = now.overlap.filter((file) => !before.overlap.includes(file));
  if (now.behind > (before.behind ?? 0)) {
    if (quiet) known.behind = before.behind ?? 0;
    else {
      lines.push(
        `${plain(local.base)} moved on: this checkout is now ${plural(now.behind, 'commit')} behind it.`
      );
    }
  }
  if (overlap.length) lines.push(overlapText(overlap, plain(local.base)));
  return { lines, known };
}

function frame(title, lines) {
  const text = [title, ...lines.map((line) => (line.endsWith(':') ? line : `- ${line}`))].join(
    '\n'
  );
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

// --- entry points -----------------------------------------------------------------------------------------------

async function onHook(input) {
  const event = input.hook_event_name;
  // A subagent would use up the news its parent needs.
  if (!EVENTS.has(event) || input.agent_id) return null;
  const cwd = input.cwd || process.cwd();
  const where = place(cwd);
  if (!where || mode(where) === 'off') return null;
  const file = sessionFile(where.dir, input.session_id || '', where.top);
  const seen = readJson(file);

  if (event === 'PostToolUse') {
    // Runs after every command, so the common case ends after reading two small files.
    if (!seen) return null;
    const branch = git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (!branch) return null;
    const cache = readJson(cacheFile(where.dir, branch));
    refreshLater(where, branch, cache);
    if (!cache || cache.at <= seen.remote.at) return null;
    // Commands run in parallel, and so do their hooks: one of them tells it.
    if (!lock(`${file}.lock`, HOOK_LOCK_STALE_MS)) return null;
    try {
      const latest = readJson(file);
      const local = latest && cache.at > latest.remote.at && readLocal(cwd, where);
      if (!local) return null;
      const options = { quiet: true, at: cache.at };
      const { lines, known } = remoteNews(latest.remote, readRemote(local, cache), local, options);
      if (!writeJson(file, { ...latest, remote: known }) || !lines.length) return null;
      return frame('GUARDEX, news from GitHub:', lines);
    } finally {
      fs.rmSync(`${file}.lock`, { force: true });
    }
  }

  const local = readLocal(cwd, where);
  if (!local) return null;
  if (event === 'Stop') {
    if (seen) writeJson(file, { ...seen, local: rememberLocal(local, 'stop') });
    return null;
  }

  const read = () => local.branch && readJson(cacheFile(where.dir, local.branch));
  const save = () =>
    writeJson(file, {
      local: rememberLocal(local, 'turn'),
      remote: rememberRemote(remote, local, cache?.at)
    });
  const picture = () =>
    frame(
      'GUARDEX git state (later changes are reported when they happen):',
      snapshot(local, remote)
    );
  const starting = event === 'SessionStart' || !seen;
  let cache = read();
  let remote = readRemote(local, cache);
  // Where nothing can be remembered, every prompt would look like the first one.
  if (!save()) return event === 'SessionStart' ? picture() : null;
  if (refreshLater(where, local.branch, cache) && starting && !cache?.error && !cache?.off) {
    const asked = cache?.at || 0;
    for (const end = Date.now() + START_WAIT_MS; Date.now() < end; ) {
      await sleep(100);
      cache = read();
      if ((cache?.at || 0) <= asked) continue;
      remote = readRemote(local, cache);
      save();
      break;
    }
  }
  if (event === 'SessionStart') dropOld(where.dir);
  if (starting) return picture();
  const lines = [...remoteNews(seen.remote, remote, local).lines, ...localNews(seen.local, local)];
  return lines.length ? frame('GUARDEX, git changes:', lines) : null;
}

/**
 * Whether the program that started this process is still there. A session that is killed leaves its background hooks
 * running, and a shell may stand between the two, so its parent counts as well.
 */
function parentAlive() {
  const parents = () => {
    const { stdout } = spawnSync('ps', ['-o', 'ppid=', '-p', String(process.ppid)], {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS
    });
    return `${process.ppid} ${(stdout || '').trim()}`;
  };
  const first = parents();
  return () => parents() === first;
}

/** One look at a subscribed branch: its news as text, null for none, undefined when it is over. */
async function lookAt(target, input, every) {
  const { file, me } = target;
  const now = readJson(file);
  // Ended by `unsubscribe`, or the session went on and its next stop started a newer watch.
  if (!now || (target.looked && now.watcher !== me.watcher)) return undefined;
  writeJson(file, { ...now, ...me, beat: Date.now() });
  const where = place(now.top);
  if (!where || mode(where) !== 'full') return undefined;
  const github = cacheFile(where.dir, now.branch);
  if (Date.now() - (readJson(github)?.at || 0) > every / 2) await refresh(now.top);
  const local = readLocal(now.top, where);
  const cache = readJson(github);
  if (local?.branch !== now.branch || !cache) return undefined;
  const remote = readRemote(local, cache);
  // Comments that were there when the turn ended may be the agent's own: they wait for the next prompt instead of
  // waking it, or each answer it writes would wake it again.
  if (!target.looked) target.floor = remote.pr?.comments || 0;
  target.looked = true;
  // A session in another checkout of the repository has no memory of this one, so the subscription keeps it.
  const memory = sessionFile(where.dir, input.session_id || '', where.top);
  const seen = readJson(memory);
  const { lines, known } = remoteNews(seen?.remote || now.known, remote, local, {
    quiet: true,
    floor: target.floor,
    at: cache.at
  });
  const over = remote.pr && remote.pr.state !== 'open';
  if (over) fs.rmSync(file, { force: true });
  if (!lines.length) return over ? undefined : null;
  if (seen) writeJson(memory, { ...(readJson(memory) || seen), remote: known });
  else if (!over) writeJson(file, { ...readJson(file), known });
  return frame(
    `GUARDEX, news from GitHub about ${plain(now.branch)}, which you subscribed to:`,
    lines
  );
}

/**
 * Wait beside an idle session until a pull request it subscribed to has news. Resolves to the text, or null. The
 * session may stand in another checkout than the branch: with gx the work is in a linked worktree.
 */
async function watch(
  input,
  { every = WATCH_EVERY_MS, until = WATCH_FOR_MS, alive = parentAlive() } = {}
) {
  if (input.agent_id) return null;
  const cwd = input.cwd || process.cwd();
  const where = place(cwd);
  if (!where || !fs.existsSync(where.dir)) return null;
  const branch = git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const session = hash(input.session_id || '');
  const me = { session, watcher: `${process.pid}-${Date.now()}` };
  let targets = fs
    .readdirSync(where.dir)
    .filter((name) => /^watch-\w+\.json$/.test(name))
    .map((name) => ({ file: path.join(where.dir, name), me }))
    .filter(({ file }) => {
      const claimed = readJson(file);
      if (!claimed) return false;
      if (claimed.owner === session) return true;
      if (claimed.branch !== branch) return false;
      // One session per branch is woken: the one that subscribed, or another in that checkout once that one is gone.
      const patience = claimed.owner === claimed.session ? OWNER_GONE_MS : WATCHER_GONE_MS;
      const free = !claimed.session || claimed.session === session;
      return free || Date.now() - claimed.beat > patience;
    });
  for (const end = Date.now() + until; Date.now() < end && targets.length; await sleep(every)) {
    if (!alive()) return null;
    const over = new Set();
    for (const target of targets) {
      const news = await lookAt(target, input, every);
      if (news) return news;
      if (news === undefined) over.add(target);
    }
    targets = targets.filter((target) => !over.has(target));
  }
  return null;
}

/**
 * Turn the wake-up on or off for the branch in `cwd`. Claude Code names the session in the environment of its
 * commands; without a name the first session of the branch that ends a turn is woken.
 */
function subscribe(cwd, on = true, session = process.env.CLAUDE_CODE_SESSION_ID) {
  const where = place(cwd);
  const branch = where && git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!branch) throw new Error('Not on a branch: there is no pull request to follow here.');
  const file = watchFile(where.dir, branch);
  if (!on) {
    fs.rmSync(file, { force: true });
    return { branch, subscribed: false };
  }
  if (mode(where) !== 'full') {
    throw new Error('News from GitHub are off here (GUARDEX_GIT_AWARENESS or GUARDEX_ON).');
  }
  if (!githubRepo(git(where.top, ['remote', 'get-url', 'origin']))) {
    throw new Error('The remote origin is not on GitHub: there is no pull request to follow.');
  }
  const owner = session ? hash(session) : undefined;
  const cache = readJson(cacheFile(where.dir, branch));
  const local = readLocal(cwd, where);
  const claim = {
    branch,
    top: where.top,
    owner,
    session: owner,
    beat: Date.now(),
    known: rememberRemote(readRemote(local, cache), local, cache?.at)
  };
  if (!writeJson(file, claim)) throw new Error(`Cannot write ${file}.`);
  return { branch, subscribed: true, pr: cache?.pr?.state === 'open' ? cache.pr.number : null };
}

/** The same facts for `gx context` and the MCP server. Reads only: no network, nothing written. */
function summary(cwd) {
  const where = place(cwd);
  const local = readLocal(cwd, where);
  if (!local) return null;
  const cache = local.branch && readJson(cacheFile(where.dir, local.branch));
  const { behind, overlap, pr, apart, unpushed, asOf, dated } = readRemote(local, cache);
  return {
    base: local.base,
    ahead: local.aheadOfBase,
    behind,
    unpushed,
    ...(local.operation ? { operation: local.operation } : {}),
    ...(overlap.length ? { changedOnBothSides: overlap.slice(0, 25) } : {}),
    ...(apart ? { pushRejected: apartText(apart, local, { asOf, dated }) } : {}),
    ...(pr ? { pr: prText(pr, local, asOf) } : {}),
    ...(asOf ? { gitHubAnsweredAt: new Date(asOf).toISOString() } : {})
  };
}

function readInput() {
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8')) || {};
  } catch {
    return {};
  }
}

async function main(command) {
  if (command === 'refresh') return refresh(process.cwd());
  if (command === 'subscribe' || command === 'unsubscribe') {
    const { branch, subscribed } = subscribe(process.cwd(), command === 'subscribe');
    console.log(
      `${plain(branch)}: ${subscribed ? 'following' : 'no longer following'} its pull request.`
    );
    return;
  }
  const input = readInput();
  if (command === 'watch') {
    const news = await watch(input);
    if (!news) return;
    process.stderr.write(`${news}\n`);
    process.exitCode = 2;
    return;
  }
  const additionalContext = await onHook(input);
  if (!additionalContext) return;
  const hookSpecificOutput = { hookEventName: input.hook_event_name, additionalContext };
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput })}\n`);
}

module.exports = {
  githubRepo,
  onHook,
  parseStatus,
  readLocal,
  refresh,
  remoteNews,
  subscribe,
  summary,
  verdictOf,
  watch
};

if (require.main === module) {
  const command = process.argv[2];
  main(command).catch((error) => {
    if (!command?.endsWith('subscribe')) return; // a hook that fails must not disturb the agent
    console.error(error.message);
    process.exitCode = 1;
  });
}
