// @ts-check
const { TOOL_NAME, SHORT_TOOL_NAME, LOCK_FILE_RELATIVE, path, fs } = require('../context');
const { isTerseMode } = require('../output');
const { run, runPackageAsset, assetStdio } = require('../core/runtime');
const {
  resolveRepoRoot,
  uniquePreserveOrder,
  listAgentWorktrees,
  listLocalAgentBranchesForFinish,
  branchExists,
  resolveFinishBaseBranch,
  worktreeHasLocalChanges,
  branchMergedIntoBase,
  resolveBaseBranch,
  resolveSyncStrategy,
  ensureOriginBaseRef,
  gitRun,
  currentBranchName,
  workingTreeIsDirty,
  aheadBehind,
  lockRegistryStatus,
  syncOperation,
  gitOutputLines,
} = require('../git');
const {
  parseCleanupArgs,
  parseMergeArgs,
  parseFinishArgs,
  parseSyncArgs,
} = require('../cli/args');
const submoduleModule = require('../submodule');
const { runPreflight, summarizePreflight, branchPreflightDuringCi } = require('./preflight');
const { runReviewGate } = require('./review-gate');
const { createFinishProgress, summarizeFinishRun } = require('./progress');

/**
 * Options recognized by {@link autoCommitWorktreeForFinish} and the public
 * {@link finish} entry. Mirrors the relevant subset of `parseFinishArgs`'s
 * output.
 *
 * @typedef {Object} FinishOptions
 * @property {boolean} [noAutoCommit] When true, refuse to auto-commit dirty worktrees.
 * @property {boolean} [noContext] Skip OpenViking context write-back.
 * @property {boolean} [dryRun] When true, surface intended actions without performing them.
 * @property {string} [commitMessage] Override for the auto-commit message.
 * @property {boolean} [advanceSubmodules] Run `submoduleModule.advance` against the worktree before finish.
 * @property {boolean} [waitForMerge] Forward `--wait-for-merge` to `agent-branch-finish`.
 * @property {boolean} [cleanup] Forward `--cleanup` (vs `--no-cleanup`) to `agent-branch-finish`.
 * @property {'pr'|'direct'|'auto'} [mergeMode] Merge selection forwarded to `agent-branch-finish`.
 * @property {boolean} [keepRemote] Forward `--keep-remote-branch` to `agent-branch-finish`.
 * @property {boolean} [parentGitlinkCommit] Toggle for `--parent-gitlink-commit`.
 * @property {boolean} [failFast] Stop the loop after the first failing branch.
 * @property {boolean} [all] Include already-merged branches in the candidate list.
 * @property {string} [branch] Single branch to finish (skips discovery).
 * @property {string} [base] Explicit base branch override.
 * @property {string} [target] Path inside the target repo (defaults to cwd).
 * @property {boolean} [agentQuiet] Capture narrative finish output and emit compact JSON summaries.
 */

/**
 * Whether the caller explicitly requested that the legacy branch-finish script
 * skip its full repository-defined preflight.
 */
function shouldSkipBranchPreflight(options = {}) {
  return options.skipPreflight === true;
}

/**
 * Outcome of an auto-commit attempt for a single branch.
 *
 * @typedef {Object} AutoCommitResult
 * @property {boolean} changed True when the worktree had local changes.
 * @property {boolean} committed True only when a commit was created.
 * @property {boolean} [dryRun] True when `--dry-run` short-circuited the commit.
 * @property {string} [message] Commit message used (when `committed` is true).
 */

/**
 * Claim agent file locks for every file the worktree is about to commit,
 * including pending deletions. No-op when there is nothing to claim.
 *
 * @param {string} repoRoot Repo root for the lock tool to operate on.
 * @param {string} worktreePath Worktree whose changes are being committed.
 * @param {string} branch Agent branch that should own the new claims.
 * @returns {void}
 * @throws {Error} When the lock-claim or allow-delete subprocess exits non-zero.
 */
function claimLocksForAutoCommit(repoRoot, worktreePath, branch) {
  // Use --name-status for both staged and unstaged diffs so changed and
  // deleted files are derived from two git calls instead of four.
  const changedFiles = [];
  const deletedFiles = [];
  for (const args of [
    ['diff', '--name-status', '--', '.', `:(exclude)${LOCK_FILE_RELATIVE}`],
    ['diff', '--cached', '--name-status', '--', '.', `:(exclude)${LOCK_FILE_RELATIVE}`]
  ]) {
    for (const line of gitOutputLines(worktreePath, args)) {
      const tab = line.indexOf('\t');
      if (tab === -1) continue;
      const status = line.slice(0, tab);
      const rest = line.slice(tab + 1);
      // Renames (R100\told\tnew): take the destination name after the second tab.
      const file = rest.includes('\t') ? rest.slice(rest.indexOf('\t') + 1) : rest;
      // Claim deleted files too so ownership is established before the
      // allow-delete step (mirrors the old --name-only which included deletions).
      changedFiles.push(file);
      if (status === 'D') {
        deletedFiles.push(file);
      }
    }
  }

  const allChanged = uniquePreserveOrder([
    ...changedFiles,
    ...gitOutputLines(worktreePath, ['ls-files', '--others', '--exclude-standard']),
  ]);
  const allDeleted = uniquePreserveOrder(deletedFiles);

  if (allChanged.length > 0) {
    const claim = runPackageAsset('lockTool', ['claim', '--branch', branch, ...allChanged], {
      cwd: repoRoot,
      stdio: 'pipe',
    });
    if (claim.status !== 0) {
      throw new Error(
        `Lock claim failed for ${branch}: ${(claim.stderr || claim.stdout || '').trim()}`,
      );
    }
  }

  if (allDeleted.length > 0) {
    const allowDelete = runPackageAsset('lockTool', ['allow-delete', '--branch', branch, ...allDeleted], {
      cwd: repoRoot,
      stdio: 'pipe',
    });
    if (allowDelete.status !== 0) {
      throw new Error(
        `Delete-lock grant failed for ${branch}: ${(allowDelete.stderr || allowDelete.stdout || '').trim()}`,
      );
    }
  }
}

/**
 * `git add -A` without the lock registry: it is this machine's state, and every checkout of a commit with it
 * inherits its claims. Excluding it from `git add` fails when `.omx` is ignored. A staged removal stays staged.
 *
 * @param {string} worktreePath Worktree to stage in.
 * @throws {Error} When a git step fails.
 */
function stageWithoutLockRegistry(worktreePath) {
  const git = (...args) => run('git', ['-C', worktreePath, ...args], { stdio: 'pipe' });
  const staged = (filter) =>
    git('diff', '--cached', '--quiet', `--diff-filter=${filter}`, '--', LOCK_FILE_RELATIVE).status === 1;
  const must = (...args) => {
    const result = git(...args);
    if (result.status !== 0) {
      throw new Error(`git ${args[0]} failed in ${worktreePath}: ${(result.stderr || result.stdout || '').trim()}`);
    }
  };

  const removed = staged('D');
  must('add', '-A');
  if (removed) must('rm', '-q', '-f', '--cached', '--ignore-unmatch', '--', LOCK_FILE_RELATIVE);
  else if (staged('d')) must('reset', '-q', '--', LOCK_FILE_RELATIVE);
}

/**
 * Stage and commit pending work in `worktreePath` (if any) before the
 * finish flow takes over. Honors `--no-auto-commit` and `--dry-run`.
 *
 * @param {string} repoRoot Repo root for lock-tool dispatch.
 * @param {string} worktreePath Worktree to commit in.
 * @param {string} branch Agent branch the worktree is checked out on.
 * @param {FinishOptions} options Finish options (only auto-commit fields are read).
 * @returns {AutoCommitResult} What happened (or would happen, in dry-run).
 * @throws {Error} When `--no-auto-commit` is set with dirty state, or when git add/commit fails.
 */
function autoCommitWorktreeForFinish(repoRoot, worktreePath, branch, options) {
  const hasChanges = worktreeHasLocalChanges(worktreePath);
  if (!hasChanges) {
    return { changed: false, committed: false };
  }

  if (options.noAutoCommit) {
    throw new Error(
      `Branch '${branch}' has local changes in ${worktreePath}. Re-run without --no-auto-commit or commit manually first.`,
    );
  }

  if (options.dryRun) {
    return { changed: true, committed: false, dryRun: true };
  }

  const { runLifecycleHookSync } = require('../worktree/hooks');
  runLifecycleHookSync(repoRoot, 'pre-commit', { worktreePath, branch });
  // Hooks may generate files; claim through GX before staging.
  claimLocksForAutoCommit(repoRoot, worktreePath, branch);

  stageWithoutLockRegistry(worktreePath);

  const stagedHasChanges = run('git', [
    '-C',
    worktreePath,
    'diff',
    '--cached',
    '--quiet',
    '--',
    '.',
    ':(exclude).omx/state/agent-file-locks.json',
  ], { stdio: 'pipe' }).status === 1;
  if (!stagedHasChanges) {
    return { changed: true, committed: false };
  }

  const commitMessage = options.commitMessage || `Auto-finish: ${branch}`;
  const commitResult = run('git', ['-C', worktreePath, 'commit', '-m', commitMessage], { stdio: 'pipe' });
  if (commitResult.status !== 0) {
    throw new Error(
      `Auto-commit failed on '${branch}': ${(
        commitResult.stderr || commitResult.stdout || ''
      ).trim()}`,
    );
  }

  try {
    runLifecycleHookSync(repoRoot, 'post-commit', { worktreePath, branch });
  } catch (error) {
    console.error(`[${TOOL_NAME}] Commit succeeded; post-commit hook failed: ${error.message}`);
  }
  return { changed: true, committed: true, message: commitMessage };
}

/** Maximum backoff between watch cycles: 15 minutes. */
const BACKOFF_CAP_SECONDS = 900;

/**
 * Run the cleanup watch loop, calling `runCycle` on each iteration.
 *
 * Failed cycles are caught and logged (with cycle number and error message).
 * Consecutive failures trigger exponential backoff on the sleep interval
 * (interval × 2^n, capped at {@link BACKOFF_CAP_SECONDS}).  After
 * `maxFailures` consecutive failures the function returns 1 so the caller can
 * signal a permanently-broken setup to a supervisor such as systemd.  A
 * successful cycle resets the consecutive-failure counter and backoff.
 *
 * SIGINT / SIGTERM are detected via the sleep subprocess's `.signal` field;
 * when either arrives the loop exits cleanly (returns 0).
 *
 * @param {function(): void} runCycle
 *   Runs one prune cycle; throws on failure.
 * @param {object} opts
 * @param {number} opts.intervalSeconds  Nominal interval between cycles (seconds).
 * @param {number} opts.maxFailures      Exit non-zero after this many consecutive failures.
 * @param {string} opts.repoRoot         Working directory for the sleep subprocess.
 * @param {number} [opts.idleMinutes]    Idle threshold (passed through to log line only).
 * @param {number} [opts.maxBranches]    Branch cap (passed through to log line only).
 * @param {boolean} [opts.once]          Exit after one cycle regardless.
 * @param {function(number): {status: number|null, signal?: string|null}} [opts._runSleep]
 *   Injectable sleep function for unit tests. Default: spawnSync('sleep', [n]).
 * @returns {number} 0 on clean exit, 1 when maxFailures is reached.
 */
function runCleanupWatchLoop(runCycle, opts) {
  const {
    intervalSeconds,
    maxFailures,
    repoRoot,
    once,
    idleMinutes = 0,
    maxBranches = 0,
  } = opts;
  const runSleep =
    opts._runSleep ||
    ((s) => run('sleep', [String(s)], { cwd: repoRoot }));

  let cycle = 0;
  let consecutiveFailures = 0;

  while (true) {
    cycle += 1;
    console.log(
      `[${TOOL_NAME}] Cleanup watch cycle=${cycle} (interval=${intervalSeconds}s, idleMinutes=${idleMinutes}, maxBranches=${maxBranches > 0 ? maxBranches : 'unbounded'}).`,
    );

    try {
      runCycle();
      consecutiveFailures = 0;
    } catch (error) {
      consecutiveFailures += 1;
      console.error(
        `[${TOOL_NAME}] Cleanup watch cycle=${cycle} FAILED (consecutive=${consecutiveFailures}): ${error.message}`,
      );
      if (consecutiveFailures >= maxFailures) {
        console.error(
          `[${TOOL_NAME}] Cleanup watch exiting after ${consecutiveFailures} consecutive failures (--max-failures=${maxFailures}).`,
        );
        return 1;
      }
    }

    if (once) {
      // Propagate failure: exit 1 when the cycle failed (mirrors one-shot mode).
      return consecutiveFailures > 0 ? 1 : 0;
    }

    const backoffSeconds =
      consecutiveFailures > 0
        ? Math.min(intervalSeconds * 2 ** consecutiveFailures, BACKOFF_CAP_SECONDS)
        : intervalSeconds;

    const sleepResult = runSleep(backoffSeconds);
    if (sleepResult.signal === 'SIGINT' || sleepResult.signal === 'SIGTERM') {
      return 0;
    }
    if (sleepResult.status !== 0) {
      throw new Error(`Cleanup watch sleep failed (interval=${backoffSeconds}s)`);
    }
  }
}

/**
 * Translate parsed cleanup options into `agent-worktree-prune.sh` arguments.
 *
 * @param {ReturnType<typeof parseCleanupArgs>} options
 * @returns {string[]}
 */
function buildPruneArgs(options) {
  const args = [];
  if (options.base) {
    args.push('--base', options.base);
  }
  if (options.branch) {
    args.push('--branch', options.branch);
  }
  if (options.forceDirty) {
    args.push('--force-dirty');
  }
  if (options.dryRun) {
    args.push('--dry-run');
  }
  if (!options.keepCleanWorktrees) {
    args.push('--only-dirty-worktrees');
  }
  if (options.includeCleanLinkedWorktrees) {
    args.push('--include-clean-linked-worktrees');
  }
  if (options.includeMergedLinkedWorktrees) {
    args.push('--include-merged-linked-worktrees');
  }
  if (options.includePrMerged) {
    args.push('--include-pr-merged');
  }
  if (options.idleMinutes > 0) {
    args.push('--idle-minutes', String(options.idleMinutes));
  }
  if (options.maxBranches > 0) {
    args.push('--max-branches', String(options.maxBranches));
  }
  args.push('--delete-branches');
  if (!options.keepRemote) {
    args.push('--delete-remote-branches');
  }
  return args;
}

/**
 * Machine-wide cleanup: discover every repository with linked worktrees under
 * the roots and run one merged + idle prune cycle in each. Without `--apply`
 * every repo runs as a dry run. Remote branches are never deleted here: the
 * roots can hold third-party clones whose remotes are not ours. One failing
 * repo does not stop the others.
 *
 * @param {ReturnType<typeof parseCleanupArgs>} options
 * @param {string} activeCwd
 * @returns {number} Process exit code: 1 when any repo failed.
 */
function runDiscoverCleanup(options, activeCwd) {
  const { discoverReposWithWorktrees, reportOrphans } = require('./discover-repos');
  const { cleanupSchedule, pressurePaths } = require('./cleanup-timer');
  const roots = options.roots.length > 0 ? options.roots : [require('node:os').homedir()];
  const scheduleFor = (repo, orphanOnly = false) =>
    cleanupSchedule(options.apply, process.env, Date.now(), [repo], options.maxDepth, orphanOnly);
  const dryRun = !options.apply;
  const args = buildPruneArgs({
    ...options,
    dryRun,
    includeMergedLinkedWorktrees: true,
    keepRemote: true,
  });
  const scheduled = options.apply && process.env.GUARDEX_CLEANUP_TIMER === '1';
  if (scheduled) args.push('--preserve-open-prs');

  /** @type {string[]} */
  const failed = [];
  let orphanOnly = 0;
  const repos = discoverReposWithWorktrees(roots, {
    maxDepth: options.maxDepth,
    onRepo: (repo, hasWorktrees) => {
      if (hasWorktrees) return;
      const schedule = scheduleFor(repo, true);
      if (schedule.extra) return;
      orphanOnly++;
      try {
        reportOrphans(repo);
        schedule.complete();
      } catch (error) {
        console.error(`[${SHORT_TOOL_NAME} cleanup --discover] ${repo}: ${error.message}`);
        failed.push(repo);
      }
    },
  });
  console.log(
    `[${SHORT_TOOL_NAME} cleanup --discover] ${repos.length} repo(s) with linked worktrees under ${roots.join(', ')}` +
      `${dryRun ? ' (dry run)' : ''}; ${scheduled ? 'default ' : ''}idle >= ${options.idleMinutes} min` +
      (scheduled ? '; disk pressure: 15 or 1 min for exact merged PR heads if shorter' : '') +
      ', merged lanes only, remote branches kept.'
  );

  for (const repo of repos) {
    const schedule = scheduleFor(repo);
    const reportSchedule = scheduleFor(repo, true);
    let reportFailed = false;
    try {
      if (!reportSchedule.extra) {
        reportOrphans(repo);
        reportSchedule.complete();
      }
    } catch (error) {
      console.error(`[${SHORT_TOOL_NAME} cleanup --discover] ${repo}: ${error.message}`);
      reportFailed = true;
      failed.push(repo);
    }
    let status = 1;
    try {
      const listing = schedule.scheduled
        ? gitRun(repo, ['worktree', 'list', '--porcelain', '-z'])
        : null;
      const { low, critical } = pressurePaths(listing?.status === 0 ? listing.stdout : '');
      if (schedule.pressureOnly && !low && !critical) continue;
      console.log(`\n── ${repo}`);
      status = runPackageAsset('worktreePrune', args, {
        cwd: repo,
        stdio: 'inherit',
        env: {
          GUARDEX_PRUNE_ACTIVE_CWD: activeCwd,
          GUARDEX_PRUNE_DISCOVER: '1',
          GUARDEX_PRUNE_PRESSURE_ONLY: schedule.pressureOnly ? '1' : '0',
          GUARDEX_PRUNE_LOW: low,
          GUARDEX_PRUNE_CRITICAL: critical,
        },
      }).status;
    } catch (error) {
      console.error(`[${SHORT_TOOL_NAME} cleanup --discover] ${repo}: ${error.message}`);
    }
    if (status === 0) schedule.complete();
    else if (!reportFailed) failed.push(repo);
  }

  console.log(
    `\n[${SHORT_TOOL_NAME} cleanup --discover] Summary: repos=${repos.length + orphanOnly}, failed=${failed.length}${dryRun ? ', dry run' : ''}`
  );
  for (const repo of failed) console.log(`  failed: ${repo}`);
  if (dryRun && repos.length > 0) {
    console.log(`Nothing was removed. Run \`${SHORT_TOOL_NAME} cleanup --discover --apply\` (same roots) to prune.`);
  }
  return failed.length > 0 ? 1 : 0;
}

/**
 * Run the worktree-prune sweep with options parsed from `rawArgs`. In watch
 * mode loops until stopped (or until `--once`), printing the cycle header and
 * delegating each cycle to the `worktreePrune` package asset.  Failed cycles
 * are logged and the loop continues with exponential backoff; after
 * `--max-failures` consecutive failures the watcher exits non-zero.
 *
 * @param {ReadonlyArray<string>} rawArgs CLI argv slice for the cleanup command.
 * @returns {void}
 * @throws {Error} When the watch sleep subprocess itself fails (not the prune cycle).
 */
function cleanup(rawArgs) {
  if (rawArgs.some((arg) => arg === '--help' || arg === '-h') || (rawArgs.length === 1 && rawArgs[0] === 'help')) {
    console.log(`USAGE: ${SHORT_TOOL_NAME} cleanup [options]

Prune merged or stale agent branches and worktrees.

OPTIONS
  --target <path>          Target repository (default: current directory)
  --base <branch>          Base branch used to determine merged branches
  --branch <agent/*>       Limit cleanup to one agent branch
  --dry-run                Preview cleanup actions and estimated sizes in KiB
  --deps-only              Preview idle worktree node_modules (requires --dry-run)
  --force-dirty            Allow cleanup of dirty worktrees
  --keep-remote            Keep remote branches (agent/* and merged-PR branches of any name)
  --prune-clean-worktrees  Explicitly prune clean, unmerged agent worktrees
  --keep-clean-worktrees   Preserve clean, unmerged agent worktrees (default)
  --include-clean-linked-worktrees
                           Also prune clean linked worktrees outside managed agent directories
  --include-merged-linked-worktrees
                           Also prune linked worktrees outside managed agent directories,
                           but only merged agent lanes (what the cleanup bot uses)
  --include-pr-merged      Treat branches from merged PRs as merged (default; needs gh)
  --no-include-pr-merged   Judge merged by git ancestry only (misses squash merges)
  --idle-minutes <n>       Only consider worktrees idle for at least n minutes
  --watch                  Repeat cleanup cycles (defaults idle threshold to 60)
  --interval <seconds>     Watch interval in seconds (minimum: 5; default: 60)
  --once                   Run one cleanup cycle when used with --watch
  --max-failures <n>       Exit watch non-zero after n consecutive failures
                           (default: 10; also env GUARDEX_CLEANUP_WATCH_MAX_FAILURES)
  --max-branches <n>       Limit branches processed per cycle
  --discover               Find every repo with linked worktrees under the roots and
                           clean each (merged lanes idle >= 60 min; dry run unless --apply;
                           remote branches are never deleted in this mode)
  --root <dir>             Root to search with --discover (repeatable; default: \$HOME)
  --max-depth <n>          Directory depth searched below each root (default: 6)
  --apply                  With --discover, actually prune (default is a dry run)
  --install-timer          Install a systemd user timer that runs \`cleanup --discover --apply\`
                           hourly plus 15-minute checks (<30/10 GB: exact merged
                           agent PRs idle 15/1 min); --root limits scope (default: \$HOME)
  --uninstall-timer        Disable and remove that timer
  -h, --help               Show this help`);
    process.exitCode = 0;
    return;
  }

  if (require('./cleanup-timer').cleanupTimerCommand(rawArgs)) {
    process.exitCode = 0;
    return;
  }

  const activeCwd = process.cwd();
  if (rawArgs.includes('--deps-only')) {
    for (let i = 0; i < rawArgs.length; i += 1) {
      const flag = rawArgs[i];
      if (flag === '--target' || flag === '--branch') i += 1;
      else if (flag !== '--deps-only' && flag !== '--dry-run') {
        throw new Error(`${flag} is not supported with --deps-only`);
      }
    }
    const { target, branch, dryRun } = parseCleanupArgs(
      rawArgs.filter((arg) => arg !== '--deps-only')
    );
    if (!dryRun) throw new Error('--deps-only requires --dry-run');
    require('./post-branch-finish-cleanup').previewDependencyCleanup(target, branch);
    process.exitCode = 0;
    return;
  }
  const options = parseCleanupArgs(rawArgs);
  if (options.discover) {
    process.exitCode = runDiscoverCleanup(options, activeCwd);
    return;
  }
  const repoRoot = resolveRepoRoot(options.target);
  const args = buildPruneArgs(options);

  const runCleanupCycle = () => {
    const runResult = runPackageAsset('worktreePrune', args, {
      cwd: repoRoot,
      stdio: 'inherit',
      env: { GUARDEX_PRUNE_ACTIVE_CWD: activeCwd },
    });
    if (runResult.status !== 0) {
      throw new Error('Cleanup command failed');
    }
  };

  if (options.watch) {
    process.exitCode = runCleanupWatchLoop(runCleanupCycle, {
      intervalSeconds: options.intervalSeconds,
      maxFailures: options.maxFailures,
      idleMinutes: options.idleMinutes,
      maxBranches: options.maxBranches,
      repoRoot,
      once: options.once,
    });
    return;
  }

  runCleanupCycle();
  process.exitCode = 0;
}

/**
 * Dispatch to the `branchMerge` package asset with options parsed from
 * `rawArgs`. Pipes stdout/stderr through to the parent process.
 *
 * @param {ReadonlyArray<string>} rawArgs CLI argv slice for the merge command.
 * @returns {void}
 * @throws {Error} When the merge subprocess exits non-zero.
 */
function merge(rawArgs) {
  const options = parseMergeArgs(rawArgs);
  const repoRoot = resolveRepoRoot(options.target);

  const args = [];
  if (options.base) {
    args.push('--base', options.base);
  }
  if (options.into) {
    args.push('--into', options.into);
  }
  if (options.task) {
    args.push('--task', options.task);
  }
  if (options.agent) {
    args.push('--agent', options.agent);
  }
  for (const branch of options.branches) {
    args.push('--branch', branch);
  }

  const mergeResult = runPackageAsset('branchMerge', args, { cwd: repoRoot, stdio: 'pipe' });
  if (mergeResult.stdout) {
    process.stdout.write(mergeResult.stdout);
  }
  if (mergeResult.stderr) {
    process.stderr.write(mergeResult.stderr);
  }
  if (mergeResult.status !== 0) {
    throw new Error(`merge command failed with status ${mergeResult.status}`);
  }

  process.exitCode = 0;
}

/**
 * Drive the finish flow across one or many agent branches: discover
 * candidates, auto-commit dirty worktrees, optionally advance submodules,
 * and invoke `agent-branch-finish` for each branch. Aggregates per-branch
 * outcomes and prints a single summary line at the end.
 *
 * @param {ReadonlyArray<string>} rawArgs CLI argv slice for the finish command.
 * @param {Partial<FinishOptions>} [defaults] Defaults merged before CLI overrides.
 * @returns {void}
 * @throws {Error} When `--branch` references an unknown ref, or when any branch fails to finish (after the loop completes).
 */
/**
 * Decide whether a finish run should sweep merged-but-stranded worktree dirs
 * after the per-lane loop. Only for bulk `--all`, never on a dry run, only when
 * every lane succeeded (failed === 0), and honoring the --no-sweep-orphans
 * opt-out. Pure so the guard can be tested without the gh/PR finish flow.
 *
 * @param {{all?: boolean, sweepOrphans?: boolean, dryRun?: boolean}} options
 * @param {number} failed Count of lanes that failed to finish.
 * @returns {boolean}
 */
function shouldSweepOrphans(options, failed) {
  return Boolean(options.all && options.sweepOrphans && !options.dryRun && failed === 0);
}

function finish(rawArgs, defaults = {}) {
  if (rawArgs[0] === 'events') return require('./events').finishEvents(rawArgs.slice(1));
  const activeCwd = process.cwd();
  const options = parseFinishArgs(rawArgs, defaults);
  if (options.gateReview && options.mergeMode !== 'pr') {
    throw new Error('--gate-review requires a PR finish; direct/local modes are incompatible.');
  }
  const repoRoot = resolveRepoRoot(options.target);

  const worktreeEntries = listAgentWorktrees(repoRoot);
  const worktreeByBranch = new Map(worktreeEntries.map((entry) => [entry.branch, entry.worktreePath]));

  let candidateBranches = [];
  if (options.branch) {
    if (!branchExists(repoRoot, options.branch)) {
      throw new Error(`Local branch not found: ${options.branch}`);
    }
    candidateBranches = [options.branch];
  } else {
    candidateBranches = uniquePreserveOrder([
      ...listLocalAgentBranchesForFinish(repoRoot),
      ...worktreeEntries.map((entry) => entry.branch),
    ]);
  }

  const candidates = [];
  for (const branch of candidateBranches) {
    const worktreePath = worktreeByBranch.get(branch) || '';
    const baseBranch = resolveFinishBaseBranch(repoRoot, branch, options.base);
    const hasChanges = worktreePath ? worktreeHasLocalChanges(worktreePath) : false;
    const alreadyMerged = branchMergedIntoBase(repoRoot, branch, baseBranch);
    if (options.all || options.branch || hasChanges || !alreadyMerged) {
      candidates.push({
        branch,
        baseBranch,
        worktreePath,
        hasChanges,
        alreadyMerged,
      });
    }
  }

  if (candidates.length === 0) {
    console.log(`[${TOOL_NAME}] No pending agent branches to finish.`);
    process.exitCode = 0;
    return;
  }

  let succeeded = 0;
  let failed = 0;
  let autoCommitted = 0;
  const terse = isTerseMode() || options.agentQuiet;

  for (const candidate of candidates) {
    const { branch, baseBranch, worktreePath } = candidate;
    const progress = createFinishProgress({
      repoRoot,
      branch,
      baseBranch,
      persistEvents: !options.dryRun,
      quiet: options.agentQuiet,
    });
    // In terse mode, defer the "Finishing X -> Y" line until we know whether
    // we also need to announce an auto-commit, then emit a single combined
    // line per branch. Keep branch + base + worktree path so agents still see
    // the load-bearing literals.
    if (!terse) {
      console.log(
        `[${TOOL_NAME}] Finishing '${branch}' -> '${baseBranch}'${worktreePath ? ` (${worktreePath})` : ''}...`,
      );
    }

    try {
      progress.start('prepare', worktreePath ? 'checking worktree and pending changes' : 'checking branch');
      let commitState = { changed: false, committed: false };
      if (worktreePath) {
        commitState = progress.trackFailure(() => autoCommitWorktreeForFinish(repoRoot, worktreePath, branch, options));
      }

      if (terse) {
        const suffix = commitState.committed
          ? ' [auto-committed]'
          : (commitState.changed && commitState.dryRun ? ' [dry-run: would auto-commit]' : '');
        if (!options.agentQuiet) {
          console.log(
            `[${TOOL_NAME}] Finishing '${branch}' -> '${baseBranch}'${worktreePath ? ` (${worktreePath})` : ''}${suffix}`,
          );
        }
        if (commitState.committed) {
          autoCommitted += 1;
        }
      } else if (commitState.committed) {
        autoCommitted += 1;
        console.log(`[${TOOL_NAME}] Auto-committed '${branch}' before finish.`);
      } else if (commitState.changed && commitState.dryRun) {
        console.log(`[${TOOL_NAME}] [dry-run] Would auto-commit pending changes on '${branch}'.`);
      }
      progress.complete(
        'prepare',
        commitState.committed
          ? 'pending changes auto-committed'
          : (commitState.changed && commitState.dryRun ? 'would auto-commit pending changes' : 'branch ready'),
      );

      if (options.advanceSubmodules && worktreePath) {
        const gitmodulesPath = path.join(worktreePath, '.gitmodules');
        if (fs.existsSync(gitmodulesPath)) {
          if (options.dryRun) {
            const preview = submoduleModule.advance({
              target: worktreePath,
              push: false,
              commit: false,
              dryRun: true,
            });
            console.log(`[${TOOL_NAME}] [dry-run] Would advance submodules for '${branch}':`);
            submoduleModule.printAdvanceResult(preview);
          } else {
            const advanceResult = submoduleModule.advance({
              target: worktreePath,
              push: false,
              commit: true,
              dryRun: false,
            });
            submoduleModule.printAdvanceResult(advanceResult);
          }
        } else {
          console.log(`[${TOOL_NAME}] --advance-submodules ignored: '${branch}' has no .gitmodules.`);
        }
      }

      const finishArgs = [
        '--branch',
        branch,
        '--base',
        baseBranch,
        options.waitForMerge ? '--wait-for-merge' : '--no-wait-for-merge',
        options.cleanup ? '--cleanup' : '--no-cleanup',
      ];
      if (options.mergeMode === 'pr') {
        finishArgs.push('--via-pr');
        if (options.holdPr) finishArgs.push('--no-auto-promote');
      } else if (options.mergeMode === 'direct') {
        finishArgs.push('--direct-only');
      } else {
        finishArgs.push('--mode', 'auto');
      }
      if (options.keepRemote) {
        finishArgs.push('--keep-remote-branch');
      }
      if (options.noContext) {
        finishArgs.push('--no-context');
      }
      finishArgs.push(options.parentGitlinkCommit ? '--parent-gitlink-commit' : '--no-parent-gitlink-commit');

      if (options.dryRun) {
        progress.skip('preflight', 'dry run');
        progress.skip('pr', 'dry run');
        progress.skip('review', 'dry run');
        progress.skip('autofix', 'dry run');
        progress.skip('ci', 'dry run');
        progress.skip('merge', 'dry run');
        progress.skip('cleanup', 'dry run');
        console.log(`[${TOOL_NAME}] [dry-run] Would run: gx branch finish ${finishArgs.join(' ')}`);
        succeeded += 1;
        continue;
      }

      // Preflight: typecheck + lint touched workspace packages before opening
      // a PR. Only enforced for PR-mode finishes; bypass with --skip-preflight.
      if (options.mergeMode === 'pr' && !options.skipPreflight) {
        progress.start('preflight', 'running targeted local verification');
        const preflight = runPreflight(repoRoot, worktreePath, branch, baseBranch, {
          verbose: !terse,
        });
        if (!options.agentQuiet) console.log(`[${TOOL_NAME}] ${summarizePreflight(preflight)}`);
        if (preflight.status === 'failed') {
          progress.fail('preflight', `${preflight.failures.length} script(s) failed`);
          for (const f of preflight.failures) {
            console.error(`[${TOOL_NAME}] preflight failure: ${f.label} (exit ${f.status})`);
            if (f.stderr && f.stderr.trim()) {
              console.error(f.stderr.trim());
            } else if (f.stdout && f.stdout.trim()) {
              console.error(f.stdout.trim());
            }
          }
          throw new Error(
            `preflight failed for ${preflight.failures.length} script(s). Fix the failures or rerun with --skip-preflight to bypass.`,
          );
        }
        progress.complete('preflight', preflight.status);
      } else {
        progress.skip(
          'preflight',
          options.skipPreflight ? 'disabled by flag' : 'not a PR finish',
        );
      }

      // Opt-in merge gate (--gate-review / gx ship): enforce a clean AI review +
      // green CI + GitHub-mergeable verdict BEFORE the shell merge runs. Throws on
      // failure, which the catch below turns into a finish failure (no merge).
      let gateResult;
      if (shouldSkipBranchPreflight(options)) {
        finishArgs.push('--no-preflight');
      }
      if (options.mergeMode === 'pr' && options.gateReview) {
        gateResult = progress.trackFailure(() => runReviewGate({
          repoRoot, worktreePath, branch, baseBranch, options, progress,
          preflight: branchPreflightDuringCi(repoRoot, finishArgs, {
            activeCwd, agentQuiet: options.agentQuiet, progress,
          }),
        }));
      } else {
        progress.skip('review', 'review gate disabled');
        progress.skip('autofix', 'review gate disabled');
        progress.skip('ci', 'review gate disabled; repository policy controls merge readiness');
      }

      // Streamed, not piped: the script can sit for minutes waiting on the PR
      // merge, and buffering means the operator sees nothing until it exits —
      // and sees NOTHING AT ALL if the process is killed while waiting, since
      // the buffer dies with it. Streaming cannot interleave two branches'
      // output, because lanes run sequentially here.
      //
      // The exception is `gx agents finish --json`, which reads this script's
      // output through a process.stdout.write patch to recover the merged-PR
      // URL — a child on 'inherit' writes past that patch. assetStdio owns that
      // decision for every caller, so this path and invokePackageAsset cannot
      // drift apart.
      const cleanup = options.cleanup ? require('./post-branch-finish-cleanup') : null;
      const cleanupPlan = cleanup?.prepareActiveWorktreeCleanup(repoRoot, worktreePath, activeCwd);
      const finishResult = runPackageAsset('branchFinish', finishArgs, {
        cwd: repoRoot,
        stdio: options.agentQuiet ? 'pipe' : assetStdio('branchFinish'),
        env: {
          GUARDEX_FINISH_ACTIVE_CWD: activeCwd,
          GUARDEX_FINISH_CHECKLIST: '1',
          GUARDEX_FINISH_GATE_DONE: options.gateReview ? '1' : '0',
          GUARDEX_FINISH_PREFLIGHT_ONLY: '0',
          GUARDEX_FINISH_REVIEWED_HEAD: gateResult?.reviewedHeadSha || '',
          GUARDEX_FINISH_REVIEWED_BASE: gateResult?.reviewedBaseSha || '',
          GUARDEX_FINISH_REQUIRE_PREFLIGHT: gateResult?.requiresLocalPreflight ? '1' : '0',
          ...progress.eventEnv,
        },
      });
      if (options.agentQuiet) {
        const summary = summarizeFinishRun({
          eventFile: progress.eventEnv.GUARDEX_FINISH_EVENT_FILE,
          branch,
          baseBranch,
          stdout: finishResult.stdout,
          stderr: finishResult.stderr,
          status: finishResult.status,
        });
        process.stdout.write(`[gx:finish] ${JSON.stringify(summary)}\n`);
      } else {
        // Null under 'inherit'; kept so an explicit pipe still prints.
        if (finishResult.stdout) process.stdout.write(finishResult.stdout);
        if (finishResult.stderr) process.stderr.write(finishResult.stderr);
      }
      if (finishResult.status === 3) {
        throw Object.assign(new Error(`every commit of '${branch}' is already in '${baseBranch}'`), { code: 'already-landed' });
      }
      if (finishResult.status !== 0) {
        throw new Error(`agent-branch-finish exited with status (${finishResult.status}); re-run: gx branch finish --branch "${branch}"`);
      }
      if (cleanupPlan) {
        // Only a completed finish that detached this checkout can queue removal.
        cleanup.scheduleFinishedDetachedWorktreeCleanup(cleanupPlan, { quiet: options.agentQuiet });
      }

      succeeded += 1;
    } catch (error) {
      // In a sweep a landed lane is nothing to do, not a failure that stops the orphan cleanup.
      if (options.all && error.code === 'already-landed') {
        if (!options.agentQuiet) console.log(`[${TOOL_NAME}] Skipped '${branch}': ${error.message}`);
        succeeded += 1;
        continue;
      }
      failed += 1;
      console.error(`[${TOOL_NAME}] Finish failed for '${branch}': ${error.message}`);
      if (options.failFast) {
        break;
      }
    }
  }

  if (options.agentQuiet) {
    process.stdout.write(`[gx:finish] ${JSON.stringify({
      total: candidates.length,
      success: succeeded,
      failed,
      autoCommitted,
    })}\n`);
  } else {
    console.log(
      `[${TOOL_NAME}] Finish summary: total=${candidates.length}, success=${succeeded}, failed=${failed}, autoCommitted=${autoCommitted}`,
    );
  }

  // Bulk `--all` finish self-cleans: sweep merged-but-stranded worktree dirs
  // whose branch was merged out-of-band and never reaped (the post-merge
  // "retained for now" gap in agent-branch-finish.sh). Only when every lane
  // succeeded, never on a dry run, and opt-out via --no-sweep-orphans. The
  // sweep is best-effort: a failure warns but does not fail the finish.
  if (shouldSweepOrphans(options, failed)) {
    const baseForSweep = options.base || candidates[0].baseBranch;
    const sweepArgs = ['--include-pr-merged', '--delete-branches'];
    if (baseForSweep) {
      sweepArgs.push('--base', baseForSweep);
    }
    if (!options.agentQuiet) console.log(`[${TOOL_NAME}] Sweeping merged-but-stranded worktrees...`);
    const sweep = runPackageAsset('worktreePrune', sweepArgs, {
      cwd: repoRoot,
      stdio: options.agentQuiet ? 'pipe' : 'inherit',
      env: { GUARDEX_PRUNE_ACTIVE_CWD: activeCwd },
    });
    if (sweep.status !== 0) {
      console.error(`[${TOOL_NAME}] Warning: orphan sweep failed (non-fatal).`);
    }
  }

  if (failed > 0) {
    throw new Error('finish command failed for one or more agent branches');
  }

  process.exitCode = 0;
}

/**
 * Restore the lock-registry backup after a sync, merging any concurrent
 * claims that arrived during the operation instead of overwriting them.
 *
 * Attempts to hold the same cross-worktree OS advisory lock the Python
 * claims tool uses (`<common-git-dir>/agent-file-locks.lock`, via
 * `with-claims-lock.py`) so the read → merge → rename window is serialised
 * against concurrent `gx locks claim` calls. Falls back to a lock-free merge
 * when python3 or the helper script is unavailable.
 *
 * Merge rule (current-first):
 *   1. Start with the current on-disk state as the base, which preserves:
 *      - concurrent claims added by other agents during the sync, and
 *      - intentional releases (entries absent from current were removed
 *        while the lock file was reset, and must not be re-introduced).
 *   2. Add backup-only entries (those in backup but absent from current)
 *      so original pre-sync claims by other agents survive the reset.
 *   3. Drop current-only entries that belong to `syncBranch`, the branch
 *      performing the sync. These are ghost claims left by a failed prior
 *      commit/finish step and must not be re-introduced.
 *
 * @param {string} repoRoot    Working-tree root of the repository.
 * @param {string} lockPath    Absolute path to `.omx/state/agent-file-locks.json`.
 * @param {string} backup      Raw JSON text saved before the sync began.
 * @param {string} [syncBranch] The agent branch performing the sync. When
 *   provided, current-only entries whose `branch` field matches are dropped
 *   (ghost-claim prevention). Omit when the caller does not know the branch.
 */
function restoreLockBackupSafe(repoRoot, lockPath, backup, syncBranch) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  // Resolve the common .git dir so we can find the cross-worktree flock path
  // (the same mutex scripts/agent-file-locks.py uses via cross_worktree_lock).
  const commonResult = gitRun(repoRoot, ['rev-parse', '--git-common-dir'], { allowFailure: true });
  const flockPath =
    commonResult.status === 0
      ? path.resolve(repoRoot, String(commonResult.stdout || '').trim(), 'agent-file-locks.lock')
      : null;

  const withLockScript = path.join(__dirname, 'with-claims-lock.py');

  if (flockPath && fs.existsSync(withLockScript)) {
    // Write the backup to a temp file so the inline Node script can read it
    // instead of receiving it as a command-line argument. Embedding it in the
    // argument would fail with E2BIG once the registry exceeds ~128 KiB on Linux.
    const backupTmpPath = `${lockPath}.${process.pid}.backup.tmp`;
    fs.writeFileSync(backupTmpPath, backup, 'utf8');

    // Compact inline Node script executed under the OS flock.
    // Applies a current-first merge: starts with current on-disk state
    // (preserves concurrent claims and intentional releases), adds backup-only
    // entries (pre-sync claims by other agents), and drops current-only entries
    // that belong to syncBranch (ghost claims from a failed prior step).
    // Uses Object.create(null) to avoid prototype-property false positives on
    // filenames like "constructor". Writes via temp+rename for atomicity.
    const mergeScript = [
      'var fs=require("fs"),p=require("path");',
      `var lp=${JSON.stringify(lockPath)},bkp=${JSON.stringify(backupTmpPath)},sb=${JSON.stringify(syncBranch || '')};`,
      'var b={},c={};',
      'b=JSON.parse(fs.readFileSync(bkp,"utf8"));',
      'try{fs.unlinkSync(bkp);}catch(e){}',
      'try{c=JSON.parse(fs.readFileSync(lp,"utf8"));}catch(e){if(e.code!=="ENOENT")throw e;}',
      'var bl=b.locks||{},cl=c.locks||{};',
      'var ml=Object.create(null);',
      // Step 1: start with current state, dropping current-only ghost claims
      // (entries in current but NOT in backup that belong to syncBranch).
      'Object.keys(cl).forEach(function(k){',
      '  var e=cl[k];',
      '  if(sb&&e&&e.branch===sb&&!Object.prototype.hasOwnProperty.call(bl,k))return;',
      '  ml[k]=e;',
      '});',
      // Step 2: add backup-only entries (pre-sync claims not yet in current).
      'Object.keys(bl).forEach(function(k){',
      '  if(!Object.prototype.hasOwnProperty.call(ml,k))ml[k]=bl[k];',
      '});',
      'var out=JSON.stringify(Object.assign({},b,{locks:ml}),null,2)+"\\n";',
      'var tmp=lp+".tmp";',
      'fs.mkdirSync(p.dirname(lp),{recursive:true});',
      'fs.writeFileSync(tmp,out,"utf8");',
      'fs.renameSync(tmp,lp);',
    ].join('');

    let result;
    try {
      result = run('python3', [withLockScript, flockPath, process.execPath, '-e', mergeScript], {
        cwd: repoRoot,
      });
    } finally {
      // Clean up the backup temp file if python3 did not (e.g. it crashed
      // before the inline script ran). Ignore ENOENT — the script removed it.
      try {
        fs.unlinkSync(backupTmpPath);
      } catch (_) {}
    }
    if (result.status === 0) return;
    // Distinguish: if python3 could not be spawned at all (e.g. not installed,
    // result.error is ENOENT), treat it as unavailable and fall through to the
    // lock-free merge below — the mutex was never acquired so no claims are at
    // risk. Only throw when python3 was spawned successfully but exited non-zero,
    // which means the flock may still be held.
    if (!result.error) {
      throw new Error(
        `Lock-registry restore failed while acquiring or holding the claims lock (status ${result.status})`
      );
    }
    // python3 spawn failed — fall through to lock-free fallback
  }

  // Fallback: merge without flock. Only reached when python3 or the helper
  // script is unavailable (flockPath resolved but withLockScript absent, no
  // common .git dir, or python3 could not be spawned). Best-effort — no mutex
  // protection — but still preserves new entries instead of silently
  // overwriting them. Applies the same current-first merge as the flock path.
  // Uses Object.create(null) so filenames like "constructor" / "toString"
  // cannot match inherited properties. Per-process unique temp name prevents
  // two concurrent fallback restores from clobbering each other's temp file.
  let merged;
  try {
    const backupState = JSON.parse(backup);
    const backupLocks = backupState.locks || {};
    let currentState = {};
    try {
      currentState = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    } catch (_) {}
    const currentLocks = currentState.locks || {};
    const mergedLocks = Object.create(null);
    // Step 1: start with current state, dropping current-only ghost claims
    // (entries in current but NOT in backup that belong to syncBranch).
    for (const [k, v] of Object.entries(currentLocks)) {
      if (
        syncBranch &&
        v &&
        v.branch === syncBranch &&
        !Object.prototype.hasOwnProperty.call(backupLocks, k)
      ) {
        continue; // ghost claim — skip
      }
      mergedLocks[k] = v;
    }
    // Step 2: add backup-only entries (pre-sync claims not yet in current).
    for (const [k, v] of Object.entries(backupLocks)) {
      if (!Object.prototype.hasOwnProperty.call(mergedLocks, k)) mergedLocks[k] = v;
    }
    merged = JSON.stringify({ ...backupState, locks: { ...mergedLocks } }, null, 2) + '\n';
  } catch (_) {
    merged = backup; // raw fallback when backup is not valid JSON
  }
  const tmpPath = `${lockPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, merged, 'utf8');
  fs.renameSync(tmpPath, lockPath);
}

/**
 * Sync the current (or all) agent branches against the configured base
 * branch using either rebase or merge. Supports `--check`, `--dry-run`,
 * `--json`, and `--all-agent-branches` modes. Temporarily resets the lock
 * registry around the sync operation when it is dirty so it does not block
 * the rebase/merge, then restores the saved contents.
 *
 * @param {ReadonlyArray<string>} rawArgs CLI argv slice for the sync command.
 * @returns {void}
 * @throws {Error} When the working tree is dirty (without `--allow-dirty`), the lock reset fails, or the underlying rebase/merge fails.
 */
function sync(rawArgs) {
  const options = parseSyncArgs(rawArgs);
  const repoRoot = resolveRepoRoot(options.target);
  const baseBranch = resolveBaseBranch(repoRoot, options.base);
  const strategy = resolveSyncStrategy(repoRoot, options.strategy);
  const baseRef = `origin/${baseBranch}`;

  ensureOriginBaseRef(repoRoot, baseBranch);

  if (options.allAgentBranches) {
    const refs = gitRun(repoRoot, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/agent/*'], { allowFailure: true });
    if (refs.status !== 0) {
      throw new Error('Unable to list local agent branches');
    }
    const branches = (refs.stdout || '').split('\n').map((item) => item.trim()).filter(Boolean);
    const rows = branches.map((branch) => {
      const counts = aheadBehind(repoRoot, branch, baseRef);
      return {
        branch,
        base: baseRef,
        ahead: counts.ahead,
        behind: counts.behind,
        syncRequired: counts.behind > 0,
      };
    });

    if (options.json) {
      process.stdout.write(`${JSON.stringify({
        repoRoot,
        base: baseRef,
        branchCount: rows.length,
        rows,
      }, null, 2)}\n`);
    } else {
      console.log(`[${TOOL_NAME}] Sync report target: ${repoRoot}`);
      console.log(`[${TOOL_NAME}] Base: ${baseRef}`);
      if (rows.length === 0) {
        console.log(`[${TOOL_NAME}] No local agent branches found.`);
      } else {
        for (const row of rows) {
          console.log(`  - ${row.branch} | ahead ${row.ahead} | behind ${row.behind} | syncRequired=${row.syncRequired}`);
        }
      }
    }

    const hasBehind = rows.some((row) => row.behind > 0);
    process.exitCode = options.check && hasBehind ? 1 : 0;
    return;
  }

  const branch = currentBranchName(repoRoot);
  if (!options.allowNonAgent && !branch.startsWith('agent/')) {
    throw new Error(`sync is limited to agent/* branches by default (current: ${branch}). Use --allow-non-agent to override.`);
  }

  const dirty = workingTreeIsDirty(repoRoot);
  if (!options.check && !options.allowDirty && dirty) {
    throw new Error('Sync blocked: working tree is not clean. Commit or stash changes first, or pass --allow-dirty.');
  }

  const before = aheadBehind(repoRoot, branch, baseRef);

  const payload = {
    repoRoot,
    branch,
    base: baseRef,
    strategy,
    dirty,
    aheadBefore: before.ahead,
    behindBefore: before.behind,
    syncRequired: before.behind > 0,
    status: 'checked',
  };

  if (options.check) {
    if (options.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      console.log(`[${TOOL_NAME}] Sync check target: ${repoRoot}`);
      console.log(`[${TOOL_NAME}] Branch: ${branch}`);
      console.log(`[${TOOL_NAME}] Base: ${baseRef}`);
      console.log(`[${TOOL_NAME}] Ahead: ${before.ahead}`);
      console.log(`[${TOOL_NAME}] Behind: ${before.behind}`);
      console.log(`[${TOOL_NAME}] Sync required: ${before.behind > 0 ? 'yes' : 'no'}`);
    }
    process.exitCode = before.behind > 0 ? 1 : 0;
    return;
  }

  if (before.behind === 0) {
    const result = { ...payload, status: 'no-op', aheadAfter: before.ahead, behindAfter: before.behind };
    if (options.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      console.log(`[${TOOL_NAME}] Branch '${branch}' is already up to date with ${baseRef}.`);
    }
    process.exitCode = 0;
    return;
  }

  if (options.dryRun) {
    const result = { ...payload, status: 'dry-run' };
    if (options.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      console.log(`[${TOOL_NAME}] Dry run: would sync '${branch}' onto ${baseRef} via ${strategy}.`);
    }
    process.exitCode = 0;
    return;
  }

  const lockPath = path.join(repoRoot, LOCK_FILE_RELATIVE);
  const lockState = lockRegistryStatus(repoRoot);
  let lockBackup = null;
  if (lockState.dirty && fs.existsSync(lockPath)) {
    lockBackup = fs.readFileSync(lockPath, 'utf8');
  }

  if (lockState.dirty) {
    if (lockState.untracked) {
      fs.rmSync(lockPath, { force: true });
    } else {
      const resetLock = gitRun(repoRoot, ['checkout', '--', LOCK_FILE_RELATIVE], { allowFailure: true });
      if (resetLock.status !== 0) {
        throw new Error(`Unable to temporarily reset ${LOCK_FILE_RELATIVE} before sync`);
      }
    }
  }

  try {
    syncOperation(repoRoot, strategy, baseRef, options.ffOnly);
  } finally {
    if (lockBackup !== null) {
      restoreLockBackupSafe(repoRoot, lockPath, lockBackup, branch);
    }
  }
  const after = aheadBehind(repoRoot, branch, baseRef);
  const result = {
    ...payload,
    status: 'success',
    aheadAfter: after.ahead,
    behindAfter: after.behind,
  };

  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log(`[${TOOL_NAME}] Sync target: ${repoRoot}`);
    console.log(`[${TOOL_NAME}] Branch: ${branch}`);
    console.log(`[${TOOL_NAME}] Base: ${baseRef}`);
    console.log(`[${TOOL_NAME}] Strategy: ${strategy}`);
    console.log(`[${TOOL_NAME}] Behind before sync: ${before.behind}`);
    console.log(`[${TOOL_NAME}] Result: success (behind now: ${after.behind})`);
  }

  process.exitCode = 0;
}

module.exports = {
  cleanup,
  merge,
  finish,
  sync,
  autoCommitWorktreeForFinish,
  shouldSweepOrphans,
  shouldSkipBranchPreflight,
  restoreLockBackupSafe,
  runCleanupWatchLoop,
};
