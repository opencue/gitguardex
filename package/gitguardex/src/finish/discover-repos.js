// @ts-check
const fs = require('node:fs');
const path = require('node:path');

/** Directory names never descended into while discovering repositories. */
const SKIP_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  '.cache',
  '.npm',
  '.pnpm-store',
  '.yarn',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  '.next',
  '.turbo',
  'target',
  'Trash',
  '.Trash',
  'agent-worktrees'
]);

const DEFAULT_DISCOVER_MAX_DEPTH = 6;

/**
 * @param {string} dir
 * @returns {boolean} True when `dir` exists and holds at least one entry.
 */
function hasEntries(dir) {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/**
 * Resolve the git directory a checkout's `.git` entry points at, and whether
 * the checkout is itself a linked worktree.
 *
 * @param {string} checkoutDir Directory that contains the `.git` entry.
 * @returns {{ gitDir: string, linked: boolean } | null}
 */
function readGitDir(checkoutDir) {
  const dotGit = path.join(checkoutDir, '.git');
  let stat;
  try {
    stat = fs.lstatSync(dotGit);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return { gitDir: dotGit, linked: false };
  if (!stat.isFile()) return null;
  let content;
  try {
    content = fs.readFileSync(dotGit, 'utf8');
  } catch {
    return null;
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
  if (!match) return null;
  const gitDir = path.resolve(checkoutDir, match[1]);
  // `<common>/worktrees/<name>` marks a linked worktree; submodules point into
  // `<parent>/.git/modules/<name>` instead.
  const linked = path.basename(path.dirname(gitDir)) === 'worktrees';
  return { gitDir, linked };
}

/**
 * @param {string} dir
 * @param {string} parent
 */
function isAtOrBelow(dir, parent) {
  if (dir.length !== parent.length && dir[parent.length] !== path.sep) return false;
  const prefix = dir.slice(0, parent.length);
  if (prefix === parent) return true;
  // Case sensitivity varies by volume, even on the same host.
  if (prefix.toLowerCase() !== parent.toLowerCase()) return false;
  const a = fs.lstatSync(prefix, { bigint: true, throwIfNoEntry: false });
  const b = fs.lstatSync(parent, { bigint: true, throwIfNoEntry: false });
  return !!a && !!b && a.dev === b.dev && a.ino === b.ino;
}

/** Report only: unregistered directories may hold the last copy of local work.
 * @param {string} repo
 */
function reportOrphans(repo) {
  const checkout = fs.realpathSync(repo);
  const roots = new Set();
  for (const owner of ['.omx', '.omc']) {
    const parent = path.join(checkout, owner);
    if (fs.lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) {
      const root = path.join(parent, 'agent-worktrees');
      if (fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) roots.add(root);
    }
  }
  if (!roots.size) return;
  const result = require('../git').gitRun(repo, ['worktree', 'list', '--porcelain', '-z']);
  if (!result.stdout.startsWith('worktree ')) throw new Error('Invalid git worktree list output');
  // Skip the main checkout: only a linked checkout protects its whole subtree.
  const registered = result.stdout.split('\0').slice(1)
    .filter((field) => field.startsWith('worktree '))
    .map((field) => path.normalize(field.slice('worktree '.length)));
  const candidates = [...roots];
  for (const dir of candidates) {
    if (registered.some((worktree) => isAtOrBelow(dir, worktree))) continue;
    if (!roots.has(dir) && !registered.some((worktree) => isAtOrBelow(worktree, dir))) {
      console.log(`[gx] Possible orphan (kept, not registered): ${JSON.stringify(dir)}`);
      continue;
    }
    // Only descend into groups on the way to a registered worktree.
    try {
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
      if (fs.realpathSync(dir) !== dir) continue;
      for (const child of fs.readdirSync(dir, { withFileTypes: true })) {
        if (child.isDirectory()) candidates.push(path.join(dir, child.name));
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

/**
 * Find every git checkout under `roots` whose repository has linked worktrees:
 * main repositories (`.git` directory) and submodule checkouts (`.git` file
 * pointing into `.git/modules/...`). Linked worktrees themselves are never
 * returned; their repository is. Symlinks are not followed, unreadable
 * directories are skipped, and results are deduplicated by git directory.
 *
 * @param {ReadonlyArray<string>} roots Directories to search.
 * @param {{ maxDepth?: number, onRepo?: (repo: string, hasWorktrees: boolean) => void }} [options]
 * @returns {string[]} Absolute checkout paths, sorted.
 */
function discoverReposWithWorktrees(roots, options = {}) {
  const maxDepth = options.maxDepth ?? DEFAULT_DISCOVER_MAX_DEPTH;
  /** @type {Map<string, string>} git dir (real path) -> checkout path */
  const found = new Map();
  const seen = new Set();

  /**
   * @param {string} dir
   * @param {number} depth
   */
  const walk = (dir, depth) => {
    const info = readGitDir(dir);
    if (info && !info.linked) {
      let key = info.gitDir;
      try {
        key = fs.realpathSync(info.gitDir);
      } catch {
        // keep the unresolved path
      }
      if (!seen.has(key)) {
        seen.add(key);
        const hasWorktrees = hasEntries(path.join(info.gitDir, 'worktrees'));
        options.onRepo?.(dir, hasWorktrees);
        if (hasWorktrees) found.set(key, dir);
      }
    }
    if (depth >= maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP_DIR_NAMES.has(entry.name)) continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };

  for (const root of roots) {
    const resolved = path.resolve(root);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      continue;
    }
    if (stat.isDirectory()) walk(resolved, 0);
  }
  return [...new Set(found.values())].sort();
}

module.exports = {
  reportOrphans,
  DEFAULT_DISCOVER_MAX_DEPTH,
  SKIP_DIR_NAMES,
  discoverReposWithWorktrees
};
