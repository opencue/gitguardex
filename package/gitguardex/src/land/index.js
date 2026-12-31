'use strict';

// gx land: the last way of a finished branch, in one command. It takes in the base, runs the checks of
// the repository and an independent review on the same commit at the same time, and only when both are
// green opens the pull request and merges exactly that commit.
//
// The settings live in the clone's git config, not in a file of the branch: a branch cannot loosen its
// own gate, and all worktrees of the clone share them.
//   guardex.landCheck       a command that has to pass (more than one: at the same time)
//   guardex.landSerial      a path only one branch at a time may land changes to (migrations)
//   guardex.landPrepare     runs in the turn, before the checks, when such a path changed (renumbering)
//   guardex.landReviewer    codex or claude (without it codex, in a Claude Code cloud session claude)
//   guardex.landReviewSkip  generated files the review leaves out
//   guardex.landReviewRules a file of the base with the project's rules for the reviewer
//   guardex.landStatus      the name of a commit status: the result of the checks, on GitHub (see proof.js)

const { execFileSync, spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { bugHunterEnabled } = require('../review/bug-hunter');
const { currentBranchName, readProtectedBranches, resolveBaseBranch } = require('../git');
const { github, inCloudSession } = require('./github');
const cloud = require('./cloud');
const { readProof, writeProof } = require('./proof');
const { readTickets, takeTicket } = require('./queue');
const { heavyInvocation, remoteOnly } = require('../heavy');

const USAGE =
  'Usage: gx land [--title <text>] [--body-file <file>] [--check <command>]... [--reviewer codex|claude] [--base <branch>] [--draft] [--autofix|--smart] [--dry-run] | gx land --queue [--json]';
/** Exit codes: what the caller has to do next. */
const RED = 1;
const USAGE_ERROR = 2;
const NEEDS_WORK = 3;
const NO_RESULT = 96;
/** A check that ends with one of these did not run to its end. */
const NOT_RUN = new Set([75, NO_RESULT]);
/** These and a signal (above 128) say nothing about the commit. */
const UNPROVEN = new Set([...NOT_RUN, 78, 124]);
const ROUNDS = 5;
const MAX_SMART_REPAIRS = 64;
const CHECK_TRIES = 3;
const BACKGROUND_TRIES = 12;
/** Files nobody reads in a diff. Anything else that cannot be shown stops gx land. */
const BINARY_FILE =
  /\.(png|jpe?g|gif|webp|avif|ico|icns|bmp|tiff?|psd|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|br|xz|7z|mp[34]|m4a|wav|ogg|webm|mov)$/i;

class Stop extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const say = (text) => console.log(`[gx land] ${text}`);
const wait = (ms, signal) => sleep(Number(process.env.GUARDEX_LAND_POLL_MS) || ms, undefined, { signal });

function parseArgs(args) {
  const options = { checks: [] };
  const values = {
    '--title': 'title',
    '--body-file': 'bodyFile',
    '--reviewer': 'reviewer',
    '--base': 'base'
  };
  const switches = {
    '--dry-run': 'dryRun',
    '--queue': 'queue',
    '--json': 'json',
    '--draft': 'draft',
    '--cloud': 'cloud',
    '--receive': 'receive',
    '--watch': 'watch',
    '--dispatch': 'dispatch',
    '--jobs': 'jobs',
    '--live': 'live',
    '--local': 'local',
    '--autofix': 'autofix',
    '--smart': 'smart',
    // The process that --draft leaves behind.
    '--background': 'background'
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (switches[arg]) {
      options[switches[arg]] = true;
      continue;
    }
    if (!values[arg] && arg !== '--check')
      throw new Stop(USAGE_ERROR, `Unknown option: ${arg}\n${USAGE}`);
    index += 1;
    const value = args[index];
    if (!value) throw new Stop(USAGE_ERROR, `${arg} needs a value\n${USAGE}`);
    if (arg === '--check') options.checks.push(value);
    else options[values[arg]] = value;
  }
  if ((options.receive || options.watch || options.dispatch) && args.length !== 1)
    throw new Stop(USAGE_ERROR, '--receive, --watch and --dispatch are standalone server commands');
  if (options.jobs ? args.some((a) => !['--jobs', '--local', '--live', '--json'].includes(a)) : options.local || options.live)
    throw new Stop(USAGE_ERROR, 'use gx jobs or gx dashboard');
  if (options.cloud && (options.checks.length || options.reviewer || options.background || options.queue))
    throw new Stop(USAGE_ERROR, '--cloud uses the server checks and reviewer; do not pass local commands');
  if (options.smart && (options.cloud || options.queue))
    throw new Stop(USAGE_ERROR, '--smart requires a local landing session, not a cloud handoff or queue query');
  if (options.smart) options.autofix = true;
  return options;
}

/** owner/name of a GitHub remote, so gh never picks the project a fork came from. */
function repoSlug(url) {
  const match = /github\.com[:/]+([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url);
  return match ? `${match[1]}/${match[2]}` : '';
}

function git(cwd, args, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure)
    throw new Error(`git ${args[0]} failed: ${(result.stderr || result.stdout).trim()}`);
  return { ok: result.status === 0, status: result.status, out: result.stdout.trimEnd(), err: result.stderr.trim() };
}

const lines = (text) => text.split('\n').filter(Boolean);
const configList = (root, key) =>
  lines(git(root, ['config', '--get-all', `guardex.${key}`], { allowFailure: true }).out);

function settings(root, options) {
  return {
    checks: [...configList(root, 'landCheck'), ...options.checks],
    focus: configList(root, 'landFocus').map((rule) => {
      const match = /^(?:"([^"]+)"|([^"\s]\S*))\s+(.+)$/.exec(rule);
      if (!match) throw new Stop(USAGE_ERROR, 'guardex.landFocus needs a git pathspec and a command');
      return { pathspec: match[1] ?? match[2], command: match[3] };
    }),
    serial: configList(root, 'landSerial'),
    prepare: configList(root, 'landPrepare').at(-1),
    skip: configList(root, 'landReviewSkip'),
    rules: configList(root, 'landReviewRules').at(-1),
    reviewer:
      options.reviewer ||
      configList(root, 'landReviewer').at(-1) ||
      (inCloudSession() ? 'claude' : 'codex')
  };
}

/** Children get a process group, so a stopped `gx land` leaves no check running. */
const running = new Set();
let stopping = false;
/** Ends the looks at the pull request while the checks run. */
let watching;
function killAll(signal = 'SIGTERM') {
  for (const child of running) {
    try {
      if (process.platform === 'win32') child.kill(signal);
      else process.kill(-child.pid, signal);
    } catch {
      // It ended by itself.
    }
  }
}

/** Runs a command into a log and gives its own exit code; a signal or a failed start is no result. */
function execute(command, args, { cwd, log, env }) {
  if (stopping) return Promise.resolve(NO_RESULT);
  return new Promise((resolve) => {
    const file = fs.openSync(log, 'a');
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', file, file],
      detached: process.platform !== 'win32'
    });
    running.add(child);
    const done = (code) => {
      if (!running.delete(child)) return;
      fs.closeSync(file);
      resolve(code ?? NO_RESULT);
    };
    child.on('error', (error) => {
      fs.appendFileSync(log, `${error.message}\n`);
      done(127);
    });
    child.on('close', done);
  });
}

function tail(log, count = 15) {
  return fs.readFileSync(log, 'utf8').trimEnd().split('\n').slice(-count).join('\n');
}

function checkInvocation(root, base, head, command) {
  if (!remoteOnly()) return { command: 'bash', args: ['-c', command] };
  // Only the base may supply the launcher. Pass one literal argument, never a shell suffix.
  const remote = /^(?:\.\/)?scripts\/remote-check\.sh((?: --(?:ready|db))*) (?:'([^']+)'|"([^"\\$`]+)")$/.exec(command);
  if (remote) {
    const script = 'scripts/remote-check.sh';
    const target = path.join(root, script);
    const trusted = git(root, ['ls-tree', base, '--', script]).out;
    if (!trusted.startsWith('100755 blob ') || git(root, ['ls-tree', head, '--', script]).out !== trusted ||
        !fs.existsSync(target) ||
        fs.realpathSync(target) !== target || !(fs.statSync(target).mode & 0o100) ||
        !fs.readFileSync(target, 'utf8').trim() ||
        !trusted.startsWith(`100755 blob ${git(root, ['hash-object', '--no-filters', script]).out}\t`))
      throw new Stop(78, `not merged. ${script} must be an unchanged executable from the base`);
    // Shell helpers can load each other dynamically. If any change, never
    // execute the checkout locally. Only an explicit clone setting permits
    // sending the original check (including --db) to the external runner.
    if (git(root, ['ls-tree', base, '--', 'scripts']).out !== git(root, ['ls-tree', head, '--', 'scripts']).out) {
      const runner = git(root, ['config', '--local', '--default', '', '--get', 'guardex.landScriptsRunner']).out;
      if (runner === 'fcc-worker')
        return { command: runner, args: ['test', '-d', root, '-s', head, command] };
      throw new Stop(78, 'remote launcher helpers under scripts/ changed; use a configured external runner');
    }
    // A private checkout preserves both cwd and script-relative paths without
    // executing a pathname another worker may replace in the source checkout.
    return { command: script, snapshot: true,
      args: [...remote[1].split(' ').filter(Boolean), remote[2] ?? remote[3]] };
  }
  const cloud = /^fcc-worker test -d \. (?:'([^']+)'|"([^"\\$`]+)")$/.exec(command);
  if (cloud) return { command: 'fcc-worker', args: ['test', '-d', root, cloud[1] ?? cloud[2]] };
  return heavyInvocation('bash', ['-c', command]);
}

function verifyHelpers(cwd, base) {
  const entries = git(cwd, ['ls-tree', '-rz', base, '--', 'scripts']).out.split('\0').filter(Boolean);
  const files = entries.map((entry) => {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/s.exec(entry);
    if (!match) throw new Stop(78, 'remote launcher helpers must be regular files');
    return { oid: match[1], file: match[2] };
  });
  for (let i = 0; i < files.length; i += 100) {
    const group = files.slice(i, i + 100);
    const hashes = lines(git(cwd, ['hash-object', '--no-filters', '--', ...group.map(({ file }) => file)]).out);
    if (group.some(({ oid }, index) => oid !== hashes[index]))
      throw new Stop(78, 'remote launcher helpers were transformed during checkout');
  }
}

async function runCheck(root, base, head, command, log) {
  for (let attempt = 1; ; attempt += 1) {
    const call = checkInvocation(root, base, head, command);
    const env = call.queued ? { GUARDEX_HEAVY_LOCAL: '0', GUARDEX_HEAVY_LAND_CHECK: '1' } : {};
    const tmp = call.snapshot && fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gx-remote-')));
    const cwd = tmp ? path.join(tmp, 'checkout') : root;
    let code;
    try {
      if (tmp) {
        git(root, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '--detach', cwd, head]);
        checkInvocation(cwd, base, head, command);
        verifyHelpers(cwd, base);
      }
      code = await execute(call.command, call.args, { cwd, log, env });
    } finally {
      if (tmp) {
        try {
          if (fs.existsSync(cwd)) git(root, ['worktree', 'remove', '--force', cwd]);
          fs.rmSync(tmp, { recursive: true, force: true });
        } catch {
          console.error(`Could not clean temporary remote checkout: ${tmp}`);
        }
      }
    }
    // Whatever a stopped check ends with, it is no result.
    if (stopping) code = NO_RESULT;
    if (stopping || !NOT_RUN.has(code) || attempt === CHECK_TRIES)
      return { command, code, log, remote: call.command !== 'bash' };
    say(`no result yet (exit ${code}), again: ${command}`);
    await wait(30_000);
  }
}

/**
 * The diff the reviewer reads. A .gitattributes of the branch can call a text file binary, and git then
 * shows nothing of it; such a file is added as text. Pictures, fonts and archives are named instead, and
 * whatever else is unreadable (UTF-16, padding with NULs) is never merged without a review.
 */
function reviewText(root, baseRef, head, skip) {
  const range = `${baseRef}...${head}`;
  const show = [
    ...['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'],
    '--ignore-submodules=none'
  ];
  const paths = ['--', '.', ...skip.map((spec) => `:(top,exclude)${spec}`)];
  const parts = [git(root, [...show, range, ...paths]).out];
  for (const entry of git(root, [...show, '--numstat', '-z', range, ...paths]).out.split('\0')) {
    const [added, , file] = entry.split('\t');
    if (added !== '-' || !file) continue;
    const text = git(root, [...show, '--text', range, '--', `:(top,literal)${file}`]).out;
    const odd = text.match(/[\0\ufffd]/g)?.length ?? 0;
    if (odd * 100 < text.length) parts.push(text.replaceAll('\0', '\\0'));
    else if (BINARY_FILE.test(file)) say(`binary, not reviewed: ${file}`);
    else
      throw new Stop(
        NEEDS_WORK,
        `the review cannot read ${file}. Save it as UTF-8, or name it in guardex.landReviewSkip.`
      );
  }
  return `${parts.filter(Boolean).join('\n')}\n`;
}

const MAX_RULES_CHARS = 12_000;

/**
 * What the diff alone does not tell: every file of the change, also those left out of the review, and the
 * project's rules. The rules come from the base, so that a branch cannot change what it is measured by.
 */
function reviewContext(root, baseRef, head, { skip, rules }) {
  const list = (paths = []) =>
    git(root, ['diff', '-z', '--name-status', '--no-renames', `${baseRef}...${head}`, '--', ...paths])
      .out.split('\0')
      .filter(Boolean);
  const shown = new Set(list(['.', ...skip.map((spec) => `:(top,exclude)${spec}`)]).filter((_, i) => i % 2));
  const all = list();
  const files = [];
  for (let i = 0; i < all.length; i += 2)
    files.push({ status: all[i], path: all[i + 1], ...(!shown.has(all[i + 1]) && { skipped: true }) });
  if (!rules) return { files };
  const text = git(root, ['show', `${baseRef}:${rules}`], { allowFailure: true });
  const next = git(root, ['show', `${head}:${rules}`], { allowFailure: true });
  if (next.ok && next.out.length > MAX_RULES_CHARS && next.out !== text.out)
    throw new Stop(NEEDS_WORK, `guardex.landReviewRules: ${rules} is longer than ${MAX_RULES_CHARS} characters`);
  if (!text.ok) {
    say(`guardex.landReviewRules: ${rules} is not on the base, so the review goes on without it`);
    return { files };
  }
  if (text.out.length > MAX_RULES_CHARS)
    say(`guardex.landReviewRules: only the first ${MAX_RULES_CHARS} characters of ${rules} are used`);
  return { files, rules: text.out.slice(0, MAX_RULES_CHARS) };
}

const reviewSettings = () =>
  Object.entries(process.env)
    .filter(([name]) => name.startsWith('GUARDEX_REVIEW_'))
    .sort();

/** The review of this diff by this reviewer. A clean one is kept, so a new round does not pay again. */
async function runReview({ root, state, head, baseRef, config, draft, worker, smart }) {
  const bugHunter = Boolean(worker) || draft || bugHunterEnabled();
  // Smart mode issues a complete PR review, never a filtered review receipt.
  const diff = smart ? '' : reviewText(root, baseRef, head, config.skip);
  const log = path.join(state, 'review.log');
  fs.rmSync(log, { force: true });
  if (!smart && !diff.trim()) return bugHunter
    ? { clean: false, findings: [], hunter: 'no reviewable diff; check guardex.landReviewSkip', log }
    : { clean: true, findings: [], log };
  const context = smart ? undefined : reviewContext(root, baseRef, head, config);
  const key = crypto
    .createHash('sha256')
    .update(JSON.stringify([config.reviewer, reviewSettings(), bugHunter, bugHunter && head, diff, context]))
    .digest('hex');
  const kept = path.join(state, `review-${key.slice(0, 24)}.json`);
  if (!smart && fs.existsSync(kept)) {
    say('the review of the same diff was clean already');
    return { ...JSON.parse(fs.readFileSync(kept, 'utf8')), log };
  }
  const job = path.join(state, 'review-job.json');
  fs.writeFileSync(job, JSON.stringify({ repoRoot: root, diff, context, provider: config.reviewer, smart, bugHunter: smart && bugHunter }));
  // Both provider calls block. Give each its own tracked process and output, but the same input.
  const pass = async (name) => {
    const out = path.join(state, `${name}-result.json`);
    fs.rmSync(out, { force: true });
    const args = [path.join(__dirname, 'review.js'), job, name, out];
    const code = await execute(process.execPath, args, { cwd: root, log });
    if (code !== 0 || !fs.existsSync(out)) return null;
    return JSON.parse(fs.readFileSync(out, 'utf8'));
  };
  if (smart) {
    const result = await pass('smart');
    if (!result || typeof result.clean !== 'boolean' || !Array.isArray(result.findings))
      return { failed: true, clean: false, findings: [], log };
    return { ...result, primaryBlocked: !result.clean, log };
  }
  const [primary, hunter] = await Promise.all([pass('review'), bugHunter && pass('hunter')]);
  const result = {
    clean: primary?.clean === true && (!bugHunter || hunter?.hunter === 'clean'),
    failed: !primary || (bugHunter && !hunter),
    findings: [...(primary?.findings ?? []), ...(hunter?.findings ?? [])],
    ...(bugHunter && { hunter: hunter?.hunter ?? 'unavailable' }),
    primaryBlocked: primary?.clean === false
  };
  if (result.clean) {
    const tmp = path.join(state, 'review-clean.tmp');
    fs.writeFileSync(tmp, JSON.stringify(result));
    fs.renameSync(tmp, kept);
  }
  return { ...result, log };
}

function changedFiles(root, from, to, paths = []) {
  return git(root, ['diff', '-z', '--name-only', '--no-renames', from, to, '--', ...paths]).out.split('\0').filter(Boolean);
}

function fetchBase(root, base) {
  const args = ['fetch', '-q', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`];
  const first = git(root, args, { allowFailure: true });
  if (first.ok) return;
  if (/incorrect old value provided|is at [a-f0-9]+ but expected/.test(first.err)) {
    git(root, args);
    return;
  }
  throw new Error(`git fetch failed: ${first.err}`);
}

/**
 * The worktree belongs to the session, and it may have gone on in it: during the wait for the turn or
 * the checks. Then nothing here is ours to commit, merge, push or call checked.
 */
function assertBranch(root, branch) {
  const now = git(root, ['symbolic-ref', '-q', '--short', 'HEAD'], { allowFailure: true }).out;
  if (now !== branch)
    throw new Stop(NEEDS_WORK, `the worktree is on ${now || 'no branch'} now, not on ${branch}`);
}

function assertUntouched(root, branch, head) {
  assertBranch(root, branch);
  if (git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFailure: true }).ok)
    throw new Stop(NEEDS_WORK, 'a merge is open in the worktree; finish it first');
  const dirty = git(root, ['status', '--porcelain', '--untracked-files=all']).out;
  if (dirty) throw new Stop(NEEDS_WORK, `commit, remove or ignore these first:\n${dirty}`);
  if (head && git(root, ['rev-parse', 'HEAD']).out !== head)
    throw new Stop(NEEDS_WORK, `${branch} got new commits meanwhile; run gx land again`);
}

/**
 * An open pull request must not merge by itself, or against a hold, what is pushed now. A draft that was
 * there at the start is landed: who runs gx land says that it is ready. One that becomes a draft
 * meanwhile was held back by somebody.
 */
function openPullRequest(context) {
  const { hub, branch, base } = context;
  // A fork can have a branch of the same name.
  const candidates = hub.list(branch, 'open').filter((one) => !one.isCrossRepository &&
    (!context.worker || one.number === context.worker.number));
  const pr = context.submitOnly
    ? candidates.find((one) => one.baseRefName === base) ?? candidates[0]
    : candidates[0];
  const worker = context.worker;
  if (worker && pr && (pr.reviewDecision === 'CHANGES_REQUESTED' || /guardex:merge-hold/.test(pr.body || ''))) {
    worker.attempts--;
    worker.held = true;
    context.checkpoint();
    throw new Stop(NO_RESULT, 'cloud PR is paused until the hold or change request is resolved');
  }
  if (worker && pr && (worker.pushing || worker.promoting)) {
    if (pr.headRefOid !== (worker.pushing || worker.head) || (worker.promoting && pr.isDraft))
      throw new Stop(NO_RESULT, 'waiting for GitHub to confirm the published head and readiness');
    worker.head = pr.headRefOid;
    delete worker.pushing;
    if (worker.promoting) worker.promoted = true;
    delete worker.promoting;
    context.checkpoint();
  }
  if (context.worker && (!pr || pr.number !== context.worker.number || pr.headRefOid !== context.worker.head ||
      pr.autoMergeRequest ||
      pr.isDraft === Boolean(context.worker.promoted)))
    throw new Stop(NEEDS_WORK, 'cloud PR changed; refusing to publish or merge');
  const boundPr = context.smart?.pr ?? context.rejectionPr;
  if (boundPr && pr?.number !== boundPr)
    throw new Stop(NEEDS_WORK, 'The smart review PR closed or changed');
  if (!pr) return undefined;
  if (context.options?.smart && pr.autoMergeRequest)
    throw new Stop(NEEDS_WORK, 'Disable auto-merge before smart landing');
  if (context.options?.smart && pr.reviewDecision === 'CHANGES_REQUESTED')
    throw new Stop(NEEDS_WORK, 'Requested changes must be resolved before smart landing');
  if (context.submitOnly && (!pr.isDraft || pr.autoMergeRequest || pr.reviewDecision === 'CHANGES_REQUESTED'))
    throw new Stop(NEEDS_WORK, 'cloud handoff needs a draft without auto-merge or requested changes');
  if (pr.baseRefName !== base)
    throw new Stop(NEEDS_WORK, `${pr.url} goes to ${pr.baseRefName}, not to ${base}`);
  if (/guardex:merge-hold/.test(pr.body || ''))
    throw new Stop(NEEDS_WORK, `${pr.url} is on hold`);
  context.draft ??= pr.isDraft;
  if (pr.isDraft && !context.draft)
    throw new Stop(NEEDS_WORK, `${pr.url} was made a draft meanwhile`);
  if (pr.isDraft && !hub.ready && !context.submitOnly)
    throw new Stop(NEEDS_WORK, `${pr.url} is a draft; mark it as ready on GitHub first`);
  if (pr.autoMergeRequest) hub.disableAutoMerge(pr.number);
  return pr;
}

/** Takes in the base (and the preparation of the repository). Gives the commit to land, pushed. */
async function bringUpToDate(context) {
  const { root, branch, baseRef, base, config, serial, state } = context;
  const checkoutBranch = context.worker ? '' : branch;
  assertUntouched(root, checkoutBranch);
  const existing = openPullRequest(context);
  context.existing = existing;
  if (existing) context.bindRejections?.(existing.number);
  fetchBase(root, base);
  assertUntouched(root, checkoutBranch);
  if (serial && config.prepare) {
    const log = path.join(state, 'prepare.log');
    fs.rmSync(log, { force: true });
    const code = await execute('bash', ['-c', config.prepare], { cwd: root, log });
    if (code !== 0) {
      git(root, ['merge', '--abort'], { allowFailure: true });
      throw new Stop(NEEDS_WORK, `"${config.prepare}" ended with ${code}:\n${tail(log)}`);
    }
    const merging = git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
      allowFailure: true
    });
    assertBranch(root, checkoutBranch);
    // The preparation may write into the shared paths. What else is new here is the session's own.
    const others = ['--', '.', ...config.serial.map((spec) => `:(top,exclude)${spec}`)];
    // Staged counts too: against what this commit has to be, HEAD or its merge with the other side.
    const expected = merging.ok
      ? lines(
          git(root, ['merge-tree', '--write-tree', 'HEAD', merging.out], { allowFailure: true }).out
        )[0]
      : 'HEAD';
    if (!expected) throw new Stop(NEEDS_WORK, 'guardex.landPrepare with a merge needs git 2.38');
    const foreign = [
      ...lines(git(root, ['diff', '--cached', '--name-only', expected, ...others]).out),
      ...lines(git(root, ['diff', '--name-only', ...others]).out),
      ...lines(git(root, ['ls-files', '--others', '--exclude-standard', ...others]).out)
    ];
    if (foreign.length)
      throw new Stop(
        NEEDS_WORK,
        `changed while "${config.prepare}" ran: ${foreign.join(', ')}\nLook at git status, commit, and run gx land again.`
      );
    if (merging.ok || git(root, ['status', '--porcelain']).out) {
      git(root, ['add', '-A']);
      git(root, ['commit', '-q', ...(merging.ok ? ['--no-edit'] : ['-m', `Prepare for ${base}`])]);
      say(`prepared:\n${tail(log)}`);
    }
  }
  if (!git(root, ['merge-base', '--is-ancestor', baseRef, 'HEAD'], { allowFailure: true }).ok) {
    const merge = git(root, ['merge', '-q', '--no-edit', baseRef], { allowFailure: true });
    if (!merge.ok) {
      const files = lines(git(root, ['diff', '--name-only', '--diff-filter=U']).out);
      git(root, ['merge', '--abort'], { allowFailure: true });
      throw new Stop(
        NEEDS_WORK,
        `${base} does not merge into ${branch}: ${files.join(', ') || merge.err}\nMerge it yourself, commit, and run gx land again.`
      );
    }
  }
  if (context.worker) {
    openPullRequest(context);
    context.worker.pushing = git(root, ['rev-parse', 'HEAD']).out;
    context.checkpoint();
  }
  if (context.rejectedTrees) {
    const tree = git(root, ['rev-parse', 'HEAD^{tree}']).out;
    // An already pushed head may still be reviewed to obtain a repair.
    if (context.rejectedTrees.has(tree) ||
        ((context.unresolved.has(tree) || context.sharedRejections?.has(tree) ||
          (!existing && context.previousRejections?.has(tree))) &&
          existing?.headRefOid !== git(root, ['rev-parse', 'HEAD']).out))
      throw new Stop(NEEDS_WORK, 'Smart landing would repeat a rejected tree');
  }
  // Keep the old head plus push intent on disk until GitHub confirms it.
  return pushBranch(root, branch);
}

/** Gives the commit that was pushed. */
function pushBranch(root, branch) {
  const head = git(root, ['rev-parse', 'HEAD']).out;
  const push = git(root, ['push', '-q', '-u', 'origin', `HEAD:refs/heads/${branch}`], {
    allowFailure: true
  });
  if (!push.ok) throw new Stop(NEEDS_WORK, `the push of ${branch} was refused:\n${push.err}`);
  return head;
}

/** Title and text of a pull request without --title, like `gh pr create --fill`. */
function textOfCommits(root, baseRef, branch) {
  const range = ['log', '--reverse', '--no-merges', `${baseRef}..HEAD`];
  const subjects = lines(git(root, [...range, '--format=%s']).out);
  if (subjects.length === 1)
    return { title: subjects[0], body: git(root, [...range, '--format=%b']).out };
  return {
    title: branch.replace(/[-_/]+/g, ' '),
    body: subjects.map((subject) => `- ${subject}`).join('\n')
  };
}

/** A signal is heard only between two calls that block; after it nothing is opened or merged. */
async function assertGoing() {
  await sleep(0);
  if (stopping) throw new Stop(NO_RESULT, 'stopped');
}

/** Writes the result of the checks of `head` to GitHub, if guardex.landStatus names a status. */
function prove(context, head, state, description) {
  const { root, hub, slug, options } = context;
  const name = configList(root, 'landStatus').at(-1) || options.status;
  if (!name || (state === 'success' && context.proven === head)) return;
  const proof = { slug, sha: head, context: name };
  let before;
  try {
    if (state === 'success') before = readProof(hub.api, proof)?.state;
  } catch {
    // Then it is written once more.
  }
  try {
    if (before !== 'success') writeProof(hub.api, { ...proof, state, description });
    context.proven = state === 'success' ? head : undefined;
    context.unproven = undefined;
  } catch (error) {
    const why = `the status "${name}" could not be written: ${error.message}`;
    if (!context.warned) say(why);
    context.warned = true;
    context.unproven = why;
  }
}

/** A check that ended red goes on GitHub by its name. Its output may hold what does not belong there. */
async function proveRed(context, head, checks) {
  await sleep(0);
  const red = checks.find(({ code }) => code !== 0 && code <= 128 && !UNPROVEN.has(code));
  if (!red || stopping) return;
  try {
    assertUntouched(context.root, context.worker ? '' : context.branch, head);
  } catch {
    return; // Somebody went on in the worktree: what ran was not exactly this commit.
  }
  const command = red.command.replaceAll(context.root, '.').replaceAll(os.homedir(), '~');
  prove(context, head, 'failure', `failed: ${command}`);
}

/** The commit of a merged pull request, once it really is on the base. */
function assertOnBase({ root, base, baseRef }, { url, commit }) {
  fetchBase(root, base);
  if (!commit || !git(root, ['merge-base', '--is-ancestor', commit, baseRef], { allowFailure: true }).ok)
    throw new Stop(RED, `GitHub says ${url} is merged, but it is not on ${base}`);
  return commit;
}

/**
 * Runs `work` and looks once a minute whether the open pull request still waits for it. Gives {gone}
 * when it was merged or closed, or its head moved: then the children were ended. No answer is no reason.
 */
async function whileWanted({ hub, smart, existing }, head, endChildren, work) {
  const number = smart?.pr ?? existing?.number;
  if (!number) return { result: await work() };
  const { signal } = (watching = new AbortController());
  let gone;
  const watch = async () => {
    // For a moment after the push GitHub can still show the head from before.
    let before = smart ? head : existing.headRefOid;
    while (!signal.aborted) {
      let now;
      try {
        await wait(60_000, signal);
        now = await hub.look(number, signal);
      } catch {
        continue;
      }
      if (signal.aborted) return;
      if (now.headRefOid === head) before = head;
      if (!now.closed && [head, before].includes(now.headRefOid)) continue;
      gone = now;
      await endChildren();
    }
  };
  const looking = watch();
  const [done] = await Promise.allSettled([work()]);
  watching.abort();
  await looking;
  if (gone) return { gone };
  if (done.status === 'rejected') throw done.reason;
  return { result: done.value };
}

/** What the base changed since the checks in the files of this branch, or in the ones that take turns. */
function movedUnder({ root, base, baseRef, config, serial }, checkedBase, head) {
  fetchBase(root, base);
  const own = new Set(changedFiles(root, checkedBase, head));
  return [
    ...changedFiles(root, checkedBase, baseRef).filter((file) => own.has(file)),
    ...(serial ? changedFiles(root, checkedBase, baseRef, config.serial) : [])
  ][0];
}

/** Merges exactly `head`. Gives {moved} when the base changed under it: then nothing is merged. */
async function mergePullRequest(context, checkedBase, head) {
  const { root, hub, branch, base, baseRef, options } = context;
  let moved = movedUnder(context, checkedBase, head);
  if (moved) return { moved };
  let pr = openPullRequest(context);
  await assertGoing();
  if (!pr) {
    const { title, bodyFile } = options;
    hub.create({ base, branch, title, bodyFile, fill: () => textOfCommits(root, baseRef, branch) });
    pr = openPullRequest(context);
    if (!pr) throw new Error('the new pull request was not found');
  }
  let merge = { ok: false };
  const tree = context.sharedRejections && git(root, ['rev-parse', head + '^{tree}']).out;
  const assertReviewedBase = () => {
    fetchBase(root, base);
    if (git(root, ['rev-parse', baseRef]).out !== checkedBase)
      throw new Stop(NEEDS_WORK, 'The reviewed PR base changed before merge');
  };
  const assertAccepted = () => {
    if (context.sharedRejections?.has(tree))
      throw new Stop(NEEDS_WORK, 'A previous review rejected this content; a matching change is required');
  };
  // GitHub needs a moment before it can merge a new pull request, and another to say that it did.
  for (let refused = 0, asked = 0, pending = 0; ; ) {
    if (!merge.ok) {
      moved = movedUnder(context, checkedBase, head);
      if (moved) return { moved };
      await assertGoing();
      // Also after an hour of waiting: somebody may have put it on hold or sent it elsewhere.
      const now = openPullRequest(context);
      if (options.smart && now?.headRefOid !== head)
        throw new Stop(NEEDS_WORK, 'The reviewed PR head changed before merge');
      if (now?.isDraft) {
        if (options.smart) assertReviewedBase();
        if (context.worker) {
          context.worker.promoting = true;
          context.checkpoint();
        }
        assertAccepted();
        try {
          hub.ready(pr.number);
        } catch (error) {
          // A lost response cannot be distinguished from an author withdrawing
          // a ready PR. Never promote twice without a fresh handoff.
          if (context.worker) throw new Stop(NO_RESULT, 'readiness uncertain; wait for confirmation');
          throw error;
        }
        context.draft = false;
      }
      assertAccepted();
      prove(context, head, 'success', 'gx land: every check passed');
      // The last look at the pull request stays right before the merge.
      if (context.worker) openPullRequest(context);
      if (options.smart) {
        const latest = openPullRequest(context);
        if (latest?.headRefOid !== head || latest.isDraft)
          throw new Stop(NEEDS_WORK, 'The reviewed PR changed before merge');
        assertReviewedBase();
      }
      assertAccepted();
      merge = hub.merge(pr.number, head);
    }
    const now = hub.view(pr.number);
    if (now.state === 'MERGED') {
      if (now.headRefOid !== head)
        throw new Stop(RED, `${pr.url} was merged by somebody else with other commits`);
      return { url: pr.url, commit: assertOnBase(context, { url: pr.url, commit: now.commit }) };
    }
    if (now.state === 'CLOSED') throw new Stop(RED, `${pr.url} was closed, not merged`);
    // The base can require checks on GitHub.
    if (!merge.ok && hub.checksRun(pr.number)) {
      if (!pending) say(`waiting for the checks of ${pr.url}`);
      pending += 1;
      if (pending === 240)
        throw new Stop(NO_RESULT, `the checks of ${pr.url} still run; run gx land again`);
      // Other checked branches can land while this PR waits on GitHub.
      await context.waitForChecks(head);
      continue;
    }
    if (merge.ok) asked += 1;
    else refused += 1;
    if (asked === 24)
      throw new Stop(NO_RESULT, `${pr.url} is accepted but not merged yet; look at it on GitHub`);
    if (refused === 4)
      throw new Stop(
        RED,
        `${pr.url} is open, not merged: ${[merge.err, context.unproven].filter(Boolean).join('\n')}`
      );
    await wait(5_000);
  }
}

function report(checks, review) {
  const problems = [];
  for (const { command, code, log } of checks) {
    say(`${code === 0 ? 'green' : `exit ${code}`}: ${command}`);
    if (code !== 0) problems.push(`${command} (exit ${code}, ${log}):\n${tail(log)}`);
  }
  if (review.skipped) say('review not started: focused checks did not pass');
  else if (review.failed) problems.push(`the review did not run (${review.log}):\n${tail(review.log)}`);
  else say(`review: ${review.clean ? 'clean' : 'blocked'}, ${review.findings.length} finding(s)`);
  for (const { severity, path: file, line, message } of review.findings)
    console.log(`  ${severity} ${file}:${line} ${message}`);
  if (review.hunter) say(`BugHunter: ${review.hunter}`);
  if (review.primaryBlocked) problems.push('the review found a critical or high problem');
  if (review.hunter && review.hunter !== 'clean') problems.push(`BugHunter: ${review.hunter}`);
  if (!problems.length) return;
  if (checks.some(({ code, remote }) => remote && code === 78))
    throw new Stop(78, `not merged.\n${problems.join('\n')}`);
  const hunterBlocked = review.hunter && !['clean', 'unavailable'].includes(review.hunter);
  const red = checks.some(({ code }) => code !== 0 && !NOT_RUN.has(code));
  const code = red || review.primaryBlocked || hunterBlocked ? RED : NO_RESULT;
  throw new Stop(code, `not merged.\n${problems.join('\n')}`);
}

function focusedChecks({ root, config }, base, head) {
  const selected = new Set();
  for (const { pathspec, command } of config.focus) {
    if (changedFiles(root, base, head, [pathspec]).length)
      selected.add(command);
  }
  return [...selected];
}

// A rejected launcher must not let us release the worktree while its peers run.
async function settleAll(tasks) {
  const results = await Promise.allSettled(tasks);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  return results.map((result) => result.value);
}

async function checkGroup({ root, state }, base, head, commands, prefix) {
  const jobs = commands.map((command, index) => {
    const log = path.join(state, `${prefix}-${index + 1}.log`);
    fs.rmSync(log, { force: true });
    return { command, log };
  });
  return settleAll(jobs.map(({ command, log }) => runCheck(root, base, head, command, log)));
}

// Use the review provider's read-only, no-tools mode. GX alone writes the
// proposed replacements, on a detached head, and validates the resulting tree.
function writeRepairMarker(marker, value) {
  if (value === undefined) return fs.rmSync(marker, { force: true });
  const tmp = marker + '.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, marker);
}

function repair(context, base, head, checks, review, requiredFocus, repairs, previous, parentTree) {
  const { root, branch, config, state, worker, checkpoint, rejectedTrees } = context;
  // Failed checks can be transient. Only a review verdict rejects content for good.
  const reviewRejected = review.primaryBlocked || (review.hunter && review.hunter !== 'clean');
  const { runProviderReview } = require('../review/pull-request');
  const { DEFAULT_FIX_TIMEOUT_MS } = require('../review/fix');
  const paths = ['.', ...config.skip.map((spec) => `:(top,exclude)${spec}`)];
  const candidates = new Set(git(root, ['diff', '-z', '--name-only', '--find-renames', '--diff-filter=AM',
    base, head]).out.split('\0'));
  const allowed = new Set(changedFiles(root, base, head, paths).filter((file) => candidates.has(file) &&
    /(?:^|\/)src\/.+\.(?:[cm]?[jt]sx?|css|vue|svelte)$/.test(file) &&
    !/(?:^|\/)\.|(?:^|[\/._-])(?:cy|e2e|cypress|setup|conftest|makefile|tools?|tests?|specs?|scripts?|gates?|preflight|config|fixtures?|migrations?|workflows?|ci)(?:[\/._-]|$)/i.test(file) &&
    !/(?:Tests?|Spec|Config|Gate)\.[^.]+$/.test(file)
  ));
  if (!allowed.size) return false;
  const failures = checks.filter(({ code }) => code).map(({ code, log }) => {
    // Don't forward arbitrary log lines (they may contain credentials).
    const matches = tail(log, 100).matchAll(/([\w./-]+\.\w+)[:(](\d+)\b/g);
    const locations = [...matches].filter(([, file]) => allowed.has(file))
      .slice(0, 20).map(([, file, line]) => ({ file, line: Number(line) }));
    return { code, locations };
  });
  const diff = reviewText(root, base, head, config.skip);
  if (!diff.trim() || diff.length > 180_000) return false;
  const prompt = [
    'GX REPAIR REQUEST: supply single-line replacement suggestions only for the reported failures.',
    JSON.stringify({ eligible: [...allowed], failures, findings: review.findings }), diff
  ].join('\n');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gx-land-fix-')));
  const dir = path.join(tmp, 'checkout');
  try {
    say('requesting suggested repairs');
    let edits;
    try {
      edits = runProviderReview(config.reviewer, prompt, root, DEFAULT_FIX_TIMEOUT_MS, undefined,
        { agentQuiet: true }).filter((finding) => finding.suggestion);
    } catch {
      return false;
    }
    if (!edits.length || edits.length > 20) return false;
    const seen = new Set();
    const expected = new Map();
    git(root, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '--detach', dir, head]);
    for (const edit of edits) {
      const { path: file, line, startLine, suggestion } = edit;
      const key = file + ':' + line;
      if (!allowed.has(file) || startLine || /[\r\n\0\u2028\u2029]/.test(suggestion) || seen.has(key)) return false;
      seen.add(key);
      const patch = git(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
        '--unified=0', '--inter-hunk-context=0', base, head, '--', `:(top,literal)${file}`]).out;
      const hunks = patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm);
      if (![...hunks].some(([, first, count = 1]) =>
        line >= Number(first) && line < Number(first) + Number(count))) return false;
      const source = path.join(dir, file);
      if (!fs.existsSync(source) || fs.realpathSync(source) !== source || !fs.statSync(source).isFile())
        return false;
      if (Number(git(root, ['cat-file', '-s', head + ':' + file]).out) > 1024 * 1024) return false;
      const text = expected.get(file) ?? execFileSync('git', ['cat-file', 'blob', head + ':' + file],
        { cwd: root, encoding: 'utf8' });
      if (/[\0\uFFFD]|(?<![\w$.])(?:describe|test|it)\s*[.(]/.test(text)) return false;
      const contents = text.split('\n');
      if (line > contents.length) return false;
      contents[line - 1] = suggestion + (contents[line - 1].endsWith('\r') ? '\r' : '');
      expected.set(file, contents.join('\n'));
    }
    for (const [file, text] of expected) fs.writeFileSync(path.join(dir, file), text);
    git(dir, ['add', '-u']);
    const tree = git(dir, ['write-tree']).out;
    if (rejectedTrees?.has(tree) || context.unresolved?.has(tree) ||
        context.sharedRejections?.has(tree))
      throw new Stop(NEEDS_WORK, 'Repair would repeat a rejected tree');
    const changes = git(dir, ['diff', '-z', '--raw', '--no-renames', head, tree]).out.split('\0');
    if (changes.length !== 2 * expected.size + 1) return false;
    for (let i = 0; i < changes.length - 1; i += 2) {
      const file = changes[i + 1];
      if (!/^:100644 100644 \w+ \w+ M$/.test(changes[i]) || !expected.has(file) ||
          Number(git(dir, ['cat-file', '-s', tree + ':' + file]).out) > 1024 * 1024 ||
          execFileSync('git', ['cat-file', 'blob', tree + ':' + file], { cwd: dir, encoding: 'utf8' }) !== expected.get(file))
        return false;
    }
    git(dir, ['-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Fix issues found by the landing gate']);
    const fixed = git(dir, ['rev-parse', 'HEAD']).out;
    if (git(dir, ['show', '-s', '--format=%T %P', fixed]).out !== `${tree} ${head}`) return false;
    assertUntouched(root, worker ? '' : branch, head);
    if (context.smart && openPullRequest(context)?.headRefOid !== head)
      throw new Stop(NEEDS_WORK, 'The PR head changed during repair');
    const marker = path.join(state, 'fix.log');
    // Keep the prior marker until HEAD proves the new repair was applied.
    const record = { fixed, repairs, retained: [...requiredFocus].map(focusKey), previous };
    if (!reviewRejected) record.checksOnly = true;
    if (context.smart) {
      record.smart = true;
      record.pr = context.smart.pr;
    }
    writeRepairMarker(marker, { ...record, pendingAt: head });
    const priorCount = worker?.repairs ?? 0;
    // Charge a validated repair commit before applying it to the disposable
    // checkout. A crash must not give the next worker a fresh allowance.
    if (worker) {
      worker.repairPending = { head, priorCount, gitDir: git(root, ['rev-parse', '--absolute-git-dir']).out };
      worker.repairs = repairs;
      checkpoint();
    }
    try {
      git(root, ['merge', '--ff-only', fixed]);
      if (reviewRejected) context.sharedRejections?.add(parentTree);
      writeRepairMarker(marker, record);
      if (worker) {
        delete worker.repairPending;
        checkpoint();
      }
    } catch (error) {
      if (git(root, ['rev-parse', 'HEAD']).out === head) {
        writeRepairMarker(marker, previous);
        if (worker) {
          worker.repairs = priorCount;
          delete worker.repairPending;
          checkpoint();
        }
      }
      throw error;
    }
    return record;
  } finally {
    try {
      if (fs.existsSync(dir)) git(root, ['worktree', 'remove', '--force', dir]);
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      console.error(`Could not clean temporary repair files: ${tmp}`);
    }
  }
}

async function waitForTurn(dir, ticket, settle = 1_000) {
  let before = '';
  let first = false;
  for (;;) {
    const ahead = readTickets(dir).filter(({ name }) => name < ticket.name);
    if (!ahead.length) {
      // A second look: an earlier ticket may be written a moment later than this one.
      if (first) return;
      first = true;
      await wait(settle);
      continue;
    }
    first = false;
    const names = ahead.map(({ branch }) => branch).join(', ');
    if (names !== before) say(`waiting for the turn, ahead: ${names}`);
    before = names;
    await wait(5_000);
  }
}

/**
 * Opens the draft and leaves the rest to a process of its own, so the session can go on with its next
 * task (in another worktree: this one has to stay as it is until the merge).
 */
function handOver({ root, branch, base, baseRef, state, hub, options, slug }) {
  const busy = ['runs', 'background'].some((dir) => readTickets(path.join(state, dir)).length);
  if (busy) throw new Stop(NO_RESULT, `another gx land runs for ${branch}`);
  const context = { hub, branch, base, submitOnly: options.cloud };
  const existing = openPullRequest(context);
  // A receiver refusal must never move a PR already owned by a worker.
  if (!options.cloud || !existing) pushBranch(root, branch);
  let pr = openPullRequest(context);
  if (!pr) {
    const { title, bodyFile } = options;
    const fill = () => textOfCommits(root, baseRef, branch);
    hub.create({ base, branch, title, bodyFile, fill, draft: true });
    pr = openPullRequest(context);
    if (!pr) throw new Error('the new pull request was not found');
  }
  if (options.cloud) {
    const head = git(root, ['rev-parse', 'HEAD']).out;
    if (!pr.isDraft || pr.headRefOid !== head)
      throw new Stop(NEEDS_WORK, 'cloud handoff requires a draft at the pushed head; publish changes to existing drafts explicitly');
    cloud.submit(options.destination, { repo: slug, branch, base, head, number: pr.number, autofix: !!options.autofix,
      status: configList(root, 'landStatus').at(-1) });
    say(`${pr.url} queued on the server at ${head.slice(0, 12)}; no local worker started`);
    return;
  }
  const log = path.join(state, 'background.log');
  // Appended to by two processes, the one left behind and its children.
  fs.rmSync(log, { force: true });
  const file = fs.openSync(log, 'a');
  const args = [
    ...options.checks.flatMap((check) => ['--check', check]),
    ...(options.autofix ? ['--autofix'] : []),
    ...(options.smart ? ['--smart'] : []),
    ...(options.reviewer ? ['--reviewer', options.reviewer] : []),
    ...(options.base ? ['--base', options.base] : [])
  ];
  spawn(process.execPath, [process.argv[1], 'land', '--background', ...args], {
    cwd: root,
    env: { ...process.env, GUARDEX_REVIEW_BUG_HUNTER: '1' },
    stdio: ['ignore', file, file],
    detached: true
  }).unref();
  fs.closeSync(file);
  say(`${pr.url} is open; it is checked, reviewed and merged in the background, log: ${log}`);
  say('Leave this worktree as it is and go on in another one. What stops it is written on the PR.');
}

/** Lands the branch again and again until there is a result. Nobody watches: a bad one goes on the PR. */
async function landInBackground({ root, common, branch, base, state, hub, args }) {
  const ticket = takeTicket(path.join(state, 'background'), branch);
  try {
    const log = path.join(state, 'background.log');
    let code;
    let from;
    for (let attempt = 1; ; attempt += 1) {
      from = fs.statSync(log).size;
      code = await execute(process.execPath, [process.argv[1], 'land', ...args], {
        cwd: root, log
      });
      if (code !== NO_RESULT || attempt === BACKGROUND_TRIES) break;
      await wait(300_000);
    }
    if (code === 0) return;
    const [pr] = hub.list(branch, 'open').filter((one) => !one.isCrossRepository);
    if (!pr) return;
    // Only our own lines: the output of a check may hold what does not belong on GitHub.
    const said = lines(fs.readFileSync(log).subarray(from).toString())
      .filter((line) => /^(\[gx land\]| {2}(critical|high|medium|low)) /.test(line))
      .join('\n')
      .replaceAll(common, '.git')
      .replaceAll(root, '.')
      .replaceAll(os.homedir(), '~')
      .replaceAll('```', "'''")
      .slice(-8_000);
    const folder = path.relative(common, state).split(path.sep).join('/');
    hub.comment(
      pr.number,
      `\`gx land\` did not merge this into ${base} (exit ${code}).\n\n\`\`\`\n${said}\n\`\`\`\n\nFix it on this branch and run \`gx land --draft\` again. The logs are in \`.git/${folder}\` of the clone.`
    );
  } finally {
    ticket.release();
  }
}

const focusKey = (command) => crypto.createHash('sha256').update(command).digest('hex');

async function landBranch(options, cwd = process.cwd()) {
  const top = git(cwd, ['rev-parse', '--show-toplevel'], { allowFailure: true });
  if (!top.ok) throw new Stop(USAGE_ERROR, 'gx land needs a git repository.');
  const root = top.out;
  const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).out;
  const land = path.join(common, 'guardex', 'land');
  const turns = path.join(land, 'turns');
  const base = resolveBaseBranch(root, options.base);
  const key = encodeURIComponent(base);
  const merges = path.join(land, 'merges', key.length <= 240 ? key :
    '%' + crypto.createHash('sha256').update(base).digest('hex'));
  if (options.queue) {
    const queued = new Map();
    for (const [lane, dir] of [['serial', turns], ['merge', merges]]) {
      readTickets(dir).forEach(({ branch, at }, index) => {
        const row = queued.get(branch) ?? { branch, at };
        row[lane] = index + 1;
        queued.set(branch, row);
      });
    }
    const tickets = [...queued.values()];
    if (options.json) console.log(JSON.stringify(tickets));
    else if (!tickets.length) say('nobody holds the turn');
    else
      tickets.forEach(({ branch, at, serial, merge }) => {
        const positions = [serial && `serial #${serial}`, merge && `merge into ${base} #${merge}`];
        say(`${positions.filter(Boolean).join(', ')}: ${branch}, ${Math.round((Date.now() - at) / 60_000)} min`);
      });
    return;
  }

  const cloudDir = path.join(land, 'cloud');
  if (options.jobs) return cloud.dashboard(cloudDir, options,
    options.local ? null : cloud.destination(configList(root, 'landCloud').at(-1)));
  if (options.receive || options.watch || options.dispatch) {
    const slug = repoSlug(git(root, ['config', '--get', 'remote.origin.url']).out);
    if (!slug || inCloudSession() || !configList(root, 'landCheck').length)
      throw new Stop(USAGE_ERROR, 'use a dedicated GitHub worker clone with gh and guardex.landCheck');
    const server = { dir: cloudDir, slug, base, root, git, hub: github(root, slug),
      protectedBranches: readProtectedBranches(root), blocked: (message) => new Stop(NEEDS_WORK, message),
      run: (checkout, worker, checkpoint) => landBranch({ checks: [], base, worker, checkpoint,
        autofix: worker.autofix }, checkout) };
    if (options.receive) return cloud.receive(server);
    return cloud.dispatch(server, configList(root, 'landWorkers').at(-1), options.watch);
  }
  if (options.cloud) {
    options.destination = cloud.destination(configList(root, 'landCloud').at(-1));
    options.draft = true;
  }
  const branch = options.worker?.branch ?? currentBranchName(root);
  const checkoutBranch = options.worker ? '' : branch;
  const baseRef = `refs/remotes/origin/${base}`;
  if (branch === base || readProtectedBranches(root).includes(branch))
    throw new Stop(USAGE_ERROR, `${branch} is a protected branch; land a branch of its own.`);
  const config = settings(root, options);
  if (!options.cloud && !config.checks.length)
    throw new Stop(
      USAGE_ERROR,
      'no check is set. Set one for this clone: git config --add guardex.landCheck "<command>"'
    );
  if (!['codex', 'claude'].includes(config.reviewer))
    throw new Stop(USAGE_ERROR, `the reviewer is codex or claude, not ${config.reviewer}`);
  const slug = repoSlug(
    git(root, ['config', '--get', 'remote.origin.url'], { allowFailure: true }).out
  );
  if (!slug) throw new Stop(USAGE_ERROR, 'origin is not a GitHub repository.');
  if (options.bodyFile) options.bodyFile = path.resolve(options.bodyFile);
  if (options.bodyFile && !(options.title && fs.existsSync(options.bodyFile)))
    throw new Stop(USAGE_ERROR, '--body-file needs an existing file and --title');
  const state = path.join(
    land,
    crypto.createHash('sha256').update(branch).digest('hex').slice(0, 16)
  );
  const hub = github(root, slug);
  if (options.background) {
    const args = process.argv.slice(3).filter((arg) => arg !== '--background');
    await landInBackground({ root, common, branch, base, state, hub, args });
    return;
  }
  if (options.draft && !options.cloud && inCloudSession())
    throw new Stop(USAGE_ERROR, '--draft needs a machine that stays on; run gx land without it.');
  assertUntouched(root, checkoutBranch, options.worker?.head);

  fetchBase(root, base);
  const fork = () => git(root, ['merge-base', baseRef, 'HEAD']).out;
  if (!changedFiles(root, fork(), 'HEAD').length)
    throw new Stop(USAGE_ERROR, `${branch} changes nothing against ${base}`);
  const serial =
    config.serial.length > 0 && changedFiles(root, fork(), 'HEAD', config.serial).length > 0;
  if (options.dryRun) {
    say(`${branch} to ${slug} ${base}`);
    if (serial)
      say(
        `takes the turn for ${config.serial.join(', ')}${config.prepare ? `, then: ${config.prepare}` : ''}`
      );
    for (const check of focusedChecks({ root, config }, fork(), 'HEAD')) say(`focus: ${check}`);
    for (const check of config.checks) say(`check: ${check}`);
    say(options.smart ? 'review: smart (parallel PR review with automatic repair)' : `review: ${config.reviewer}`);
    return;
  }
  // New commits on a branch that was merged before never reach the base by themselves.
  const landed = hub
    .list(branch, 'merged')
    .find(
      ({ headRefOid, baseRefName, isCrossRepository }) =>
        baseRefName === base &&
        !isCrossRepository &&
        git(root, ['merge-base', '--is-ancestor', headRefOid, 'HEAD'], { allowFailure: true }).ok
    );
  if (landed && landed.headRefOid === git(root, ['rev-parse', 'HEAD']).out) {
    say(`merged already: ${landed.url}`);
    return;
  }
  if (landed)
    throw new Stop(
      NEEDS_WORK,
      `${branch} was merged already (${landed.url}); put new commits on a new branch.`
    );

  fs.mkdirSync(state, { recursive: true });
  if (options.draft) {
    handOver({ root, branch, base, baseRef, state, hub, options, slug });
    return;
  }
  // One gx land per branch: two would write into the same worktree.
  const mine = takeTicket(path.join(state, 'runs'), branch);
  let turn;
  let mergeTurn;
  const release = () => {
    mergeTurn?.release();
    turn?.release();
    mine.release();
  };
  // The turn is given on only when the checks are really gone.
  const endChildren = async () => {
    stopping = true;
    watching?.abort();
    killAll();
    for (let tries = 0; running.size && tries < 50; tries += 1) await sleep(100);
    killAll('SIGKILL');
  };
  const stop = (code) => async () => {
    await endChildren();
    release();
    process.exit(code);
  };
  process.once('SIGINT', stop(130));
  process.once('SIGTERM', stop(143));
  process.once('SIGHUP', stop(129));
  try {
    if (readTickets(path.join(state, 'runs')).length > 1)
      throw new Stop(NO_RESULT, `another gx land runs for ${branch}`);
    if (serial) {
      turn = takeTicket(turns, branch);
      await waitForTurn(turns, turn);
    }
    const enterMerge = async (head) => {
      mergeTurn = takeTicket(merges, branch);
      await waitForTurn(merges, mergeTurn, 50);
      assertUntouched(root, checkoutBranch, head);
    };
    const waitForChecks = async (head) => {
      mergeTurn.release();
      await wait(15_000);
      await enterMerge(head);
    };
    const context = { root, slug, branch, base, baseRef, config, serial, state, hub, options, waitForChecks,
      worker: options.worker, checkpoint: options.checkpoint };
    const configuredLimit = configList(root, 'landFixLimit').at(-1);
    const limit = configuredLimit ?? (options.smart ? Infinity : 1);
    if (options.autofix && configuredLimit !== undefined && !/^[123]$/.test(configuredLimit))
      throw new Stop(USAGE_ERROR, 'guardex.landFixLimit must be 1, 2 or 3');
    let used = options.worker?.repairs ?? 0;
    const requiredFocus = new Set();
    // Bind the repair budget and checks to the repaired lineage across both
    // foreground and background retries. Never execute commands from a log.
    const marker = path.join(state, 'fix.log');
    let record = fs.existsSync(marker) ? JSON.parse(fs.readFileSync(marker, 'utf8')) : undefined;
    let history = record;
    let incompleteHead;
    const ancestors = new Set();
    const rejectionMarker = path.join(state, 'rejected.log');
    const parents = [];
    if (options.smart) {
      const saved = fs.existsSync(rejectionMarker) ? JSON.parse(fs.readFileSync(rejectionMarker, 'utf8')) : [];
      const trees = Array.isArray(saved) ? saved : saved?.trees;
      if (!Array.isArray(saved) && (!Number.isSafeInteger(saved?.pr) || saved.pr < 1))
        throw new Stop(NEEDS_WORK, 'invalid rejected tree marker');
      if (!Array.isArray(trees) || trees.some((tree) => typeof tree !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree)))
        throw new Stop(NEEDS_WORK, 'invalid rejected tree marker');
      // Repaired parents cannot recur. An unresolved review can be retried
      // after a failed fixer, but a later clean verdict alone cannot clear it.
      context.rejectedTrees = new Set();
      context.unresolved = new Set(trees);
      if (saved.pr) context.previousRejections = require('../review/smart').rejectedTrees(common, saved.pr);
      context.bindRejections = (number) => {
        if (context.sharedRejections) {
          if (context.rejectionPr !== number) throw new Stop(NEEDS_WORK, 'The smart review PR changed');
          return;
        }
        context.rejectionPr = number;
        context.sharedRejections = require('../review/smart').rejectedTrees(common, number);
        // Legacy arrays belong to the first bound PR. Only discard another PR's entries.
        if (saved.pr && saved.pr !== number) context.unresolved.clear();
        for (const tree of context.unresolved) context.sharedRejections.add(tree);
        context.rejectedTrees.clear();
        let boundLegacy = false;
        for (const parent of parents) {
          if (parent.record.pr === undefined) {
            parent.record.pr = saved.pr ?? number;
            boundLegacy = true;
          }
          if (parent.record.pr !== number) continue;
          context.rejectedTrees.add(parent.tree);
          context.sharedRejections.add(parent.tree);
        }
        if (boundLegacy) writeRepairMarker(marker, history);
      };
    }
    let historySize = 0;
    while (record !== undefined) {
      if (!record || typeof record !== 'object' || !Array.isArray(record.retained))
        throw new Stop(NEEDS_WORK, 'invalid repair marker');
      const { fixed, retained, repairs = 1 } = record;
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(fixed) || !Number.isInteger(repairs) || repairs < 1 || repairs > (record.smart === true ? MAX_SMART_REPAIRS : 3))
        throw new Stop(NEEDS_WORK, 'invalid repair marker');
      // HEAD can have been rewound after applying a pending repair. Keep
      // its marker for a later restore, but only charge reachable commits.
      const ancestry = git(root, ['merge-base', '--is-ancestor', fixed, 'HEAD'], { allowFailure: true });
      if (!ancestry.ok && incompleteHead === undefined) {
        incompleteHead = false;
        if (git(root, ['rev-parse', '--is-shallow-repository']).out !== 'false') {
          // A shallow boundary on an unrelated ref cannot hide an ancestor
          // of HEAD. Git presents reachable boundaries as root commits.
          const file = git(root, ['rev-parse', '--git-path', 'shallow']).out;
          const boundaries = new Set(lines(fs.readFileSync(path.resolve(root, file), 'utf8')));
          incompleteHead = lines(git(root, ['rev-list', '--max-parents=0', 'HEAD']).out)
            .some((commit) => boundaries.has(commit));
        }
      }
      if (!ancestry.ok && incompleteHead)
        throw new Stop(NEEDS_WORK, 'fetch full history to establish repair ancestry');
      if (!ancestry.ok && ancestry.status !== 1) {
        // A superseded repair on a rewritten branch may have been pruned.
        // Only tolerate a historical or pending entry after a complete, unshallow
        // walk proving that every commit reachable from HEAD is present.
        if ((record === history && !record.pendingAt) ||
            !git(root, ['rev-list', '--quiet', 'HEAD'], { allowFailure: true }).ok ||
            git(root, ['cat-file', '-e', fixed], { allowFailure: true }).ok)
          throw new Stop(NEEDS_WORK, 'cannot establish the ancestry of the previous repair');
      }
      // Older markers only identify the rejected tree through the repair's
      // parent. A rewind changes the budget, but not that rejection.
      if (context.rejectedTrees && record.checksOnly !== true && (ancestry.ok || (ancestry.status === 1 && !record.pendingAt))) {
        const tree = git(root, ['rev-parse', fixed + '^1^{tree}']).out;
        parents.push({ tree, record });
        context.rejectedTrees.add(tree);
      }
      if (ancestry.ok) {
        if (record === history && record.pendingAt) {
          delete record.pendingAt;
          writeRepairMarker(marker, history);
        }
        ancestors.add(fixed);
        used = Math.max(used, repairs, ancestors.size);
        const remaining = new Set(retained);
        for (const command of [...config.checks, ...config.focus.map((rule) => rule.command)])
          if (remaining.delete(focusKey(command))) requiredFocus.add(command);
        if (remaining.size)
          throw new Stop(NEEDS_WORK, 'restore the configured focused checks required by the repair');
      }
      historySize++;
      record = record.previous;
    }
    for (let round = 1; round <= ROUNDS; round += 1) {
      const head = await bringUpToDate(context);
      // Not origin/main as it is now: another session may have fetched a newer one since the merge.
      const checkedBase = git(root, ['merge-base', baseRef, head]).out;
      if (options.smart) {
        let pr = openPullRequest(context);
        if (!pr && !context.smart) {
          hub.create({ base, branch, title: options.title, bodyFile: options.bodyFile,
            fill: () => textOfCommits(root, baseRef, branch), draft: true });
          pr = openPullRequest(context);
        }
        // GitHub can still show the previous head for a moment after a push.
        for (let tries = 0; tries < 10 && pr && pr.headRefOid !== head; tries += 1) {
          await wait(3_000);
          pr = openPullRequest(context);
        }
        if (!pr || pr.headRefOid !== head || (context.smart && context.smart.pr !== pr.number))
          throw new Stop(NO_RESULT, 'Smart review needs the same open PR at the pushed head');
        context.bindRejections(pr.number);
        // Keep the link even if review records a rejection but cannot publish its report.
        writeRepairMarker(rejectionMarker, { pr: pr.number, trees: [...context.unresolved] });
        context.smart = { pr: pr.number, expectedHeadSha: head, expectedBaseSha: checkedBase,
          baseBranch: base, repairRound: used + 1 };
      }
      say(
        `${branch} ${head.slice(0, 12)}: ${config.checks.length} check(s) and the review by ${config.reviewer}, logs in ${state}`
      );
      for (const command of focusedChecks(context, checkedBase, head)) requiredFocus.add(command);
      let checks = [];
      let review = { skipped: true, findings: [] };
      const { gone } = await whileWanted(context, head, endChildren, async () => {
        checks = await checkGroup(context, checkedBase, head, [...requiredFocus], 'focus');
        if (stopping || checks.some(({ code }) => code !== 0)) return;
        assertUntouched(root, checkoutBranch, head);
        [review, checks] = await settleAll([
          runReview({ ...context, baseRef: checkedBase, head }),
          checkGroup(context, checkedBase, head, config.checks.filter((command) => !requiredFocus.has(command)), 'check')
        ]);
      });
      if (gone) {
        const { url, merged, headRefOid } = gone;
        if (headRefOid !== head)
          throw new Stop(NEEDS_WORK, `stopped: ${url} has other commits now (${headRefOid.slice(0, 12)})${merged ? ' and was merged with them' : ''}`);
        if (!merged) throw new Stop(NEEDS_WORK, `stopped: ${url} was closed, not merged`);
        const commit = assertOnBase(context, gone);
        say(`merged meanwhile: ${url} as ${commit.slice(0, 12)} on ${base}, by somebody else.`);
        for (const { code, command } of checks) if (code !== NO_RESULT) say(`${code === 0 ? 'green' : `exit ${code}`}: ${command}`);
        say(!review.skipped && checks.every(({ code }) => code === 0)
          ? 'The checks here were green, the review was not finished.'
          : 'It was merged without a finished check: nothing here shows that this commit is green.');
        return;
      }
      const tree = options.smart && git(root, ['rev-parse', head + '^{tree}']).out;
      if (options.smart && review.primaryBlocked) {
        context.sharedRejections.add(tree);
        context.unresolved.add(tree);
        writeRepairMarker(rejectionMarker, { pr: context.rejectionPr, trees: [...context.unresolved] });
      }
      await proveRed(context, head, checks);
      try {
        report(checks, review);
      } catch (error) {
        if (!options.autofix || !(used < Number(limit)) || (!options.smart && round === ROUNDS) || error.code !== RED || review.failed ||
            review.hunter === 'unavailable' || checks.some(({ code }) => NOT_RUN.has(code))) throw error;
        assertUntouched(root, checkoutBranch, head);
        const current = openPullRequest(context); // Also checks holds.
        if (context.smart && current?.headRefOid !== head)
          throw new Stop(NEEDS_WORK, 'The PR head changed before repair');
        // A restored branch must retain its checks and budget. Bound growth
        // across rewrites without evicting any lineage or blocking manual fixes.
        if (historySize >= MAX_SMART_REPAIRS || used >= MAX_SMART_REPAIRS)
          throw new Stop(NEEDS_WORK, 'repair history full; fix manually and land without --autofix');
        history = repair(context, checkedBase, head, checks, review, requiredFocus, used + 1, history, tree);
        historySize++;
        if (!history) throw error;
        context.rejectedTrees?.add(tree); // Stops a repair cycle in this run only.
        used++;
        if (options.smart) round--; // A repair is not a base-movement retry.
        say('agent repaired the branch; checking the new commit from the start');
        continue;
      }
      if (context.sharedRejections?.has(tree))
        throw new Stop(NEEDS_WORK, 'A previous review rejected this content; a matching change is required');
      // What was checked is what gets merged, also when somebody went on in the worktree.
      assertUntouched(root, checkoutBranch, head);
      await enterMerge(head);
      const { moved, url, commit } = await mergePullRequest(context, checkedBase, head);
      mergeTurn.release();
      mergeTurn = undefined;
      if (!moved) {
        try {
          fs.rmSync(marker, { force: true });
          fs.rmSync(rejectionMarker, { force: true });
        } catch {
          console.error('Merged, but could not remove repair marker: ' + marker);
        }
        say(
          `merged: ${url} as ${commit.slice(0, 12)} on ${base}. gx cleanup removes the worktree.`
        );
        return;
      }
      say(`${base} changed the same files meanwhile (${moved}), once more`);
    }
    throw new Stop(NO_RESULT, `${base} kept changing the same files; run gx land again.`);
  } finally {
    await endChildren();
    release();
  }
}

async function land(args) {
  try {
    await landBranch(parseArgs(args));
  } catch (error) {
    console.error(`[gx land] ${error.message}`);
    // Git or GitHub did not answer: that says nothing about the branch.
    process.exitCode = error instanceof Stop ? error.code : NO_RESULT;
  }
}

module.exports = { land, parseArgs, repoSlug };
