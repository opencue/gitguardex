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
const KEEP_MS = 14 * 86_400_000;
const WATCH_EVERY_MS = 90_000;
const WATCH_FOR_MS = 4 * 3_600_000 - 5 * 60_000;
const WATCHER_GONE_MS = 5 * 60_000;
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
  // Optional locks off: a background `git status` must not hold index.lock while the agent commits.
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };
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
  const status = { head: null, branch: null, stash: 0, files: [] };
  const entries = text.split('\0');
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.startsWith('# ')) {
      const [, key, ...rest] = entry.split(' ');
      const value = rest.join(' ');
      if (key === 'branch.oid') status.head = value === '(initial)' ? null : value;
      else if (key === 'branch.head') status.branch = value === '(detached)' ? null : value;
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
  const local = { top, ...parseStatus(raw), operation: operationIn(gitDir) };
  local.base = baseOf(top, local.branch);
  const tracked = `refs/remotes/origin/${local.base}`;
  local.baseSha =
    local.base &&
    (git(top, ['rev-parse', '--verify', '--quiet', tracked]) ||
      git(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${local.base}`]));
  // No common commit means a shallow clone or an unrelated history: counting would invent numbers.
  local.mergeBase =
    local.head && local.baseSha ? git(top, ['merge-base', local.baseSha, 'HEAD']) : null;
  // Our copy of the pushed branch. Not the configured upstream: a branch cut from origin/main often tracks that.
  local.pushed =
    local.branch &&
    git(top, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${local.branch}`]);
  local.aheadOfBase = local.mergeBase ? count(top, [`${local.baseSha}..HEAD`]) : null;
  local.behindBase = local.mergeBase ? count(top, [`HEAD..${local.baseSha}`]) : null;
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
    !(hasCommit(local.top, remote.tip) && isAncestor(local.top, remote.tip, 'HEAD'))
      ? remote
      : null;
  const behind = local.behindBase + (more?.ahead || 0);
  if (!behind || (!local.aheadOfBase && !local.files.length)) return { behind, overlap: [] };
  const mine = new Set([
    ...paths(git(local.top, ['diff', '--name-only', '-z', local.mergeBase])),
    ...local.files.map(({ file }) => file)
  ]);
  const theirs = new Set([
    ...paths(git(local.top, ['diff', '--name-only', '-z', local.mergeBase, local.baseSha])),
    ...(more?.files || [])
  ]);
  return { behind, overlap: [...mine].filter((file) => theirs.has(file)).sort() };
}

/**
 * How the branch's merged pull request relates to this checkout. A name can be used again after its pull request was
 * merged, and then the old one says nothing about the work here: null.
 */
function mergedAs(local, pr) {
  const { top, head, baseSha } = local;
  if (!hasCommit(top, pr.head)) return { unknown: true };
  if (pr.head === head) return { extra: 0 };
  if (isAncestor(top, head, pr.head)) {
    return baseSha && isAncestor(top, head, baseSha) ? null : { extra: 0 };
  }
  if (!isAncestor(top, pr.head, head)) return null;
  const extra = count(top, ['HEAD', `^${pr.head}`, ...(baseSha ? [`^${baseSha}`] : [])]);
  return extra ? { extra } : null;
}

/** GitHub's last answer, read against this checkout. */
function readRemote(local, cache) {
  const news = baseNews(local, cache);
  let pr = cache?.pr || null;
  if (pr?.state === 'merged') {
    const landed = mergedAs(local, pr);
    pr = landed && { ...pr, ...landed };
  }
  const onGitHub = pr?.state === 'open' ? pr.head : cache?.tip;
  const missing = onGitHub && !hasCommit(local.top, onGitHub) ? onGitHub : null;
  const tip = missing ? local.pushed : onGitHub || local.pushed;
  return {
    behind: news.behind,
    // After a squash merge the branch and the base differ in every file the pull request had.
    overlap: pr?.state === 'merged' && pr.extra === 0 ? [] : news.overlap,
    pr,
    missing,
    unpushed: tip ? count(local.top, [`${tip}..HEAD`]) : null
  };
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
  // A cloud session reaches GitHub through a proxy on its own machine; an SSH alias has no dot.
  if (host === '127.0.0.1' || host === 'localhost') return { slug, host: null };
  if (host.includes('github') || host.endsWith('.ghe.com')) {
    return { slug, host: host.includes('.') ? host : null };
  }
  return null;
}

function ghApi(top, repo, route) {
  const args = [
    'api',
    ...(repo.host ? ['--hostname', repo.host] : []),
    `repos/${repo.slug}/${route}`
  ];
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
      (error, stdout) => {
        if (error) return reject(new Error(`gh ${route.split('?')[0]} failed`));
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
  for (const { user, state } of reviews) {
    if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(state))
      last.set(user?.login, state);
  }
  const states = [...last.values()];
  if (states.includes('CHANGES_REQUESTED')) return 'changes requested';
  return states.includes('APPROVED') ? 'approved' : null;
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

async function checksOf(api, sha, before) {
  const [runs, status] = await Promise.all([
    checkRuns(api, sha),
    api(`commits/${sha}/status?per_page=100`)
  ]);
  const checks = { passed: 0, running: 0, failed: [], notStarted: [] };
  for (const run of runs) {
    // A run that a newer one of the same name replaced was cancelled, not failed.
    const replaced =
      run.conclusion === 'cancelled' &&
      runs.some(({ name, started_at }) => name === run.name && started_at > run.started_at);
    if (replaced) continue;
    if (run.status !== 'completed') checks.running += 1;
    else if (!FAILED.has(run.conclusion)) checks.passed += run.conclusion === 'success' ? 1 : 0;
    else {
      // An unpaid GitHub bill makes every job red without running it. That is no verdict on the code.
      const known = before?.notStarted?.includes(run.name) && before.sha === sha;
      const billing =
        known ||
        (run.app?.slug === 'github-actions' &&
          run.output?.annotations_count === 1 &&
          (await api(`check-runs/${run.id}/annotations`)).some((note) =>
            NOT_STARTED.test(note.message)
          ));
      checks[billing ? 'notStarted' : 'failed'].push(run.name);
    }
  }
  for (const { state, context } of status.statuses || []) {
    if (state === 'pending') checks.running += 1;
    else if (state === 'success') checks.passed += 1;
    else checks.failed.push(context);
  }
  return { ...checks, sha };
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
  const [detail, reviews, checks] = await Promise.all([
    api(`pulls/${pr.number}`),
    api(`pulls/${pr.number}/reviews?per_page=100`),
    checksOf(api, pr.head, before?.checks)
  ]);
  return {
    ...pr,
    draft: Boolean(detail.draft),
    // GitHub works this out after every push; until then keep the last answer.
    conflict:
      detail.mergeable === null
        ? Boolean(before?.number === pr.number && before.conflict)
        : detail.mergeable === false,
    comments: (detail.comments || 0) + (detail.review_comments || 0),
    review: verdictOf(reviews),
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
  // An open pull request already names the tip of its branch.
  const tip =
    pr?.state === 'open' || !onBranch
      ? null
      : await api(`branches/${encodeURIComponent(local.branch)}`).then(
          (branch) => branch.commit.sha,
          () => null
        );
  return { pr, base, tip, ...(error ? { error } : {}) };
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

/** One process asks GitHub about a branch at a time. */
function lock(file) {
  try {
    if (Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS) fs.unlinkSync(file);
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
    writeJson(file, { at: Date.now(), ...(await askGitHub(local, before)) });
  } catch (error) {
    // Keep what was known; without gh or a network the agent still has the local half.
    writeJson(file, { ...before, at: Date.now(), error: plain(error.message) });
  } finally {
    fs.rmSync(`${file}.lock`, { force: true });
  }
}

function isFresh(cache) {
  if (!cache) return false;
  const limit =
    cache.error || cache.off ? 'failed' : cache.pr?.checks?.running ? 'running' : 'idle';
  return Date.now() - cache.at < FRESH_MS[limit];
}

/** Off (`0`), only what git knows (`local`), or with GitHub. GUARDEX_ON=0 turns it off with the rest. */
function mode(top) {
  const setting = (name) => {
    if (process.env[name]?.trim()) return process.env[name].trim().toLowerCase();
    try {
      const line = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*)$`, 'm').exec(
        fs.readFileSync(path.join(top, '.env'), 'utf8')
      );
      return (line?.[1] || '')
        .replace(/\s+#.*$/, '')
        .trim()
        .replace(/^(['"])(.*)\1$/, '$2')
        .toLowerCase();
    } catch {
      return '';
    }
  };
  const off = (value) => ['0', 'false', 'no', 'off'].includes(value);
  const own = setting('GUARDEX_GIT_AWARENESS');
  if (off(own) || off(setting('GUARDEX_ON'))) return 'off';
  return own === 'local' ? 'local' : 'full';
}

/** Ask GitHub in a process of its own, so no hook ever waits for the network. */
function refreshLater(local, cache) {
  if (!local.branch || isFresh(cache) || mode(local.top) !== 'full') return false;
  spawn(process.execPath, [__filename, 'refresh'], {
    cwd: local.top,
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  })
    .on('error', () => {})
    .unref();
  return true;
}

// --- words ------------------------------------------------------------------------------------------------------

function checksText({ checks }) {
  const parts = [];
  if (checks.failed.length) parts.push(`${checks.failed.length} failed (${list(checks.failed)})`);
  if (checks.running) parts.push(`${checks.running} running`);
  if (checks.passed) parts.push(`${checks.passed} passed`);
  if (checks.notStarted.length) {
    parts.push(
      `${checks.notStarted.length} never started because of GitHub billing, so no verdict`
    );
  }
  return parts.length ? `checks: ${parts.join(', ')}` : 'no checks yet';
}

function mergedText(pr, local) {
  const from = `new work needs a new branch from origin/${pr.base}`;
  if (pr.unknown) {
    return `Pull request #${pr.number}, the last one of this branch name, is merged into ${pr.base}; its final commit ${short(pr.head)} is not in this checkout.`;
  }
  if (pr.extra) {
    return `Pull request #${pr.number} of this branch is already merged into ${pr.base}, without the last ${plural(pr.extra, 'commit')} here. A push to ${plain(local.branch)} does not bring them to ${pr.base}: ${from}.`;
  }
  return `Pull request #${pr.number} of this branch is already merged into ${pr.base}. A further push to ${plain(local.branch)} does not reach ${pr.base}: ${from}.`;
}

function prText(pr, local) {
  if (pr.state === 'merged') return mergedText(pr, local);
  if (pr.state === 'closed')
    return `Pull request #${pr.number} of this branch was closed unmerged.`;
  const parts = [checksText(pr)];
  if (pr.review) parts.push(`review: ${pr.review}`);
  if (pr.conflict) parts.push(`conflicts with ${pr.base}`);
  if (pr.comments) parts.push(plural(pr.comments, 'comment'));
  return `Pull request #${pr.number} into ${pr.base} is open${pr.draft ? ' (draft)' : ''}; ${parts.join('; ')}.`;
}

const missingText = (sha, branch) =>
  `The branch on GitHub is at ${short(sha)}, which this checkout does not have: someone else pushed to ${plain(branch)}. A push is rejected until that is fetched and merged.`;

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
  } else {
    const parts = [];
    const landed = remote.pr?.state === 'merged' && remote.pr.extra === 0;
    if (!onBase && local.aheadOfBase && !landed) {
      parts.push(`${plural(local.aheadOfBase, 'commit')} not in ${base}`);
      if (remote.unpushed === null) parts.push('never pushed');
    }
    if (remote.unpushed) parts.push(`${remote.unpushed} not pushed`);
    if (remote.behind) parts.push(`${remote.behind} behind ${onBase ? `origin/${base}` : base}`);
    const goes = onBase || !base ? '' : `, which goes to ${base}`;
    lines.push(
      `Branch ${plain(local.branch)}${goes}${parts.length ? `: ${parts.join(', ')}` : ''}.`
    );
  }
  if (remote.overlap.length) lines.push(overlapText(remote.overlap, base));
  if (local.operation) lines.push(`Unfinished ${local.operation} in this checkout.`);

  const conflicts = local.files.filter(({ xy }) => xy === 'UU').map(({ file }) => file);
  if (conflicts.length) lines.push(`Unresolved conflicts: ${list(conflicts)}.`);
  const dirty = local.files.filter(({ xy }) => xy !== 'UU').map(({ file }) => file);
  if (dirty.length) lines.push(`Uncommitted (${dirty.length}): ${list(dirty)}.`);
  else if (!conflicts.length) lines.push('Working tree clean.');
  if (local.stash) lines.push(`Stash: ${plural(local.stash, 'entry', 'entries')}.`);

  if (remote.pr) lines.push(prText(remote.pr, local));
  if (remote.missing) lines.push(missingText(remote.missing, local.branch));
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
  return { branch, head, operation, files, baseline };
}

const rememberRemote = ({ pr, behind, overlap, missing }, { branch }, at = 0) => ({
  branch,
  pr,
  behind,
  overlap,
  missing,
  at
});

/** The same after telling only the urgent part: how far the base moved on stays news for the next prompt. */
const rememberUrgent = (seen, remote, local, at) => ({
  ...rememberRemote(remote, local, at),
  behind:
    seen.branch === local.branch ? Math.min(seen.behind ?? 0, remote.behind ?? 0) : remote.behind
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
      hasCommit(local.top, before.head) && isAncestor(local.top, before.head, 'HEAD')
        ? count(local.top, [`${before.head}..HEAD`])
        : null;
    if (added) {
      const log = git(local.top, ['log', '-n', '3', '--format=%h %s', `${before.head}..HEAD`]);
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
  const files = Object.keys(now.files).filter((file) => now.files[file] !== before.files[file]);
  if (files.length) lines.push(`Uncommitted files changed: ${list(files)}.`);
  // After a commit or a branch switch the list empties by itself; only then is it no news.
  const gone = Object.keys(before.files).filter((file) => !(file in now.files));
  if (gone.length && now.head === before.head) {
    lines.push(`No longer different from the last commit: ${list(gone)}.`);
  }
  if (!lines.length) return [];
  const since =
    before.baseline === 'stop'
      ? 'Since the end of your last turn (the user, another session or a background job)'
      : 'Since you last looked (your own work may be among it)';
  return [`${since}:`, ...lines];
}

/**
 * News from GitHub. `quiet` leaves out what can wait for the next prompt, so a base branch that moves every ten
 * minutes does not interrupt a turn. Comments are only counted: their text is other people's, and the agent reads it
 * when it decides to.
 */
function remoteNews(seen, now, local, { quiet = false } = {}) {
  const lines = [];
  // What was known about another branch says nothing about this one.
  const before = seen.branch === local.branch ? seen : { behind: now.behind, overlap: [] };
  const { pr } = now;
  const old = before.pr?.number === pr?.number ? before.pr : null;
  if (pr && pr.state !== 'open') {
    if (old?.state !== pr.state) lines.push(prText(pr, local));
  } else if (pr) {
    const sameHead = old?.checks?.sha === pr.checks.sha;
    const failed = pr.checks.failed.filter(
      (name) => !(sameHead && old.checks.failed.includes(name))
    );
    const green = ({ checks }) => checks.passed > 0 && !checks.failed.length && !checks.running;
    if (failed.length) {
      lines.push(
        `Failed on pull request #${pr.number} (commit ${short(pr.checks.sha)}): ${list(failed)}.`
      );
    } else if (green(pr) && !(sameHead && green(old))) {
      lines.push(
        `All checks on pull request #${pr.number} passed (commit ${short(pr.checks.sha)}).`
      );
    }
    if (pr.conflict && !old?.conflict) {
      lines.push(`Pull request #${pr.number} now conflicts with ${pr.base}.`);
    }
    if (pr.review && pr.review !== old?.review) {
      lines.push(`Review of pull request #${pr.number}: ${pr.review}.`);
    }
    const comments = pr.comments - (old?.comments || 0);
    if (comments > 0) {
      lines.push(`${plural(comments, 'new comment')} on pull request #${pr.number}.`);
    }
    if (!old && !lines.length && !quiet) lines.push(prText(pr, local));
  }
  if (now.missing && now.missing !== before.missing) {
    lines.push(missingText(now.missing, local.branch));
  }
  const overlap = now.overlap.filter((file) => !before.overlap.includes(file));
  if (!quiet && now.behind > (before.behind ?? 0)) {
    lines.push(
      `${plain(local.base)} moved on: this checkout is now ${plural(now.behind, 'commit')} behind it.`
    );
  }
  if (overlap.length) lines.push(overlapText(overlap, plain(local.base)));
  return lines;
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
  if (!where || mode(where.top) === 'off') return null;
  const file = sessionFile(where.dir, input.session_id || '', where.top);
  const seen = readJson(file);

  if (event === 'PostToolUse') {
    // Runs after every command, so the common case ends after reading two small files.
    if (!seen) return null;
    const branch = git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const cache = branch && readJson(cacheFile(where.dir, branch));
    if (!branch) return null;
    if (!cache || cache.at <= seen.remote.at) {
      refreshLater({ top: where.top, branch }, cache);
      return null;
    }
    const local = readLocal(cwd, where);
    if (!local) return null;
    refreshLater(local, cache);
    const remote = readRemote(local, cache);
    const lines = remoteNews(seen.remote, remote, local, { quiet: true });
    const kept = rememberUrgent(seen.remote, remote, local, cache.at);
    // Read again: commands run in parallel, and so do their hooks.
    if (!writeJson(file, { ...(readJson(file) || seen), remote: kept }) || !lines.length)
      return null;
    return frame('GUARDEX, news from GitHub:', lines);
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
  if (refreshLater(local, cache) && starting && !cache?.error && !cache?.off) {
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
  const lines = [...remoteNews(seen.remote, remote, local), ...localNews(seen.local, local)];
  return lines.length ? frame('GUARDEX, git changes:', lines) : null;
}

/** Wait beside an idle session until its subscribed pull request has news. Resolves to the text, or null. */
async function watch(input, { every = WATCH_EVERY_MS, until = WATCH_FOR_MS } = {}) {
  if (input.agent_id) return null;
  const cwd = input.cwd || process.cwd();
  const where = place(cwd);
  const branch = where && git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!branch || mode(where.top) !== 'full') return null;
  const file = watchFile(where.dir, branch);
  const session = hash(input.session_id || '');
  const claimed = readJson(file);
  if (!claimed) return null;
  // One session per branch is woken: the one that already is, unless it is gone.
  if (claimed.session !== session && Date.now() - (claimed.beat || 0) < WATCHER_GONE_MS)
    return null;
  const mine = `${process.pid}-${Date.now()}`;
  const memory = sessionFile(where.dir, input.session_id || '', where.top);
  let floor = null;
  for (const end = Date.now() + until; Date.now() < end; await sleep(every)) {
    const now = readJson(file);
    // Ended by `unsubscribe`, or the session went on and its next stop started a newer watch.
    if (!now || (floor !== null && now.watcher !== mine)) return null;
    writeJson(file, { ...now, session, watcher: mine, beat: Date.now() });
    const github = cacheFile(where.dir, branch);
    if (Date.now() - (readJson(github)?.at || 0) > every / 2) await refresh(cwd);
    const local = readLocal(cwd, where);
    const cache = readJson(github);
    const seen = readJson(memory);
    if (!local || local.branch !== branch || !cache || !seen) return null;
    const remote = readRemote(local, cache);
    // Comments that were there when the turn ended may be the agent's own: they wait for the next prompt instead of
    // waking it, or each answer it writes would wake it again.
    floor ??= remote.pr?.comments || 0;
    const before = seen.remote.pr
      ? {
          ...seen.remote,
          pr: { ...seen.remote.pr, comments: Math.max(floor, seen.remote.pr.comments || 0) }
        }
      : seen.remote;
    const lines = remoteNews(before, remote, local, { quiet: true });
    const over = remote.pr && remote.pr.state !== 'open';
    if (over) fs.rmSync(file, { force: true });
    if (lines.length) {
      writeJson(memory, {
        ...(readJson(memory) || seen),
        remote: rememberUrgent(seen.remote, remote, local, cache.at)
      });
      return frame(
        `GUARDEX, news from GitHub about ${plain(branch)}, which you subscribed to:`,
        lines
      );
    }
    if (over) return null;
  }
  return null;
}

/** Turn the wake-up on or off for the branch in `cwd`. */
function subscribe(cwd, on = true) {
  const where = place(cwd);
  const branch = where && git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!branch) throw new Error('Not on a branch: there is no pull request to follow here.');
  const file = watchFile(where.dir, branch);
  if (on) {
    if (mode(where.top) !== 'full') {
      throw new Error('GitHub news are turned off here (GUARDEX_GIT_AWARENESS or GUARDEX_ON).');
    }
    if (!writeJson(file, { branch })) throw new Error(`Cannot write ${file}.`);
  } else fs.rmSync(file, { force: true });
  return { branch, subscribed: on };
}

/** The same facts for `gx context` and the MCP server. Reads only: no network, nothing written. */
function summary(cwd) {
  const where = place(cwd);
  const local = readLocal(cwd, where);
  if (!local) return null;
  const cache = local.branch && readJson(cacheFile(where.dir, local.branch));
  const { behind, overlap, pr, missing, unpushed } = readRemote(local, cache);
  return {
    base: local.base,
    ahead: local.aheadOfBase,
    behind,
    unpushed,
    ...(local.operation ? { operation: local.operation } : {}),
    ...(overlap.length ? { changedOnBothSides: overlap.slice(0, 25) } : {}),
    ...(missing ? { missingFromHere: missing } : {}),
    ...(pr ? { pr: prText(pr, local), askedGitHubAt: new Date(cache.at).toISOString() } : {})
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
