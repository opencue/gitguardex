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
 * Find every git checkout under `roots` whose repository has linked worktrees:
 * main repositories (`.git` directory) and submodule checkouts (`.git` file
 * pointing into `.git/modules/...`). Linked worktrees themselves are never
 * returned; their repository is. Symlinks are not followed, unreadable
 * directories are skipped, and results are deduplicated by git directory.
 *
 * @param {ReadonlyArray<string>} roots Directories to search.
 * @param {{ maxDepth?: number }} [options]
 * @returns {string[]} Absolute checkout paths, sorted.
 */
function discoverReposWithWorktrees(roots, options = {}) {
  const maxDepth = options.maxDepth ?? DEFAULT_DISCOVER_MAX_DEPTH;
  /** @type {Map<string, string>} git dir (real path) -> checkout path */
  const found = new Map();

  /**
   * @param {string} dir
   * @param {number} depth
   */
  const walk = (dir, depth) => {
    const info = readGitDir(dir);
    if (info && !info.linked && hasEntries(path.join(info.gitDir, 'worktrees'))) {
      let key = info.gitDir;
      try {
        key = fs.realpathSync(info.gitDir);
      } catch {
        // keep the unresolved path
      }
      if (!found.has(key)) found.set(key, dir);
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
  DEFAULT_DISCOVER_MAX_DEPTH,
  SKIP_DIR_NAMES,
  discoverReposWithWorktrees
};
