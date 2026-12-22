'use strict';

// gx overlap: which other open branches work on the same thing? Sessions that share a clone each commit to their own
// branch there, so the clone already knows. File locks only cover lanes that claim their files; this needs no claim.
// Read-only: it never fetches and looks at commits only, not at uncommitted edits.

const { execFile, execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
/** A file this many other open branches change too (routes, translations, changelogs) says nothing about the work. */
const SHARED_BY = 6;
const MAX_LINES = 8;
/** Paths on one git command line: Windows allows 32K characters in all. */
const MAX_PATHS = 200;
const PARALLEL = 4;
const HINT_EVERY_MS = 30 * 60_000;
const HINT_TIMEOUT_MS = 20_000;
const USAGE = 'Usage: gx overlap [word...] [--days <n>] [--base <branch>] [--json]';

/** The branches that share files with mine, most first, without the files everybody changes. */
function sharedFiles(mine, others) {
  const count = new Map();
  for (const other of others)
    for (const file of other.files) count.set(file, (count.get(file) ?? 0) + 1);
  const own = new Set(mine.filter((file) => (count.get(file) ?? 0) < SHARED_BY));
  return others
    .map((other) => ({ ...other, files: other.files.filter((file) => own.has(file)) }))
    .filter((other) => other.files.length > 0)
    .sort((a, b) => b.files.length - a.files.length);
}

function matchesWords(words, { branch, titles, files }) {
  const text = [branch, ...titles, ...files].join('\n').toLowerCase();
  return words.every((word) => text.includes(word.toLowerCase()));
}

/** `git log --name-only --format=%x00%H%x09%P%x09%s` as a map of commits. */
function parseLog(text) {
  return new Map(
    text
      .split('\0')
      .filter((entry) => entry.trim())
      .map((entry) => {
        const [head, ...files] = entry.split('\n').filter(Boolean);
        const [sha, parents, ...title] = head.split('\t');
        return [
          sha,
          { parents: parents.split(' ').filter(Boolean), title: title.join(' '), files }
        ];
      })
  );
}

/** Files and titles of the commits from `tip` down to the base. A merge has no files of its own. */
function workOf(tip, commits) {
  const files = new Set();
  const titles = [];
  const todo = [tip];
  const seen = new Set(todo);
  for (const sha of todo) {
    const commit = commits.get(sha);
    if (!commit) continue;
    if (commit.parents.length < 2) titles.push(commit.title);
    for (const file of commit.files) files.add(file);
    for (const parent of commit.parents) {
      if (!seen.has(parent)) {
        seen.add(parent);
        todo.push(parent);
      }
    }
  }
  return { files: [...files], titles };
}

/** `git diff|log -p` as a map: a hash of what changed in one file, without line numbers → that file. */
function fileChanges(text) {
  const changes = new Map();
  for (const section of text.split(/^diff --git /m).slice(1)) {
    const [names, ...rest] = section.split('\n');
    const binary = rest.some((line) => line.startsWith('Binary files '));
    const body = rest.filter(
      (line) => /^[-+ ]/.test(line) || (binary && line.startsWith('index '))
    );
    // Without renames both names are the same: "a/<file> b/<file>".
    const file = names.slice(2, 2 + (names.length - 5) / 2);
    changes.set(
      crypto
        .createHash('sha1')
        .update([names, ...body].join('\n'))
        .digest('hex'),
      file
    );
  }
  return changes;
}

/** Filters in order with a few git processes at a time; stops once `enough` passed. */
async function filterAsync(items, keep, enough = Infinity) {
  const kept = new Set();
  let next = 0;
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      while (next < items.length && kept.size < enough) {
        const item = items[next];
        next += 1;
        if (await keep(item)) kept.add(item);
      }
    })
  );
  return items.filter((item) => kept.has(item));
}

async function findOverlap(repoRoot, { words = [], days = 2, base } = {}) {
  const git = async (...args) =>
    (
      await execFileAsync(
        'git',
        [
          '-c',
          'core.quotePath=false',
          '-c',
          'diff.noprefix=false',
          '-c',
          'diff.mnemonicPrefix=false',
          ...args
        ],
        { cwd: repoRoot, maxBuffer: 1 << 28 }
      )
    ).stdout.trim();
  const lines = async (...args) => (await git(...args)).split('\n').filter(Boolean);
  const passes = (...args) =>
    git(...args).then(
      () => true,
      () => false
    );

  const changes = async (...args) =>
    fileChanges(
      await git(
        ...args.slice(0, 1),
        '-p',
        '--no-renames',
        '--no-color',
        '--no-ext-diff',
        ...args.slice(1)
      )
    );

  const baseBranch = base || require('../git').resolveBaseBranch(repoRoot);
  const baseRef = (await passes(
    'rev-parse',
    '--verify',
    '--quiet',
    `refs/remotes/origin/${baseBranch}`
  ))
    ? `origin/${baseBranch}`
    : baseBranch;
  const [head, current, baseTree] = await Promise.all([
    git('rev-parse', 'HEAD'),
    git('branch', '--show-current'),
    git('rev-parse', `${baseRef}^{tree}`)
  ]);

  const seen = new Set([head]);
  const refs = [];
  const format =
    '--format=%(committerdate:unix)%09%(objectname)%09%(refname)%09%(committerdate:relative)';
  for (const line of await lines(
    'for-each-ref',
    '--sort=-committerdate',
    format,
    'refs/heads',
    'refs/remotes/origin'
  )) {
    const [time, sha, ref, ago] = line.split('\t');
    if (Number(time) < Date.now() / 1000 - days * 86_400) break;
    const branch = ref.replace(/^refs\/(heads|remotes\/origin)\//, '');
    // The same work once: a local branch, its pushed copy and an older pushed state.
    if (
      seen.has(sha) ||
      seen.has(branch) ||
      branch === current ||
      branch === baseBranch ||
      branch === 'HEAD'
    )
      continue;
    seen.add(sha).add(branch);
    refs.push({ branch, sha, ago });
  }

  const mine = words.length
    ? []
    : await lines('diff', '--no-renames', '--name-only', `${baseRef}...HEAD`);
  if (!refs.length || (!words.length && !mine.length)) return [];
  mine.splice(MAX_PATHS);
  const wanted = new Set(mine);
  // One git process for all branches: every commit that is not on the base, with its parents and files.
  const commits = parseLog(
    await git(
      'log',
      '--no-renames',
      '--name-only',
      '--format=%x00%H%x09%P%x09%s',
      ...refs.map((ref) => ref.sha),
      `^${baseRef}`
    )
  );
  const candidates = refs
    .map((ref) => ({ ...ref, ...workOf(ref.sha, commits) }))
    .filter(
      (ref) =>
        ref.files.length &&
        (words.length ? matchesWords(words, ref) : ref.files.some((file) => wanted.has(file)))
    );
  if (!candidates.length) return [];

  // Squash-merged branches stay behind. One is done when merging it would leave the base as it is or, if the base has
  // moved on in the same files, when commits there made the same change to each file. A branch inside this one is no
  // other work. This goes before sharedFiles: leftovers must not make a file look like one that everybody changes.
  const onBase = (files) =>
    changes('log', '--format=', `--since=${days + 1} days ago`, baseRef, '--', ...files);
  const landed = words.length ? null : await onBase(mine);
  const left = new Map();
  const open = await filterAsync(
    candidates,
    async ({ sha, files }) => {
      if (await passes('merge-base', '--is-ancestor', sha, 'HEAD')) return false;
      if (
        (await git('merge-tree', '--write-tree', baseRef, sha).catch(() => '')).split('\n')[0] ===
        baseTree
      )
        return false;
      // No shared history (gh-pages) or cut off by a shallow clone: there is nothing to compare.
      if (!(await passes('merge-base', baseRef, sha))) return false;
      const looked = words.length
        ? files.slice(0, 20)
        : files.filter((file) => wanted.has(file)).slice(0, MAX_PATHS);
      const [theirs, known] = await Promise.all([
        changes('diff', `${baseRef}...${sha}`, '--', ...looked),
        landed ?? onBase(looked)
      ]);
      left.set(
        sha,
        [...theirs].filter(([change]) => !known.has(change)).map(([, file]) => file)
      );
      return left.get(sha).length > 0 || (words.length > 0 && files.length > looked.length);
    },
    words.length ? MAX_LINES : Infinity
  );
  if (!words.length) for (const ref of open) ref.files = left.get(ref.sha);
  return (words.length ? open : sharedFiles(mine, open)).map(({ branch, ago, files, titles }) => ({
    branch,
    ago,
    files,
    titles
  }));
}

function overlapLines(found, byWords) {
  if (!found.length) return [];
  const rows = found.slice(0, MAX_LINES).map((item) => {
    const list = byWords ? item.titles : item.files;
    return `  ${item.branch} (${item.ago}): ${list.slice(0, 3).join(byWords ? ' | ' : ', ')}${list.length > 3 ? ` +${list.length - 3}` : ''}`;
  });
  return [
    byWords
      ? '[gx] Open branches about this:'
      : '[gx] Other open branches change the same files; look before you build or merge:',
    ...rows,
    ...(found.length > MAX_LINES
      ? [`  … and ${found.length - MAX_LINES} more (gx overlap --json)`]
      : [])
  ];
}

function parseArgs(args) {
  const options = { words: [], days: 2, base: undefined, json: false, hint: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--hint') options.hint = true;
    else if (arg === '--days' || arg === '--base') {
      const value = args[(i += 1)];
      if (!value) throw new Error(`${arg} needs a value. ${USAGE}`);
      options[arg.slice(2)] = arg === '--days' ? Number(value) : value;
    } else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}. ${USAGE}`);
    else options.words.push(...arg.split(/\s+/).filter(Boolean));
  }
  if (!(options.days > 0)) throw new Error(`--days needs a number above 0. ${USAGE}`);
  return options;
}

async function overlap(args) {
  const options = parseArgs(args);
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status !== 0) throw new Error('gx overlap needs a git repository.');
  const found = await findOverlap(top.stdout.trim(), options);
  // Bounded: agents read this, and one branch can change thousands of files.
  const brief = ({ branch, ago, files, titles }) => ({
    branch,
    ago,
    fileCount: files.length,
    files: files.slice(0, 20),
    titles: titles.slice(0, 10)
  });
  if (options.json) console.log(JSON.stringify(found.slice(0, 30).map(brief)));
  else if (found.length)
    (options.hint ? console.error : console.log)(
      overlapLines(found, options.words.length > 0).join('\n')
    );
  else if (!options.hint)
    console.log(
      options.words.length
        ? '[gx] No open branch about this.'
        : '[gx] No other open branch changes the same files.'
    );
}

/** For callers that cannot wait on a promise (the MCP server). */
function overlapJson(repoPath, words = [], timeout = 30_000) {
  const cli = path.join(__dirname, '..', '..', 'bin', 'multiagent-safety.js');
  return JSON.parse(
    execFileSync(
      process.execPath,
      [cli, 'overlap', '--json', ...words.map(String).filter((word) => !word.startsWith('-'))],
      {
        cwd: repoPath || process.cwd(),
        encoding: 'utf8',
        timeout,
        stdio: ['ignore', 'pipe', 'pipe']
      }
    )
  );
}

/** Before a heavy job: once per commit in half an hour, on stderr, and never a reason for the job to fail. */
function overlapHint() {
  // Inside another heavy job the outer one has said it already.
  if (process.env.GUARDEX_OVERLAP_HINT === '0' || process.env.GUARDEX_HEAVY_ACTIVE === '1') return;
  try {
    const head = spawnSync('git', ['rev-parse', '--show-toplevel', 'HEAD'], {
      encoding: 'utf8',
      timeout: 2_000
    });
    if (head.status !== 0) return;
    const dir = path.join(os.tmpdir(), `gitguardex-overlap-${process.getuid?.() ?? 'user'}`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = path.join(
      dir,
      crypto.createHash('sha256').update(head.stdout).digest('hex').slice(0, 24)
    );
    if (Date.now() - (fs.statSync(stamp, { throwIfNoEntry: false })?.mtimeMs ?? 0) < HINT_EVERY_MS)
      return;
    fs.writeFileSync(stamp, '');
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (
        Date.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) >
        86_400_000
      )
        fs.rmSync(file, { force: true });
    }
    const code = 'require(process.argv[1]).overlap(["--hint"]).catch(() => {})';
    spawnSync(process.execPath, ['-e', code, __filename], {
      stdio: ['ignore', 'ignore', 'inherit'],
      timeout: HINT_TIMEOUT_MS
    });
  } catch {
    // Only a hint.
  }
}

module.exports = {
  SHARED_BY,
  findOverlap,
  matchesWords,
  overlap,
  overlapHint,
  overlapJson,
  overlapLines,
  parseArgs,
  parseLog,
  sharedFiles,
  workOf
};
