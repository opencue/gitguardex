const {
  test,
  assert,
  fs,
  os,
  path,
  cp,
  cliPath,
  cliVersion,
  canSpawnChildProcesses,
  spawnUnavailableReason,
  createGuardexHomeDir,
  withGuardexHome,
  runNode,
  runNodeWithEnv,
  runBranchStart,
  runBranchFinish,
  runWorktreePrune,
  runLockTool,
  runInternalShell,
  runCodexAgent,
  runReviewBot,
  runPlanInit,
  runChangeInit,
  stripAgentSessionEnv,
  runCmd,
  runHumanCmd,
  assertZeroCopyManagedGitignore,
  createFakeBin,
  createFakeNpmScript,
  createFakeOpenSpecScript,
  createFakeNpxScript,
  createFakeScorecardScript,
  createFakeCodexAuthScript,
  createFakeGhScript,
  createFakeDockerScript,
  fakeReviewBotDaemonScript,
  initRepo,
  initRepoOnBranch,
  createGuardexCompanionHome,
  configureGitIdentity,
  seedCommit,
  seedReleasePackageManifest,
  commitAll,
  attachOriginRemote,
  attachOriginRemoteForBranch,
  createBootstrappedRepo,
  prepareDoctorAutoFinishReadyBranch,
  commitFile,
  aheadBehindCounts,
  escapeRegexLiteral,
  extractCreatedBranch,
  extractCreatedWorktree,
  extractOpenSpecPlanSlug,
  extractOpenSpecChangeSlug,
  expectedMasterplanPlanSlug,
  extractHookCommands,
  isPidAlive,
  waitForPidExit,
  sanitizeSlug,
  defineSpawnSuite,
} = require('./helpers/install-test-helpers');
const { EventEmitter } = require('node:events');
const { createEventStream } = require('../package/gitguardex/src/finish/progress');
const {
  captureWorktreeIdentity,
  hasLiveProcessInWorktree,
  hasUnsafeWorktreeChanges,
  isManagedAgentWorktree,
  probeLiveProcessInWorktree,
  scheduleFinishedDetachedWorktreeCleanup,
  worktreeIdentityMatches,
} = require('../package/gitguardex/src/finish/post-branch-finish-cleanup');

test('post-finish cleanup preserves ignored user data but permits generated agent directories', () => {
  assert.equal(hasUnsafeWorktreeChanges(''), false);
  assert.equal(
    hasUnsafeWorktreeChanges('!! .omx/\0!! node_modules/\0!! apps/web/node_modules/\0'),
    false,
  );
  assert.equal(hasUnsafeWorktreeChanges('!! .env\0'), true);
  assert.equal(hasUnsafeWorktreeChanges('?? notes.txt\0'), true);
  assert.equal(hasUnsafeWorktreeChanges(' M src/index.js\0'), true);
});

test('post-finish cleanup detects a process cwd inside the worktree', () => {
  const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-proc-'));
  const worktreePath = fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-live-worktree-'));
  const outsidePath = fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-outside-worktree-'));
  fs.mkdirSync(path.join(procRoot, '101'));
  fs.symlinkSync(path.join(worktreePath, 'nested'), path.join(procRoot, '101', 'cwd'));
  assert.equal(hasLiveProcessInWorktree(worktreePath, procRoot), true);
  fs.unlinkSync(path.join(procRoot, '101', 'cwd'));
  fs.symlinkSync(outsidePath, path.join(procRoot, '101', 'cwd'));
  assert.equal(hasLiveProcessInWorktree(worktreePath, procRoot), false);
});

test('post-finish cleanup fails closed when a process cwd cannot be inspected', () => {
  const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-proc-denied-'));
  const worktreePath = fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-denied-worktree-'));
  fs.mkdirSync(path.join(procRoot, '101'));
  const denied = new Error('permission denied');
  denied.code = 'EACCES';
  assert.deepEqual(
    probeLiveProcessInWorktree(worktreePath, {
      procRoot,
      readlink: () => {
        throw denied;
      },
      runner: () => ({ status: 127, stdout: '' }),
    }),
    { supported: false, active: true },
  );
});

test('post-finish cleanup uses lsof when proc cwd inspection is unavailable', () => {
  const worktreePath = path.join(path.sep, 'tmp', 'repo', '.omx', 'agent-worktrees', 'agent__one');
  const liveProbe = probeLiveProcessInWorktree(worktreePath, {
    procRoot: '',
    runner: () => ({ status: 0, stdout: `p101\nn${path.join(worktreePath, 'nested')}\n` }),
  });
  assert.deepEqual(liveProbe, { supported: true, active: true });
  assert.deepEqual(
    probeLiveProcessInWorktree(worktreePath, {
      procRoot: '',
      runner: () => ({ status: 1, stdout: '' }),
    }),
    { supported: true, active: false },
  );
  assert.deepEqual(
    probeLiveProcessInWorktree(worktreePath, {
      procRoot: '',
      runner: () => ({ status: 127, stdout: '' }),
    }),
    { supported: false, active: true },
  );
});

function detachedCleanupFixture(t) {
  const repoRoot = initRepo();
  seedCommit(repoRoot);
  const worktreePath = path.join(repoRoot, '.omx/agent-worktrees/finished');
  assert.equal(
    runCmd('git', ['worktree', 'add', '--detach', worktreePath, 'HEAD'], repoRoot).status,
    0
  );
  t.after(() => fs.rmSync(path.dirname(repoRoot), { recursive: true, force: true }));
  return { repoRoot, worktreePath, worktreeIdentity: captureWorktreeIdentity(worktreePath) };
}

test('post-finish cleanup does not spawn an unmonitorable deferred worker', (t) => {
  const plan = detachedCleanupFixture(t);
  let spawned = false;
  const scheduled = scheduleFinishedDetachedWorktreeCleanup(plan, {
    procRoot: '',
    runner: (command, args) =>
      command === 'git' ? runCmd(command, args, plan.repoRoot) : { status: 127, stdout: '' },
    spawn: () => {
      spawned = true;
    }
  });
  assert.equal(scheduled, false);
  assert.equal(spawned, false);
});

test('post-finish cleanup handles an asynchronous deferred worker spawn failure', (t) => {
  const plan = detachedCleanupFixture(t);
  const child = new EventEmitter();
  child.unref = () => {};
  const originalError = console.error;
  console.error = () => {};
  try {
    assert.equal(
      scheduleFinishedDetachedWorktreeCleanup(plan, {
        procRoot: '',
        runner: (command, args) =>
          command === 'git' ? runCmd(command, args, plan.repoRoot) : { status: 1, stdout: '' },
        spawn: () => child
      }),
      true
    );
    assert.doesNotThrow(() => child.emit('error', new Error('EAGAIN')));
  } finally {
    console.error = originalError;
  }
});

test('post-finish cleanup rejects a replacement created at the original worktree path', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-worktree-identity-'));
  const worktreePath = path.join(parent, 'managed-worktree');
  const gitDir = path.join(parent, 'gitdir');
  fs.mkdirSync(worktreePath);
  fs.mkdirSync(gitDir);
  const runner = () => ({ status: 0, stdout: gitDir });
  const plan = { worktreePath, worktreeIdentity: captureWorktreeIdentity(worktreePath, runner) };
  assert.equal(worktreeIdentityMatches(plan, runner), true);
  fs.rmSync(gitDir, { recursive: true });
  fs.mkdirSync(gitDir);
  assert.equal(worktreeIdentityMatches(plan, runner), false);
});

test('post-finish cleanup only targets GitGuardex-managed agent worktrees', () => {
  const repoRoot = path.join(path.sep, 'tmp', 'repo');
  assert.equal(
    isManagedAgentWorktree(repoRoot, path.join(repoRoot, '.omx', 'agent-worktrees', 'agent__one')),
    true,
  );
  assert.equal(isManagedAgentWorktree(repoRoot, repoRoot), false);
  assert.equal(isManagedAgentWorktree(repoRoot, path.join(path.sep, 'tmp', 'manual-worktree')), false);
});

test('finish progress rejects symbolic links in its state directory path', () => {
  for (const linkedComponent of ['.omx', 'state', 'finish-runs']) {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-progress-repo-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-progress-outside-'));
    fs.chmodSync(outsideDir, 0o755);
    const parent = linkedComponent === '.omx'
      ? repoDir
      : path.join(repoDir, '.omx', ...(linkedComponent === 'finish-runs' ? ['state'] : []));
    fs.mkdirSync(parent, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(parent, linkedComponent), 'dir');

    assert.equal(createEventStream(repoDir, 'agent/test', 'main'), null);
    assert.deepEqual(fs.readdirSync(outsideDir), []);
    assert.equal(fs.statSync(outsideDir).mode & 0o777, 0o755);
  }
});

defineSpawnSuite('finish and cleanup integration suite', () => {

test('cleanup --help prints command usage without running cleanup', () => {
  const result = runNode(['cleanup', '--help'], process.cwd());

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /USAGE:\s+gx cleanup \[options\]/);
  assert.match(result.stdout, /--prune-clean-worktrees/);
  assert.match(result.stdout, /--include-clean-linked-worktrees/);
  assert.match(result.stdout, /--include-pr-merged/);
  assert.match(result.stdout, /--watch/);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /Unknown option:/);
});

test('cleanup does not treat an option value named help as a help request', () => {
  const result = runNode(['cleanup', '--target', 'help'], process.cwd());

  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout, /USAGE:\s+gx cleanup/);
});

test('agent-branch-finish handles Claude-root worktrees when inferring base from source branch metadata', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  attachOriginRemoteForBranch(repoDir, 'main');

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', 'origin', 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runBranchStart(['finish-from-dev', 'bot'], repoDir, { CLAUDECODE: '1' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const agentBranch = extractCreatedBranch(result.stdout);
  const agentWorktree = extractCreatedWorktree(result.stdout);
  assert.match(agentWorktree, new RegExp(`${escapeRegexLiteral(repoDir)}/\\.omc/agent-worktrees/`));

  commitFile(agentWorktree, 'agent-finish-main.txt', 'merged via inferred main base\n', 'agent change for main');

  result = runCmd('git', ['checkout', '-b', 'helper-finish'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const auxWorktree = path.join(path.dirname(repoDir), 'aux-main-worktree');
  result = runCmd('git', ['worktree', 'add', auxWorktree, 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const finish = runBranchFinish(['--branch', agentBranch, '--no-cleanup'], repoDir);
  assert.equal(finish.status, 0, finish.stderr || finish.stdout);
  assert.match(finish.stdout, new RegExp(`Merged '${escapeRegexLiteral(agentBranch)}' into 'main'`));

  assert.equal(
    fs.existsSync(path.join(auxWorktree, 'agent-finish-main.txt')),
    true,
    'main worktree should be fast-forwarded after finish',
  );

  const localBranchExists = runCmd('git', ['show-ref', '--verify', '--quiet', `refs/heads/${agentBranch}`], repoDir);
  assert.equal(localBranchExists.status, 0, localBranchExists.stderr || localBranchExists.stdout);
});


test('finish command auto-commits dirty agent worktree and runs PR finish flow for the branch', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  attachOriginRemoteForBranch(repoDir, 'main');

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', 'origin', 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runBranchStart(['finish-all', 'bot'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const agentBranch = extractCreatedBranch(result.stdout);
  const agentWorktree = extractCreatedWorktree(result.stdout);

  fs.writeFileSync(path.join(agentWorktree, 'finisher-note.txt'), 'pending branch finish\n', 'utf8');

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ " $* " == *" --json url "* ]]; then
    echo "https://example.test/pr/finish-all"
    exit 0
  fi
  if [[ " $* " == *" --json body "* ]]; then
    echo "Automated by gx branch finish (PR flow)."
    exit 0
  fi
  if [[ " $* " == *" --json state,mergedAt,url "* ]]; then
    echo -e "MERGED\\x1f2026-04-12T00:00:00Z\\x1fhttps://example.test/pr/finish-all"
    exit 0
  fi
  echo "unexpected gh pr view args: $*" >&2
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "ready" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "merge" ]]; then
  exit 0
fi
echo "unexpected gh args: $*" >&2
exit 1
`);

  result = runNodeWithEnv(
    ['finish', '--target', repoDir, '--branch', agentBranch, '--base', 'main', '--no-wait-for-merge', '--no-cleanup'],
    repoDir,
    { GUARDEX_GH_BIN: fakeGhPath },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, new RegExp(`Finishing '${escapeRegexLiteral(agentBranch)}' -> 'main'`));
  assert.match(result.stdout, /auto-committed/i);
  assert.match(result.stdout, /Finish summary: total=1, success=1, failed=0, autoCommitted=1/);
  assert.match(result.stderr, new RegExp(`🚀 GX FINISH · ${escapeRegexLiteral(agentBranch)} → main`));
  assert.match(result.stderr, /✅ 1\/8  Prepare branch · pending changes auto-committed/);
  assert.match(result.stderr, /✅ 2\/8  Local preflight · passed/);
  assert.match(result.stderr, /✅ 3\/8  Push and open PR · https:\/\/example\.test\/pr\/finish-all/);
  assert.match(result.stderr, /⏭ 4\/8  AI review · review gate disabled/);
  assert.match(result.stderr, /⏭ 6\/8  CI checks · review gate disabled/);
  assert.match(result.stderr, /✅ 7\/8  Merge · landed in main/);
  assert.match(result.stderr, /⏭ 8\/8  Cleanup · disabled by flag/);
  const finishEventDir = path.join(repoDir, '.omx', 'state', 'finish-runs');
  const finishEventFiles = fs.readdirSync(finishEventDir).filter((name) => name.endsWith('.jsonl'));
  assert.equal(finishEventFiles.length, 1, 'one structured event stream is created for the finish run');
  const finishEvents = fs.readFileSync(path.join(finishEventDir, finishEventFiles[0]), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(
    finishEvents.some((event) => event.stage === 'pr' && event.state === 'complete'),
    true,
    'the shell PR transition reaches the shared event stream',
  );
  assert.equal(
    finishEvents.some((event) => event.stage === 'merge' && event.state === 'complete'),
    true,
    'the shell merge transition reaches the shared event stream',
  );
  assert.equal(
    finishEvents.some((event) => event.stage === 'cleanup' && event.state === 'skipped'),
    true,
    'the shell cleanup transition reaches the shared event stream',
  );
  assert.equal(fs.existsSync(agentWorktree), true, 'finish --no-cleanup should keep the agent worktree');
  let branchResult = runCmd('git', ['show-ref', '--verify', '--quiet', `refs/heads/${agentBranch}`], repoDir);
  assert.equal(branchResult.status, 0, 'finish --no-cleanup should keep the local agent branch');

  const worktreeStatus = runCmd('git', ['status', '--short'], agentWorktree);
  assert.equal(worktreeStatus.status, 0, worktreeStatus.stderr || worktreeStatus.stdout);
  assert.equal(worktreeStatus.stdout.trim(), '', 'agent worktree should be clean after auto-commit');

  const latestSubject = runCmd('git', ['log', '-1', '--pretty=%s'], agentWorktree);
  assert.equal(latestSubject.status, 0, latestSubject.stderr || latestSubject.stdout);
  assert.equal(latestSubject.stdout.trim(), `Auto-finish: ${agentBranch}`);
});


test('branch finish auto-commits dirty agent worktree before opening a PR', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  attachOriginRemoteForBranch(repoDir, 'main');

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', 'origin', 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runBranchStart(['branch-finish-dirty', 'bot'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const agentBranch = extractCreatedBranch(result.stdout);
  const agentWorktree = extractCreatedWorktree(result.stdout);
  fs.writeFileSync(path.join(agentWorktree, 'branch-finish-note.txt'), 'pending branch finish\n', 'utf8');

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ " $* " == *" --json url "* ]]; then
    echo "https://example.test/pr/branch-finish-dirty"
    exit 0
  fi
  if [[ " $* " == *" --json body "* ]]; then
    echo "Automated by gx branch finish (PR flow)."
    exit 0
  fi
  if [[ " $* " == *" --json state,mergedAt,url "* ]]; then
    echo -e "MERGED\\x1f2026-08-25T00:00:00Z\\x1fhttps://example.test/pr/branch-finish-dirty"
    exit 0
  fi
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "ready" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "merge" ]]; then
  exit 0
fi
exit 1
`);

  result = runBranchFinish(
    ['--branch', agentBranch, '--base', 'main', '--via-pr', '--no-wait-for-merge', '--no-cleanup'],
    repoDir,
    { GUARDEX_GH_BIN: fakeGhPath },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /auto-committed/i);

  const worktreeStatus = runCmd('git', ['status', '--short'], agentWorktree);
  assert.equal(worktreeStatus.status, 0, worktreeStatus.stderr || worktreeStatus.stdout);
  assert.equal(worktreeStatus.stdout.trim(), '', 'branch finish should commit the pending worktree diff');

  const latestSubject = runCmd('git', ['log', '-1', '--pretty=%s'], agentWorktree);
  assert.equal(latestSubject.status, 0, latestSubject.stderr || latestSubject.stdout);
  assert.equal(latestSubject.stdout.trim(), `Auto-finish: ${agentBranch}`);
});


test('agent-branch-finish auto-commits parent gitlink after nested repo finish', () => {
  const parentDir = initRepoOnBranch('main');
  seedCommit(parentDir);

  const childDir = path.join(parentDir, 'packages', 'child');
  fs.mkdirSync(childDir, { recursive: true });
  let result = runCmd('git', ['init', '-b', 'main'], childDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  configureGitIdentity(childDir);
  fs.writeFileSync(
    path.join(childDir, 'package.json'),
    JSON.stringify({ name: 'child', private: true, scripts: {} }, null, 2) + '\n',
    'utf8',
  );
  seedCommit(childDir);
  attachOriginRemoteForBranch(childDir, 'main');

  result = runNode(['setup', '--target', childDir, '--no-global-install', '--no-recursive'], childDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], childDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], childDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', 'origin', 'main'], childDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runCmd('git', ['add', 'packages/child'], parentDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'track child subrepo'], parentDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['config', 'diff.ignoreSubmodules', 'all'], parentDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['config', 'submodule.packages/child.ignore', 'all'], parentDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  fs.writeFileSync(path.join(parentDir, 'unrelated-parent.txt'), 'already staged\n', 'utf8');
  result = runCmd('git', ['add', 'unrelated-parent.txt'], parentDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runBranchStart(['gitlink-finish', 'bot', 'main'], childDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const agentBranch = extractCreatedBranch(result.stdout);
  const agentWorktree = extractCreatedWorktree(result.stdout);
  commitFile(agentWorktree, 'finished.txt', 'nested branch finished\n', 'finish nested repo');

  result = runBranchFinish([
    '--branch',
    agentBranch,
    '--base',
    'main',
    '--direct-only',
    '--cleanup',
    '--parent-gitlink-commit',
  ], childDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Parent gitlink auto-committed 'packages\/child'/);

  const parentSubject = runCmd('git', ['log', '-1', '--pretty=%s'], parentDir);
  assert.equal(parentSubject.status, 0, parentSubject.stderr || parentSubject.stdout);
  assert.equal(parentSubject.stdout.trim(), 'Update packages/child subrepo pointer');

  const parentCommitFiles = runCmd('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'], parentDir);
  assert.equal(parentCommitFiles.status, 0, parentCommitFiles.stderr || parentCommitFiles.stdout);
  assert.deepEqual(parentCommitFiles.stdout.trim().split('\n'), ['packages/child']);

  const stagedParentFiles = runCmd('git', ['diff', '--cached', '--name-only'], parentDir);
  assert.equal(stagedParentFiles.status, 0, stagedParentFiles.stderr || stagedParentFiles.stdout);
  assert.deepEqual(stagedParentFiles.stdout.trim().split('\n'), ['unrelated-parent.txt']);

  const parentStatus = runCmd('git', ['status', '--short', '--', 'packages/child'], parentDir);
  assert.equal(parentStatus.status, 0, parentStatus.stderr || parentStatus.stdout);
  assert.equal(parentStatus.stdout.trim(), '', 'parent gitlink should be committed cleanly');
});

test('agent-branch-finish pushes changed submodule branch before parent finish', () => {
  const parentDir = initRepoOnBranch('main');
  seedCommit(parentDir);
  attachOriginRemoteForBranch(parentDir, 'main');

  const childDir = path.join(parentDir, 'apps', 'storefront');
  fs.mkdirSync(childDir, { recursive: true });
  let result = runCmd('git', ['init', '-b', 'main'], childDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  configureGitIdentity(childDir);
  fs.writeFileSync(path.join(childDir, 'app.css'), '@tailwind utilities;\n', 'utf8');
  seedCommit(childDir);
  const childOrigin = attachOriginRemoteForBranch(childDir, 'main');
  result = runCmd('git', ['push', 'origin', 'main'], childDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const childMainCommit = runCmd('git', ['rev-parse', 'HEAD'], childDir).stdout.trim();

  result = runCmd('git', ['update-index', '--add', '--cacheinfo', '160000', childMainCommit, 'apps/storefront'], parentDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'track storefront submodule'], parentDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', 'origin', 'main'], parentDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const childBranch = 'agent/codex/fix-css-import-order-2026-05-11';
  result = runCmd('git', ['checkout', '-b', childBranch], childDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  fs.writeFileSync(path.join(childDir, 'app.css'), '@import url("https://fonts.example/test.css");\n@tailwind utilities;\n', 'utf8');
  result = runCmd('git', ['add', 'app.css'], childDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'Keep font imports ahead of Tailwind output'], childDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const childCommit = runCmd('git', ['rev-parse', 'HEAD'], childDir).stdout.trim();

  const parentBranch = 'agent/codex/point-storefront-css-fix';
  result = runCmd('git', ['checkout', '-b', parentBranch], parentDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['update-index', '--cacheinfo', '160000', childCommit, 'apps/storefront'], parentDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'Point storefront at CSS import-order fix'], parentDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runBranchFinish([
    '--branch',
    parentBranch,
    '--base',
    'main',
    '--direct-only',
    '--no-cleanup',
  ], parentDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Pushed changed submodule 'apps\/storefront' branch 'agent\/codex\/fix-css-import-order-2026-05-11' to 'origin' before parent finish/);

  const remoteChildHead = runCmd('git', ['ls-remote', childOrigin, `refs/heads/${childBranch}`], parentDir);
  assert.equal(remoteChildHead.status, 0, remoteChildHead.stderr || remoteChildHead.stdout);
  assert.match(remoteChildHead.stdout.trim(), new RegExp(`^${childCommit}\\s+refs/heads/${escapeRegexLiteral(childBranch)}$`));

  const parentMainGitlink = runCmd('git', ['ls-tree', 'origin/main', '--', 'apps/storefront'], parentDir);
  assert.equal(parentMainGitlink.status, 0, parentMainGitlink.stderr || parentMainGitlink.stdout);
  assert.match(parentMainGitlink.stdout, new RegExp(`160000 commit ${childCommit}\\s+apps/storefront`));
});


test('agent-branch-finish auto-syncs source branch when behind origin/dev', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', '-b', 'agent/test-finish-sync-guard'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'agent-finish.txt', 'agent side\n', 'agent side change');

  result = runCmd('git', ['checkout', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'dev-ahead.txt', 'dev ahead\n', 'dev ahead');
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', 'agent/test-finish-sync-guard'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  const finish = runBranchFinish(['--branch', 'agent/test-finish-sync-guard', '--no-cleanup'], repoDir);
  assert.equal(finish.status, 0, finish.stderr || finish.stdout);
  assert.match(finish.stderr, /agent-sync-guard/);
  assert.match(finish.stderr, /Auto-syncing 'agent\/test-finish-sync-guard' onto origin\/dev before finish/);
  assert.match(finish.stderr, /Auto-sync complete \(behind now: 0\)/);
  assert.match(
    finish.stdout,
    /Merged 'agent\/test-finish-sync-guard' into 'dev' via direct flow and kept source branch\/worktree\./,
  );

  result = runCmd('git', ['show-ref', '--verify', '--quiet', 'refs/heads/agent/test-finish-sync-guard'], repoDir);
  assert.equal(result.status, 0, 'agent branch should stay locally after finish by default');
});


test('agent-branch-finish removes stale source-probe worktrees before creating a fresh probe', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runCmd('git', ['checkout', '-b', 'agent/test-stale-source-probe'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  commitFile(repoDir, 'agent-stale-source-probe.txt', 'agent branch change\n', 'agent branch change');

  result = runCmd('git', ['checkout', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const sourceProbePath = path.join(
    repoDir,
    '.omx',
    '.tmp-worktrees',
    '__source-probe-agent__test-stale-source-probe-20260422-153300',
  );
  result = runCmd('git', ['worktree', 'add', sourceProbePath, 'agent/test-stale-source-probe'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  fs.writeFileSync(path.join(sourceProbePath, 'agent-stale-source-probe.txt'), 'stale probe dirty change\n', 'utf8');

  const finish = runBranchFinish(['--branch', 'agent/test-stale-source-probe', '--no-cleanup'], repoDir);
  assert.equal(finish.status, 0, finish.stderr || finish.stdout);
  assert.match(finish.stderr, /Removing stale source-probe worktree for 'agent\/test-stale-source-probe'/);
  assert.equal(fs.existsSync(sourceProbePath), false, 'stale source-probe worktree should be removed before finish continues');
  result = runCmd('git', ['branch', '--list', '__agent_integrate_dev_*'], repoDir);
  assert.equal(result.stdout.trim(), '', 'temporary integrate branches should be removed after finish exits');
  assert.match(
    finish.stdout,
    /Merged 'agent\/test-stale-source-probe' into 'dev' via direct flow and kept source branch\/worktree\./,
  );
});


test('agent-branch-finish pr mode continues cleanup when gh merge only fails local branch deletion', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', '-b', 'agent/test-pr-delete-error'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'agent-pr-delete.txt', 'agent change\n', 'agent change');

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ " $* " == *" --json body "* ]]; then
    echo ""
    exit 0
  fi
  if [[ " $* " == *" --json url "* ]]; then
    echo "https://example.test/pr/1"
    exit 0
  fi
  echo "unexpected gh pr view args: $*" >&2
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "merge" ]]; then
  echo "failed to delete local branch $3: error: cannot delete branch '$3' used by worktree at '/tmp/demo-worktree'" >&2
  echo "/usr/bin/git: exit status 1" >&2
  exit 1
fi
echo "unexpected gh args: $*" >&2
exit 1
`);

  const finish = runBranchFinish(
    ['--branch', 'agent/test-pr-delete-error', '--mode', 'pr', '--cleanup'],
    repoDir,
    { GUARDEX_GH_BIN: fakeGhPath },
  );
  assert.equal(finish.status, 0, finish.stderr || finish.stdout);
  assert.match(
    finish.stderr,
    /PR merged but gh could not delete the local branch \(active worktree\); continuing local cleanup\./,
  );
  assert.match(
    finish.stdout,
    /Merged 'agent\/test-pr-delete-error' into 'dev' via pr flow and cleaned source branch\/worktree\./,
  );

  result = runCmd('git', ['show-ref', '--verify', '--quiet', 'refs/heads/agent/test-pr-delete-error'], repoDir);
  assert.notEqual(result.status, 0, 'agent branch should be deleted locally');

  result = runCmd('git', ['ls-remote', '--heads', 'origin', 'agent/test-pr-delete-error'], repoDir);
  assert.equal(result.stdout.trim(), '', 'agent branch should be deleted on origin');
});


test('agent-branch-finish pr mode skips temporary integration helper creation', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', '-b', 'agent/test-pr-skip-integrate-helper'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'agent-pr-skip-integrate.txt', 'agent change\n', 'agent change');

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ " $* " == *" --json body "* ]]; then
    echo ""
    exit 0
  fi
  if [[ " $* " == *" --json url "* ]]; then
    echo "https://example.test/pr/skip-integrate"
    exit 0
  fi
  echo "unexpected gh pr view args: $*" >&2
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "merge" ]]; then
  exit 0
fi
echo "unexpected gh args: $*" >&2
exit 1
`);
  const realGit = runCmd('bash', ['-lc', 'command -v git'], repoDir);
  assert.equal(realGit.status, 0, realGit.stderr || realGit.stdout);
  const realGitPath = realGit.stdout.trim();
  const { fakeBin } = createFakeBin('git', `
real_git="${realGitPath}"
if [[ "$1" == "-C" && "$3" == "worktree" && "$4" == "add" ]]; then
  case "$5" in
    *"/.omx/.tmp-worktrees/__integrate-"*|*"/.omc/.tmp-worktrees/__integrate-"*)
      echo "unexpected integration helper worktree in PR mode: $5" >&2
      exit 99
      ;;
  esac
fi
"$real_git" "$@"
`);

  const finish = runBranchFinish(
    ['--branch', 'agent/test-pr-skip-integrate-helper', '--mode', 'pr', '--cleanup'],
    repoDir,
    {
      GUARDEX_GH_BIN: fakeGhPath,
      PATH: `${fakeBin}:${process.env.PATH || ''}`,
    },
  );
  assert.equal(finish.status, 0, finish.stderr || finish.stdout);
  assert.match(
    finish.stdout,
    /Merged 'agent\/test-pr-skip-integrate-helper' into 'dev' via pr flow and cleaned source branch\/worktree\./,
  );

  result = runCmd('git', ['branch', '--list', '__agent_integrate_dev_*'], repoDir);
  assert.equal(result.stdout.trim(), '', 'temporary integrate branches should not be created in PR mode');
});


test('agent-branch-finish cleanup succeeds when remote delete reports an already-removed branch', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', '-b', 'agent/test-pr-remote-delete-race'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'agent-pr-remote-delete.txt', 'agent change\n', 'agent change');

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ " $* " == *" --json body "* ]]; then
    echo ""
    exit 0
  fi
  if [[ " $* " == *" --json url "* ]]; then
    echo "https://example.test/pr/2"
    exit 0
  fi
  echo "unexpected gh pr view args: $*" >&2
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "merge" ]]; then
  exit 0
fi
echo "unexpected gh args: $*" >&2
exit 1
`);
  const realGit = runCmd('bash', ['-lc', 'command -v git'], repoDir);
  assert.equal(realGit.status, 0, realGit.stderr || realGit.stdout);
  const realGitPath = realGit.stdout.trim();
  const { fakeBin } = createFakeBin('git', `
real_git="${realGitPath}"
if [[ "$1" == "-C" && "$3" == "push" && "$4" == "origin" && "$5" == "--delete" && "$6" == "agent/test-pr-remote-delete-race" ]]; then
  "$real_git" "$@" >/dev/null 2>&1 || true
  echo "error: unable to delete 'agent/test-pr-remote-delete-race': remote ref does not exist" >&2
  echo "error: failed to push some refs to 'origin'" >&2
  exit 1
fi
"$real_git" "$@"
`);

  const finish = runBranchFinish(
    ['--branch', 'agent/test-pr-remote-delete-race', '--mode', 'pr', '--cleanup'],
    repoDir,
    {
      GUARDEX_GH_BIN: fakeGhPath,
      PATH: `${fakeBin}:${process.env.PATH || ''}`,
    },
  );
  assert.equal(finish.status, 0, finish.stderr || finish.stdout);
  assert.match(
    finish.stderr,
    /Remote branch 'agent\/test-pr-remote-delete-race' was already deleted; continuing cleanup\./,
  );
  assert.match(
    finish.stdout,
    /Merged 'agent\/test-pr-remote-delete-race' into 'dev' via pr flow and cleaned source branch\/worktree\./,
  );

  result = runCmd('git', ['show-ref', '--verify', '--quiet', 'refs/heads/agent/test-pr-remote-delete-race'], repoDir);
  assert.notEqual(result.status, 0, 'agent branch should be deleted locally');

  result = runCmd('git', ['ls-remote', '--heads', 'origin', 'agent/test-pr-remote-delete-race'], repoDir);
  assert.equal(result.stdout.trim(), '', 'agent branch should be absent on origin');
});

test('agent-branch-finish cleanup warns instead of failing when post-merge remote delete is rejected', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', '-b', 'agent/test-pr-remote-delete-rejected'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'agent-pr-remote-delete-rejected.txt', 'agent change\n', 'agent change');

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ " $* " == *" --json body "* ]]; then
    echo ""
    exit 0
  fi
  if [[ " $* " == *" --json url "* ]]; then
    echo "https://example.test/pr/remote-delete-rejected"
    exit 0
  fi
  echo "unexpected gh pr view args: $*" >&2
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "merge" ]]; then
  git_bin="$(command -v git)"
  "$git_bin" -C "${'${GUARDEX_TEST_REPO_DIR}'}" branch -D "$3" >/dev/null 2>&1 || true
  exit 0
fi
echo "unexpected gh args: $*" >&2
exit 1
`);
  const realGit = runCmd('bash', ['-lc', 'command -v git'], repoDir);
  assert.equal(realGit.status, 0, realGit.stderr || realGit.stdout);
  const realGitPath = realGit.stdout.trim();
  const { fakeBin } = createFakeBin('git', `
real_git="${realGitPath}"
if [[ "$1" == "-C" && "$3" == "push" && "$4" == "origin" && "$5" == "--delete" && "$6" == "agent/test-pr-remote-delete-rejected" ]]; then
  echo "remote: This repository moved. Please use the new location:" >&2
  echo "remote:   https://github.com/recodeee/recodee.git" >&2
  echo "error: failed to push some refs to 'origin'" >&2
  exit 1
fi
"$real_git" "$@"
`);

  const finish = runBranchFinish(
    ['--branch', 'agent/test-pr-remote-delete-rejected', '--mode', 'pr', '--cleanup'],
    repoDir,
    {
      GUARDEX_GH_BIN: fakeGhPath,
      GUARDEX_TEST_REPO_DIR: repoDir,
      PATH: `${fakeBin}:${process.env.PATH || ''}`,
    },
  );
  assert.equal(finish.status, 0, finish.stderr || finish.stdout);
  assert.match(
    finish.stderr,
    /Warning: remote branch cleanup failed for 'agent\/test-pr-remote-delete-rejected' after merge; continuing local cleanup\./,
  );
  assert.match(finish.stderr, /This repository moved\. Please use the new location:/);
  assert.match(
    finish.stdout,
    /Merged 'agent\/test-pr-remote-delete-rejected' into 'dev' via pr flow and cleaned source branch\/worktree\./,
  );
});

test('agent-branch-finish reports MERGED and succeeds when the post-merge local branch delete is refused', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', '-b', 'agent/test-merged-branch-delete-refused'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'agent-merged-delete-refused.txt', 'agent change\n', 'agent change');

  // `pr merge` succeeds but leaves the local branch in place, and `pr list`
  // reports no merged PR for this head — so `git branch -d` refuses (the
  // branch's commits are not ancestors of dev) and the force-delete is not
  // authorized. The merge still happened, so the run must still succeed.
  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ " $* " == *" --json body "* ]]; then
    echo ""
    exit 0
  fi
  if [[ " $* " == *" --json url "* ]]; then
    echo "https://example.test/pr/merged-delete-refused"
    exit 0
  fi
  echo "unexpected gh pr view args: $*" >&2
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "list" ]]; then
  echo ""
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "merge" ]]; then
  # A real squash merge lands the work as a brand new commit and (with
  # --delete-branch) drops the remote branch. That leaves the local branch
  # covered by neither dev nor its upstream, which is what makes 'git branch
  # -d' refuse it.
  git_bin="$(command -v git)"
  "$git_bin" -C "${'${GUARDEX_TEST_REPO_DIR}'}" update-ref -d "refs/remotes/origin/$3" >/dev/null 2>&1 || true
  exit 0
fi
echo "unexpected gh args: $*" >&2
exit 1
`);

  const finish = runBranchFinish(
    ['--branch', 'agent/test-merged-branch-delete-refused', '--mode', 'pr', '--cleanup'],
    repoDir,
    {
      GUARDEX_GH_BIN: fakeGhPath,
      GUARDEX_TEST_REPO_DIR: repoDir,
    },
  );

  // The merge is the outcome: it must be stated, and it must not exit non-zero
  // just because the local branch could not be torn down afterwards.
  assert.equal(finish.status, 0, finish.stderr || finish.stdout);
  assert.match(
    finish.stdout,
    /✅ MERGED {2}agent\/test-merged-branch-delete-refused -> dev \(pr flow\)/,
  );
  assert.match(finish.stdout, /✅ PR: https:\/\/example\.test\/pr\/merged-delete-refused/);
  assert.match(
    finish.stderr,
    /Warning: kept local branch 'agent\/test-merged-branch-delete-refused'/,
  );

  // The branch it declined to delete must still be there — that is the whole
  // point of declining.
  const branchStillThere = runCmd(
    'git',
    ['show-ref', '--verify', '--quiet', 'refs/heads/agent/test-merged-branch-delete-refused'],
    repoDir,
  );
  assert.equal(branchStillThere.status, 0, 'branch with unlanded commits must be kept');
});

test('agent-branch-finish cleanup tolerates an already-deleted local branch after gh delete warning', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  const agentWorktreePath = path.join(repoDir, '.omx', 'agent-worktrees', 'agent__local-delete-race');
  result = runCmd(
    'git',
    ['worktree', 'add', '-b', 'agent/test-pr-local-delete-race', agentWorktreePath, 'dev'],
    repoDir,
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);

  fs.writeFileSync(path.join(agentWorktreePath, 'local-delete-race.txt'), 'cleanup race\n', 'utf8');
  result = runCmd('git', ['add', 'local-delete-race.txt'], agentWorktreePath);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '--no-verify', '-m', 'local delete race change'], agentWorktreePath);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ " $* " == *" --json body "* ]]; then
    echo ""
    exit 0
  fi
  if [[ " $* " == *" --json url "* ]]; then
    echo "https://example.test/pr/local-delete-race"
    exit 0
  fi
  echo "unexpected gh pr view args: $*" >&2
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "merge" ]]; then
  git_bin="$(command -v git)"
  "$git_bin" -C "${'${GUARDEX_TEST_AGENT_WORKTREE}'}" checkout --detach >/dev/null 2>&1 || true
  "$git_bin" -C "${'${GUARDEX_TEST_REPO_DIR}'}" branch -D "$3" >/dev/null 2>&1 || true
  echo "failed to delete local branch $3: error: cannot delete branch '$3' used by worktree at '${'${GUARDEX_TEST_AGENT_WORKTREE}'}'" >&2
  echo "/usr/bin/git: exit status 1" >&2
  exit 1
fi
echo "unexpected gh args: $*" >&2
exit 1
`);

  const finish = runBranchFinish(
    ['--branch', 'agent/test-pr-local-delete-race', '--base', 'dev', '--mode', 'pr', '--cleanup'],
    repoDir,
    {
      GUARDEX_GH_BIN: fakeGhPath,
      GUARDEX_TEST_REPO_DIR: repoDir,
      GUARDEX_TEST_AGENT_WORKTREE: agentWorktreePath,
    },
  );
  assert.equal(finish.status, 0, finish.stderr || finish.stdout);
  assert.match(
    finish.stderr,
    /PR merged but gh could not delete the local branch \(active worktree\); continuing local cleanup\./,
  );
  assert.match(
    finish.stderr,
    /Local branch 'agent\/test-pr-local-delete-race' was already deleted; continuing cleanup\./,
  );
  assert.match(
    finish.stdout,
    /Merged 'agent\/test-pr-local-delete-race' into 'dev' via pr flow and cleaned source branch\/worktree\./,
  );

  result = runCmd('git', ['show-ref', '--verify', '--quiet', 'refs/heads/agent/test-pr-local-delete-race'], repoDir);
  assert.notEqual(result.status, 0, 'agent branch should stay deleted locally');
  result = runCmd('git', ['ls-remote', '--heads', 'origin', 'agent/test-pr-local-delete-race'], repoDir);
  assert.equal(result.stdout.trim(), '', 'agent branch should be deleted on origin');
});

test('agent-branch-finish cleanup skips duplicate PR creation when the current head already landed in a merged PR', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', '-b', 'agent/test-pr-merged-head-rerun'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'agent-pr-merged-head-rerun.txt', 'merged head rerun\n', 'merged head rerun change');
  result = runCmd('git', ['push', '-u', 'origin', 'agent/test-pr-merged-head-rerun'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runCmd('git', ['rev-parse', 'HEAD'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const headSha = result.stdout.trim();

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "pr" && "$2" == "list" ]]; then
  if [[ " $* " == *" --state merged "* ]] && [[ " $* " == *" --json state,mergedAt,url,headRefOid "* ]]; then
    printf 'MERGED\\x1f2026-04-22T21:37:13Z\\x1fhttps://example.test/pr/already-merged-head\\n'
    exit 0
  fi
  echo "unexpected gh pr list args: $*" >&2
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  echo "duplicate PR creation should have been skipped" >&2
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "merge" ]]; then
  echo "duplicate PR merge should have been skipped" >&2
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  echo "unexpected gh pr view args: $*" >&2
  exit 1
fi
echo "unexpected gh args: $*" >&2
exit 1
`);

  const finish = runBranchFinish(
    ['--branch', 'agent/test-pr-merged-head-rerun', '--base', 'dev', '--mode', 'pr', '--cleanup'],
    repoDir,
    {
      GUARDEX_GH_BIN: fakeGhPath,
      GUARDEX_TEST_HEAD_SHA: headSha,
    },
  );
  assert.equal(finish.status, 0, finish.stderr || finish.stdout);
  assert.match(
    finish.stderr,
    /Source branch head already landed in a merged PR; skipping new PR creation and continuing cleanup\./,
  );
  assert.match(
    finish.stderr,
    /Merged PR: https:\/\/example\.test\/pr\/already-merged-head/,
  );
  assert.match(
    finish.stdout,
    /Merged 'agent\/test-pr-merged-head-rerun' into 'dev' via pr flow and cleaned source branch\/worktree\./,
  );

  result = runCmd('git', ['show-ref', '--verify', '--quiet', 'refs/heads/agent/test-pr-merged-head-rerun'], repoDir);
  assert.notEqual(result.status, 0, 'agent branch should be deleted locally');
  result = runCmd('git', ['ls-remote', '--heads', 'origin', 'agent/test-pr-merged-head-rerun'], repoDir);
  assert.equal(result.stdout.trim(), '', 'agent branch should be deleted on origin');
});

function setupStaleRemoteLane(branch, { landed }) {
  const { repoDir } = createBootstrappedRepo({ committed: true });
  attachOriginRemote(repoDir);
  let result = runCmd('git', ['checkout', '-b', branch], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'stale-lane.txt', 'lane\n', 'old lane subject');
  result = runCmd('git', ['push', '-u', 'origin', branch], repoDir);
  assert.equal(result.status, 0, result.stderr);
  const remoteHead = runCmd('git', ['rev-parse', 'HEAD'], repoDir).stdout.trim();

  result = runCmd('git', ['checkout', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  if (landed) {
    result = runCmd('git', ['merge', '--squash', branch], repoDir);
    assert.equal(result.status, 0, result.stderr);
    commitAll(repoDir, 'squash merge old lane', { allowProtectedBaseWrite: true });
  }
  fs.writeFileSync(path.join(repoDir, 'newer.txt'), 'newer\n');
  commitAll(repoDir, 'unrelated newer base commit', { allowProtectedBaseWrite: true });
  result = runHumanCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  const callLog = path.join(repoDir, '.git', 'gh-calls.log');
  // Answers the merged lookup only for the head that really landed, as GitHub does.
  const { fakePath } = createFakeGhScript(`
echo "$*" >> "${callLog}"
if [[ "$1" == "pr" && "$2" == "list" && " $* " == *" --state merged "* ]]; then
  if [[ "\${GX_TEST_LANDED}" == 1 && "$*" == *"${remoteHead}"* ]]; then
    printf 'MERGED\\x1f2026-04-22T21:37:13Z\\x1fhttps://example.test/pr/landed\\n'
  fi
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "list" && " $* " == *" --state open "* ]]; then
  echo "\${GX_TEST_OPEN_PRS:-0}"
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  echo "a pull request for branch already exists" >&2
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "view" && " $* " == *" --json url "* ]]; then
  echo "https://example.test/pr/open"
  exit 0
fi
exit 0
`);
  const finish = (env = {}) => runBranchFinish(
    ['--branch', branch, '--base', 'dev', '--mode', 'pr', '--cleanup'],
    repoDir,
    { GUARDEX_GH_BIN: fakePath, ...env },
  );
  return { repoDir, finish, calls: () => fs.readFileSync(callLog, 'utf8') };
}

test('agent-branch-finish does not reopen a squash-merged lane whose commits auto-sync dropped', () => {
  const branch = 'agent/test-landed-lane';
  const { repoDir, finish, calls } = setupStaleRemoteLane(branch, { landed: true });
  const result = finish({ GX_TEST_LANDED: '1' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stderr, /remote head already landed in a merged PR; skipping new PR creation/);
  assert.doesNotMatch(calls(), /^pr (create|merge)/m);
  const remote = runCmd('git', ['ls-remote', '--heads', 'origin', branch], repoDir);
  assert.equal(remote.stdout.trim(), '', 'landed lane should be deleted on origin');
  const local = runCmd('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoDir);
  assert.equal(local.status, 1, 'landed lane should be deleted locally');
});

test('agent-branch-finish recognizes a landed lane whose remote branch was deleted on merge', () => {
  const branch = 'agent/test-landed-remote-gone';
  const { repoDir, finish, calls } = setupStaleRemoteLane(branch, { landed: true });
  const originUrl = runCmd('git', ['remote', 'get-url', 'origin'], repoDir).stdout.trim();
  const deleted = runCmd('git', ['update-ref', '-d', `refs/heads/${branch}`], originUrl);
  assert.equal(deleted.status, 0, deleted.stderr);
  const result = finish({ GX_TEST_LANDED: '1' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stderr, /remote head already landed in a merged PR/);
  assert.doesNotMatch(calls(), /^pr (create|merge)/m);
});

test('agent-branch-finish refuses an empty lane without a matching merged PR and keeps its branches', () => {
  const branch = 'agent/test-empty-lane';
  const { repoDir, finish, calls } = setupStaleRemoteLane(branch, { landed: true });
  const result = finish();
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr, /no commits beyond origin\/dev; refusing to push or open a PR/);
  assert.doesNotMatch(calls(), /^pr (create|merge)/m);
  assert.notEqual(runCmd('git', ['ls-remote', '--heads', 'origin', branch], repoDir).stdout.trim(), '');
  assert.equal(runCmd('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoDir).status, 0);
});

test('agent-branch-finish opens no PR from a stale remote head after a rejected push', () => {
  const { finish, calls } = setupStaleRemoteLane('agent/test-rejected-push', { landed: false });
  const result = finish();
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr, /refusing to open a PR from the stale remote head/);
  assert.doesNotMatch(calls(), /^pr (create|merge)/m);
});

test('agent-branch-finish still reuses an open PR when the push after auto-sync is rejected', () => {
  const { finish, calls } = setupStaleRemoteLane('agent/test-rejected-open', { landed: false });
  const result = finish({ GX_TEST_OPEN_PRS: '1' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(calls(), /^pr merge/m);
});

for (const [name, slug, changeLane] of [
  ['a new local commit', 'new-commit', (repoDir) => {
    commitFile(repoDir, 'unpushed.txt', 'unpushed\n', 'unpushed lane work');
  }],
  ['an amended local commit', 'amend', (repoDir) => {
    fs.writeFileSync(path.join(repoDir, 'stale-lane.txt'), 'amended lane\n');
    const result = runCmd('git', ['commit', '-a', '--amend', '--no-edit'], repoDir);
    assert.equal(result.status, 0, result.stderr);
  }],
  ['the local removal of a pushed commit', 'dropped', (repoDir) => {
    commitFile(repoDir, 'dropped.txt', 'dropped\n', 'dropped lane work');
    let result = runCmd('git', ['push'], repoDir);
    assert.equal(result.status, 0, result.stderr);
    result = runCmd('git', ['reset', '--hard', 'HEAD~1'], repoDir);
    assert.equal(result.status, 0, result.stderr);
  }],
]) {
  test(`agent-branch-finish refuses to merge an open PR missing ${name} after a rejected push`, () => {
    const branch = `agent/test-rejected-${slug}`;
    const { repoDir, finish, calls } = setupStaleRemoteLane(branch, { landed: false });
    let result = runCmd('git', ['checkout', branch], repoDir);
    assert.equal(result.status, 0, result.stderr);
    changeLane(repoDir);
    result = runCmd('git', ['checkout', 'dev'], repoDir);
    assert.equal(result.status, 0, result.stderr);

    result = finish({ GX_TEST_OPEN_PRS: '1' });
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(result.stderr, /refusing to merge the stale remote head/);
    assert.doesNotMatch(calls(), /^pr (create|merge)/m);
  });
}

test('agent-branch-finish reports why a merged branch still checked out in another worktree is kept', () => {
  const { repoDir } = createBootstrappedRepo({ committed: true });
  attachOriginRemote(repoDir);
  const branch = 'agent/test-pr-active-worktree';
  const worktree = path.join(fs.realpathSync(repoDir), '.omx', 'agent-worktrees', 'active-worktree');
  const added = runCmd('git', ['worktree', 'add', '-b', branch, worktree, 'dev'], repoDir);
  assert.equal(added.status, 0, added.stderr);
  commitFile(worktree, 'active-worktree.txt', 'merged work\n', 'merged work');

  const squash = runCmd('git', ['merge', '--squash', branch], repoDir);
  assert.equal(squash.status, 0, squash.stderr);
  commitAll(repoDir, 'squash merge active worktree changes', { allowProtectedBaseWrite: true });
  const pushed = runHumanCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.equal(runCmd('git', ['diff', '--quiet', 'dev', branch], repoDir).status, 0);
  assert.equal(runCmd('git', ['merge-base', '--is-ancestor', branch, 'dev'], repoDir).status, 1);

  const procRoot = path.join(repoDir, '.git', 'fake-proc');
  fs.mkdirSync(path.join(procRoot, '123'), { recursive: true });
  fs.symlinkSync(worktree, path.join(procRoot, '123', 'cwd'));
  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "pr" && "$2" == "list" && " $* " == *" --json state,mergedAt,url,headRefOid "* ]]; then
  printf 'MERGED\\x1f2026-04-22T21:37:13Z\\x1fhttps://example.test/pr/active-worktree\\n'
  exit 0
fi
exit 1
`);

  const finish = runBranchFinish(['--branch', branch, '--base', 'dev', '--mode', 'pr', '--cleanup'], repoDir, {
    GUARDEX_GH_BIN: fakeGhPath,
    GUARDEX_PROC_DIR: procRoot,
  });

  assert.equal(finish.status, 0, finish.stderr || finish.stdout);
  assert.match(finish.stdout, /Skipping live process worktree/);
  assert.ok(finish.stderr.includes(`still checked out in worktree '${worktree}'`), finish.stderr);
  assert.match(finish.stderr, /gx cleanup --base dev --branch agent\/test-pr-active-worktree/);
  assert.doesNotMatch(finish.stderr, /commits that never landed|git branch -D/);
  assert.doesNotMatch(finish.stdout, /commits not in/);
  assert.equal(runCmd('git', ['branch', '--show-current'], worktree).stdout.trim(), branch);
});

test('agent-branch-finish cleanup is idempotent after merged PR already pruned branch and worktree', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', '-b', 'agent/test-pr-already-cleaned'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'already-cleaned.txt', 'already cleaned\n', 'already cleaned change');
  result = runCmd('git', ['push', '-u', 'origin', 'agent/test-pr-already-cleaned'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['checkout', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['branch', '-D', 'agent/test-pr-already-cleaned'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['push', 'origin', '--delete', 'agent/test-pr-already-cleaned'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "pr" && "$2" == "list" ]]; then
  if [[ " $* " == *" --state merged "* ]] && [[ " $* " == *" --head agent/test-pr-already-cleaned "* ]] && [[ " $* " == *" --base dev "* ]]; then
    printf 'MERGED\\x1f2026-04-25T11:03:00Z\\x1fhttps://example.test/pr/already-cleaned\\n'
    exit 0
  fi
  echo "unexpected gh pr list args: $*" >&2
  exit 1
fi
if [[ "$1" == "pr" && ( "$2" == "create" || "$2" == "merge" || "$2" == "view" ) ]]; then
  echo "already-cleaned rerun should not call gh pr $2" >&2
  exit 1
fi
echo "unexpected gh args: $*" >&2
exit 1
`);

  const finish = runBranchFinish(
    ['--branch', 'agent/test-pr-already-cleaned', '--base', 'dev', '--mode', 'pr', '--cleanup'],
    repoDir,
    { GUARDEX_GH_BIN: fakeGhPath },
  );
  assert.equal(finish.status, 0, finish.stderr || finish.stdout);
  assert.match(
    finish.stderr,
    /Local source branch 'agent\/test-pr-already-cleaned' is already absent, but a merged PR exists; continuing cleanup\./,
  );
  assert.match(
    finish.stderr,
    /Merged PR: https:\/\/example\.test\/pr\/already-cleaned/,
  );
  assert.match(
    finish.stdout,
    /Merged 'agent\/test-pr-already-cleaned' into 'dev' via pr flow and found source branch\/worktree already cleaned\./,
  );
});


test('branch finish removes its clean detached worktree after the finish worker exits', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  const agentWorktreePath = path.join(repoDir, '.omx', 'agent-worktrees', 'agent__active-cleanup');
  result = runCmd(
    'git',
    ['worktree', 'add', '-b', 'agent/test-active-worktree-cleanup', agentWorktreePath, 'dev'],
    repoDir,
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);

  fs.writeFileSync(path.join(agentWorktreePath, 'active-worktree-cleanup.txt'), 'cleanup from active worktree\n', 'utf8');
  result = runCmd(
    'git',
    ['add', 'active-worktree-cleanup.txt'],
    agentWorktreePath,
  );
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '--no-verify', '-m', 'active worktree cleanup change'], agentWorktreePath);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', '-u', 'origin', 'agent/test-active-worktree-cleanup'], agentWorktreePath);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const agentSubdir = path.join(agentWorktreePath, 'nested', 'cwd');
  fs.mkdirSync(agentSubdir, { recursive: true });

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ " $* " == *" --json body "* ]]; then
    echo ""
    exit 0
  fi
  if [[ " $* " == *" --json url "* ]]; then
    echo "https://example.test/pr/active-cleanup"
    exit 0
  fi
  echo "unexpected gh pr view args: $*" >&2
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "merge" ]]; then
  exit 0
fi
echo "unexpected gh args: $*" >&2
exit 1
`);

  const finish = runBranchFinish(
    ['--target', agentWorktreePath, '--base', 'dev', '--mode', 'pr', '--cleanup'],
    agentSubdir,
    { GUARDEX_GH_BIN: fakeGhPath },
  );
  assert.equal(finish.status, 0, finish.stderr || finish.stdout);
  assert.match(
    finish.stdout,
    /Merged 'agent\/test-active-worktree-cleanup' into 'dev' via pr flow and cleaned source branch\/worktree\./,
  );

  result = runCmd('git', ['show-ref', '--verify', '--quiet', 'refs/heads/agent/test-active-worktree-cleanup'], repoDir);
  assert.notEqual(result.status, 0, 'agent branch should be deleted locally');
  result = runCmd('git', ['ls-remote', '--heads', 'origin', 'agent/test-active-worktree-cleanup'], repoDir);
  assert.equal(result.stdout.trim(), '', 'agent branch should be deleted on origin');
  assert.match(
    finish.stdout,
    /(Removed finished detached worktree after finish worker exit|Scheduled finished worktree cleanup after active processes leave):/,
  );
  const cleanupDeadline = Date.now() + 5_000;
  while (fs.existsSync(agentWorktreePath) && Date.now() < cleanupDeadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  assert.equal(fs.existsSync(agentWorktreePath), false, 'successful cleanup should remove the detached worktree');
  assert.doesNotMatch(
    runCmd('git', ['worktree', 'list', '--porcelain'], repoDir).stdout,
    new RegExp(escapeRegexLiteral(agentWorktreePath)),
    'successful cleanup should remove the worktree registration',
  );
});


test('agent-branch-finish waits for required checks in PR mode and merges when ready', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', '-b', 'agent/test-pr-wait-merge'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'agent-pr-wait.txt', 'agent wait merge\n', 'agent wait merge change');

  // State file lives outside the repo so git ls-files never sees it as untracked.
  const ghMergeState = path.join(path.dirname(repoDir), '.finish-gh-merge-attempts');
  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ " $* " == *" --json body "* ]]; then
    echo ""
    exit 0
  fi
  if [[ " $* " == *" --json url "* ]]; then
    echo "https://example.test/pr/2"
    exit 0
  fi
  if [[ " $* " == *" --json state,mergedAt,url "* ]]; then
    attempts=0
    if [[ -f "${'${GUARDEX_TEST_GH_MERGE_STATE}'}" ]]; then
      attempts="$(cat "${'${GUARDEX_TEST_GH_MERGE_STATE}'}")"
    fi
    if [[ "$attempts" -ge 2 ]]; then
      echo -e "MERGED\\x1f2026-04-12T00:00:00Z\\x1fhttps://example.test/pr/2"
    else
      echo -e "OPEN\\x1f\\x1fhttps://example.test/pr/2"
    fi
    exit 0
  fi
  echo "unexpected gh pr view args: $*" >&2
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "merge" ]]; then
  attempts=0
  if [[ -f "${'${GUARDEX_TEST_GH_MERGE_STATE}'}" ]]; then
    attempts="$(cat "${'${GUARDEX_TEST_GH_MERGE_STATE}'}")"
  fi
  attempts=$((attempts + 1))
  echo "$attempts" > "${'${GUARDEX_TEST_GH_MERGE_STATE}'}"
  if [[ "$attempts" -lt 2 ]]; then
    echo "Required status check \\"test (node 22)\\" is expected." >&2
    exit 1
  fi
  exit 0
fi
echo "unexpected gh args: $*" >&2
exit 1
`);

  const finish = runBranchFinish(
    [
      '--branch',
      'agent/test-pr-wait-merge',
      '--mode',
      'pr',
      '--cleanup',
      '--wait-for-merge',
      '--wait-timeout-seconds',
      '60',
      '--wait-poll-seconds',
      '0',
    ],
    repoDir,
    {
      GUARDEX_GH_BIN: fakeGhPath,
      GUARDEX_TEST_GH_MERGE_STATE: ghMergeState,
    },
  );
  assert.equal(finish.status, 0, finish.stderr || finish.stdout);
  assert.equal(fs.readFileSync(ghMergeState, 'utf8').trim(), '2', 'finish flow should retry merge until checks are ready');
  assert.match(
    finish.stdout,
    /Merged 'agent\/test-pr-wait-merge' into 'dev' via pr flow and cleaned source branch\/worktree\./,
  );

  result = runCmd('git', ['show-ref', '--verify', '--quiet', 'refs/heads/agent/test-pr-wait-merge'], repoDir);
  assert.notEqual(result.status, 0, 'agent branch should be deleted locally after wait+merge cleanup');
  result = runCmd('git', ['ls-remote', '--heads', 'origin', 'agent/test-pr-wait-merge'], repoDir);
  assert.equal(result.stdout.trim(), '', 'agent branch should be deleted on origin after wait+merge cleanup');
});


test('agent-branch-finish defaults bare PR finish to wait, cleanup, and base refresh', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', '-b', 'agent/test-pr-default-wait-cleanup'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'agent-pr-default.txt', 'agent default wait cleanup\n', 'agent default wait cleanup change');

  const auxWorktree = path.join(path.dirname(repoDir), 'aux-default-pr-dev');
  result = runCmd('git', ['worktree', 'add', auxWorktree, 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  // State file lives outside the repo so git ls-files never sees it as untracked.
  const ghMergeState = path.join(path.dirname(repoDir), '.finish-gh-default-merge-attempts');
  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ " $* " == *" --json body "* ]]; then
    echo ""
    exit 0
  fi
  if [[ " $* " == *" --json url "* ]]; then
    echo "https://example.test/pr/default"
    exit 0
  fi
  if [[ " $* " == *" --json state,mergedAt,url "* ]]; then
    attempts=0
    if [[ -f "${'${GUARDEX_TEST_GH_MERGE_STATE}'}" ]]; then
      attempts="$(cat "${'${GUARDEX_TEST_GH_MERGE_STATE}'}")"
    fi
    if [[ "$attempts" -ge 2 ]]; then
      echo -e "MERGED\\x1f2026-05-11T00:00:00Z\\x1fhttps://example.test/pr/default"
    else
      echo -e "OPEN\\x1f\\x1fhttps://example.test/pr/default"
    fi
    exit 0
  fi
  echo "unexpected gh pr view args: $*" >&2
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "merge" ]]; then
  attempts=0
  if [[ -f "${'${GUARDEX_TEST_GH_MERGE_STATE}'}" ]]; then
    attempts="$(cat "${'${GUARDEX_TEST_GH_MERGE_STATE}'}")"
  fi
  attempts=$((attempts + 1))
  echo "$attempts" > "${'${GUARDEX_TEST_GH_MERGE_STATE}'}"
  if [[ "$attempts" -lt 2 ]]; then
    echo "Required status check \\"test (node 22)\\" is expected." >&2
    exit 1
  fi
  git push origin "$3:dev" >/dev/null 2>&1
  exit 0
fi
echo "unexpected gh args: $*" >&2
exit 1
`);

  const finish = runBranchFinish(
    [
      '--branch',
      'agent/test-pr-default-wait-cleanup',
      '--mode',
      'pr',
      '--wait-timeout-seconds',
      '60',
      '--wait-poll-seconds',
      '0',
    ],
    repoDir,
    {
      GUARDEX_GH_BIN: fakeGhPath,
      GUARDEX_TEST_GH_MERGE_STATE: ghMergeState,
    },
  );
  assert.equal(finish.status, 0, finish.stderr || finish.stdout);
  assert.equal(fs.readFileSync(ghMergeState, 'utf8').trim(), '2', 'bare PR finish should wait and retry merge by default');
  assert.match(finish.stdout, /Merged 'agent\/test-pr-default-wait-cleanup' into 'dev' via pr flow and cleaned source branch\/worktree\./);
  assert.match(finish.stdout, /Refreshed local dev worktree with 'git pull --ff-only origin dev': /);
  assert.equal(fs.existsSync(auxWorktree), true, 'default cleanup should keep the checked-out dev worktree');
  assert.equal(
    fs.existsSync(path.join(repoDir, 'agent-pr-default.txt')),
    true,
    'clean local dev checkout should be refreshed after PR merge',
  );

  result = runCmd('git', ['show-ref', '--verify', '--quiet', 'refs/heads/agent/test-pr-default-wait-cleanup'], repoDir);
  assert.notEqual(result.status, 0, 'default cleanup should delete the local agent branch');
  result = runCmd('git', ['ls-remote', '--heads', 'origin', 'agent/test-pr-default-wait-cleanup'], repoDir);
  assert.equal(result.stdout.trim(), '', 'default cleanup should delete the remote agent branch');
});


test('agent-branch-finish guarded-pulls dirty local base worktree when Git can preserve edits', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', '-b', 'agent/test-dirty-base-refresh-warning'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'agent-dirty-base-refresh.txt', 'agent dirty base refresh\n', 'agent dirty base refresh change');

  const auxWorktree = path.join(path.dirname(repoDir), 'aux-dirty-dev');
  result = runCmd('git', ['worktree', 'add', auxWorktree, 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  fs.writeFileSync(path.join(auxWorktree, 'package.json'), '{"dirty":true}\n', 'utf8');

  const finish = runBranchFinish(
    ['--branch', 'agent/test-dirty-base-refresh-warning', '--base', 'dev', '--direct-only', '--no-cleanup'],
    repoDir,
  );
  assert.equal(finish.status, 0, finish.stderr || finish.stdout);
  assert.match(
    finish.stdout,
    /Refreshed local dev worktree with 'git pull --ff-only origin dev': /,
  );
  assert.equal(
    fs.existsSync(path.join(auxWorktree, 'agent-dirty-base-refresh.txt')),
    true,
    'dirty local dev worktree should still fast-forward when Git can preserve local edits',
  );
  assert.equal(
    fs.readFileSync(path.join(auxWorktree, 'package.json'), 'utf8'),
    '{"dirty":true}\n',
    'guarded pull must preserve unrelated dirty local edits',
  );
});


test('agent-branch-finish leaves dirty local base worktree untouched when guarded pull would overwrite', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', '-b', 'agent/test-dirty-base-refresh-conflict'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'package.json', '{"from":"agent"}\n', 'agent conflicting package change');

  const auxWorktree = path.join(path.dirname(repoDir), 'aux-dirty-conflict-dev');
  result = runCmd('git', ['worktree', 'add', auxWorktree, 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  fs.writeFileSync(path.join(auxWorktree, 'package.json'), '{"dirty":true}\n', 'utf8');

  const finish = runBranchFinish(
    ['--branch', 'agent/test-dirty-base-refresh-conflict', '--base', 'dev', '--direct-only', '--no-cleanup'],
    repoDir,
  );
  assert.equal(finish.status, 0, finish.stderr || finish.stdout);
  assert.match(
    finish.stderr,
    /Warning: failed to refresh local dev worktree with 'git pull --ff-only origin dev': /,
  );
  assert.equal(
    fs.readFileSync(path.join(auxWorktree, 'package.json'), 'utf8'),
    '{"dirty":true}\n',
    'guarded pull must leave conflicting dirty local edits untouched',
  );
});


test('cleanup command removes merged agent branch/worktree and remote ref', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const worktreePath = path.join(repoDir, '.omx', 'agent-worktrees', 'agent__cleanup-branch');
  result = runCmd('git', ['worktree', 'add', '-b', 'agent/test-cleanup', worktreePath, 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['-C', worktreePath, 'push', '-u', 'origin', 'agent/test-cleanup'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runNode(['cleanup', '--target', repoDir, '--branch', 'agent/test-cleanup'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const localBranch = runCmd('git', ['show-ref', '--verify', '--quiet', 'refs/heads/agent/test-cleanup'], repoDir);
  assert.notEqual(localBranch.status, 0, 'cleanup should remove local branch');
  const remoteBranch = runCmd('git', ['ls-remote', '--heads', 'origin', 'agent/test-cleanup'], repoDir);
  assert.equal(remoteBranch.stdout.trim(), '', 'cleanup should remove remote branch');
  assert.equal(fs.existsSync(worktreePath), false, 'cleanup should remove worktree');
});


test('cleanup preserves clean unmerged worktrees by default and prunes them only on explicit request', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const worktreePath = path.join(repoDir, '.omx', 'agent-worktrees', 'agent__cleanup-keep-branch');
  result = runCmd('git', ['worktree', 'add', '-b', 'agent/test-cleanup-keep-branch', worktreePath, 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  fs.writeFileSync(path.join(worktreePath, 'feature.txt'), 'feature branch commit\n', 'utf8');
  result = runCmd('git', ['-C', worktreePath, 'add', 'feature.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['-C', worktreePath, 'commit', '-m', 'feature commit'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runNode(['cleanup', '--target', repoDir, '--branch', 'agent/test-cleanup-keep-branch', '--keep-remote'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.existsSync(worktreePath), true, 'cleanup should preserve clean unmerged worktrees by default');

  result = runNode(
    [
      'cleanup',
      '--target',
      repoDir,
      '--branch',
      'agent/test-cleanup-keep-branch',
      '--keep-remote',
      '--prune-clean-worktrees',
    ],
    repoDir,
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.existsSync(worktreePath), false, 'explicit clean-worktree pruning should remove it');

  const localBranch = runCmd('git', ['show-ref', '--verify', '--quiet', 'refs/heads/agent/test-cleanup-keep-branch'], repoDir);
  assert.equal(localBranch.status, 0, 'cleanup should keep unmerged local branch');
});


test('cleanup command removes merged work branches after opting into clean linked worktree cleanup', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const worktreePath = path.join(path.dirname(repoDir), `${path.basename(repoDir)}-external-clean-worktree`);
  result = runCmd('git', ['worktree', 'add', '-b', 'work/external-clean-worktree', worktreePath, 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runNode(['cleanup', '--target', repoDir, '--keep-remote'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.existsSync(worktreePath), true, 'external linked worktree should require explicit opt-in');

  result = runNode(
    ['cleanup', '--target', repoDir, '--keep-remote', '--include-clean-linked-worktrees'],
    repoDir,
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.existsSync(worktreePath), false, 'clean linked worktree should be removed');

  const branchResult = runCmd(
    'git',
    ['show-ref', '--verify', '--quiet', 'refs/heads/work/external-clean-worktree'],
    repoDir,
  );
  assert.notEqual(branchResult.status, 0, 'cleanup should remove the merged work branch');
});


test('cleanup command can remove squash-merged agent branches via merged PR detection', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const worktreePath = path.join(repoDir, '.omx', 'agent-worktrees', 'agent__cleanup-pr-merged');
  result = runCmd('git', ['worktree', 'add', '-b', 'agent/test-cleanup-pr-merged', worktreePath, 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  fs.writeFileSync(path.join(worktreePath, 'feature.txt'), 'feature branch commit\n', 'utf8');
  result = runCmd('git', ['-C', worktreePath, 'add', 'feature.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['-C', worktreePath, 'commit', '-m', 'feature commit'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  // A squash-merged PR's head is the lane tip; gh reports name + head SHA.
  const laneTip = runCmd('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], repoDir).stdout.trim();
  const { fakePath: fakeGhPath } = createFakeGhScript(
    'if [[ "$1" == "pr" && "$2" == "list" ]]; then\n' +
      `  printf '%s %s\\n' "agent/test-cleanup-pr-merged" "${laneTip}"\n` +
      '  exit 0\n' +
      'fi\n' +
      'exit 1',
  );

  result = runNodeWithEnv(
    [
      'cleanup',
      '--target',
      repoDir,
      '--branch',
      'agent/test-cleanup-pr-merged',
      '--keep-remote',
      '--keep-clean-worktrees',
      '--include-pr-merged',
    ],
    repoDir,
    { GUARDEX_GH_BIN: fakeGhPath },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const localBranch = runCmd('git', ['show-ref', '--verify', '--quiet', 'refs/heads/agent/test-cleanup-pr-merged'], repoDir);
  assert.notEqual(localBranch.status, 0, 'cleanup should remove merged PR local branch');
  assert.equal(fs.existsSync(worktreePath), false, 'cleanup should remove merged PR worktree');
});


test('cleanup --include-merged-linked-worktrees reclaims only MERGED agent lanes outside the managed dirs', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const git = (args, cwd = repoDir) => {
    const out = runCmd('git', args, cwd);
    assert.equal(out.status, 0, out.stderr || out.stdout);
    return String(out.stdout || '').trim();
  };
  // Sibling dirs, like agents' ../repo-wt-* lanes — outside .omx/agent-worktrees.
  const sibling = (name) => path.join(path.dirname(repoDir), `${path.basename(repoDir)}-${name}`);
  const mergedWt = sibling('wt-merged');
  const unmergedWt = sibling('wt-unmerged');
  const foreignWt = sibling('wt-foreign');
  // Merged by ancestry: the lane tip is already on dev.
  git(['worktree', 'add', '-b', 'agent/test-linked-merged', mergedWt, 'dev']);
  // Clean but NOT merged: one commit dev does not have.
  git(['worktree', 'add', '-b', 'agent/test-linked-unmerged', unmergedWt, 'dev']);
  fs.writeFileSync(path.join(unmergedWt, 'wip.txt'), 'wip\n', 'utf8');
  git(['add', 'wip.txt'], unmergedWt);
  git(['commit', '-m', 'unmerged work'], unmergedWt);
  // Merged but not an agent lane (a person's own worktree).
  git(['worktree', 'add', '-b', 'feature/test-linked-foreign', foreignWt, 'dev']);

  const run = (extra) =>
    runNode(
      ['cleanup', '--target', repoDir, '--base', 'dev', '--keep-remote', '--no-include-pr-merged', ...extra],
      repoDir,
    );

  // Without the flag nothing outside the managed dirs is touched.
  result = run(['--prune-clean-worktrees']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.existsSync(mergedWt), true, 'linked lanes are ignored without the flag');

  result = run(['--prune-clean-worktrees', '--include-merged-linked-worktrees']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.existsSync(mergedWt), false, 'a merged linked agent lane is reclaimed');
  assert.equal(fs.existsSync(unmergedWt), true, 'a clean but unmerged linked lane is kept');
  assert.equal(fs.existsSync(foreignWt), true, 'a non-agent linked worktree is kept');

  for (const wt of [unmergedWt, foreignWt]) {
    runCmd('git', ['worktree', 'remove', '--force', wt], repoDir);
  }
});

test('cleanup --include-merged-linked-worktrees with PR detection reclaims squash-merged agent and non-agent worktrees, keeping the non-agent branch', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const git = (args, cwd = repoDir) => {
    const out = runCmd('git', args, cwd);
    assert.equal(out.status, 0, out.stderr || out.stdout);
    return String(out.stdout || '').trim();
  };
  const sibling = (name) => path.join(path.dirname(repoDir), `${path.basename(repoDir)}-${name}`);
  const agentWt = sibling('wt-squashed');
  const foreignWt = sibling('wt-foreign-pr');
  // Both carry a commit dev lacks, so only PR detection can call them merged.
  for (const [branch, wt] of [
    ['agent/test-linked-squashed', agentWt],
    ['feature/test-linked-foreign-pr', foreignWt],
  ]) {
    git(['worktree', 'add', '-b', branch, wt, 'dev']);
    fs.writeFileSync(path.join(wt, 'work.txt'), `${branch}\n`, 'utf8');
    git(['add', 'work.txt'], wt);
    git(['commit', '-m', `work on ${branch}`], wt);
  }
  const agentTip = git(['rev-parse', 'HEAD'], agentWt);
  const foreignTip = git(['rev-parse', 'HEAD'], foreignWt);
  const { fakePath: fakeGhPath } = createFakeGhScript(
    'if [[ "$1" == "pr" && "$2" == "list" ]]; then\n' +
      `  printf '%s %s\\n' "agent/test-linked-squashed" "${agentTip}"\n` +
      `  printf '%s %s\\n' "feature/test-linked-foreign-pr" "${foreignTip}"\n` +
      '  exit 0\n' +
      'fi\n' +
      'exit 1',
  );

  result = runNodeWithEnv(
    [
      'cleanup',
      '--target',
      repoDir,
      '--base',
      'dev',
      '--keep-remote',
      '--include-pr-merged',
      '--prune-clean-worktrees',
      '--include-merged-linked-worktrees',
    ],
    repoDir,
    { GUARDEX_GH_BIN: fakeGhPath },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.existsSync(agentWt), false, 'a squash-merged linked agent lane is reclaimed');
  assert.equal(fs.existsSync(foreignWt), false, 'a PR-merged non-agent linked worktree is reclaimed');
  assert.equal(
    git(['branch', '--list', 'feature/test-linked-foreign-pr']),
    'feature/test-linked-foreign-pr',
    'the non-agent branch itself is never deleted',
  );
});

test('cleanup --include-merged-linked-worktrees keeps non-agent worktrees with advanced, unmerged or protected branches and says why', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const git = (args, cwd = repoDir) => {
    const out = runCmd('git', args, cwd);
    assert.equal(out.status, 0, out.stderr || out.stdout);
    return String(out.stdout || '').trim();
  };
  const sibling = (name) => path.join(path.dirname(repoDir), `${path.basename(repoDir)}-${name}`);
  const advancedWt = sibling('wt-advanced');
  const noPrWt = sibling('wt-no-pr');
  const releaseWt = sibling('wt-release');
  const commitIn = (wt, name) => {
    fs.writeFileSync(path.join(wt, `${name}.txt`), `${name}\n`, 'utf8');
    git(['add', `${name}.txt`], wt);
    git(['commit', '-m', name], wt);
    return git(['rev-parse', 'HEAD'], wt);
  };
  git(['worktree', 'add', '-b', 'feature/test-advanced', advancedWt, 'dev']);
  const mergedHead = commitIn(advancedWt, 'merged-part');
  commitIn(advancedWt, 'pushed-after-merge');
  git(['worktree', 'add', '-b', 'feature/test-no-pr', noPrWt, 'dev']);
  commitIn(noPrWt, 'no-pr');
  // Re-created name: an old feature/test-recreated PR merged, then the branch
  // was re-made off dev with no commits — its tip is an ancestor of that head.
  const recreatedWt = sibling('wt-recreated');
  git(['worktree', 'add', '-b', 'feature/test-recreated', recreatedWt, 'dev']);
  const recreatedOldHead = commitIn(recreatedWt, 'old-feature');
  git(['reset', '--hard', 'dev'], recreatedWt);
  git(['worktree', 'add', '-b', 'release/test-1', releaseWt, 'dev']);
  const releaseTip = commitIn(releaseWt, 'release');
  const { fakePath: fakeGhPath } = createFakeGhScript(
    'if [[ "$1" == "pr" && "$2" == "list" ]]; then\n' +
      `  printf '%s %s\\n' "feature/test-advanced" "${mergedHead}"\n` +
      `  printf '%s %s\\n' "release/test-1" "${releaseTip}"\n` +
      `  printf '%s %s\\n' "feature/test-recreated" "${recreatedOldHead}"\n` +
      '  exit 0\n' +
      'fi\n' +
      'exit 1',
  );

  result = runNodeWithEnv(
    [
      'cleanup',
      '--target',
      repoDir,
      '--base',
      'dev',
      '--keep-remote',
      '--include-pr-merged',
      '--prune-clean-worktrees',
      '--include-merged-linked-worktrees',
    ],
    repoDir,
    { GUARDEX_GH_BIN: fakeGhPath },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.existsSync(advancedWt), true, 'commits after the merged PR head keep the worktree');
  assert.equal(fs.existsSync(noPrWt), true, 'a non-agent worktree without a merged PR is kept');
  assert.equal(fs.existsSync(releaseWt), true, 'a protected long-lived branch is never reclaimed');
  assert.equal(fs.existsSync(recreatedWt), true, 'a re-created branch name with no new commits is kept');
  const out = `${result.stdout}\n${result.stderr}`;
  assert.match(out, /Keeping non-agent linked worktree \(tip is not a merged PR head for feature\/test-no-pr\)/);

  for (const wt of [advancedWt, noPrWt, releaseWt, recreatedWt]) {
    runCmd('git', ['worktree', 'remove', '--force', wt], repoDir);
  }
});

test('cleanup command watch mode defaults to 60-minute idle threshold and supports one-cycle execution', () => {
  const repoDir = initRepo();
  const resultSetup = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(resultSetup.status, 0, resultSetup.stderr || resultSetup.stdout);
  seedCommit(repoDir);

  const result = runNode(
    ['cleanup', '--target', repoDir, '--watch', '--once', '--interval', '15', '--max-branches', '1'],
    repoDir,
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Cleanup watch cycle=1 \(interval=15s, idleMinutes=60, maxBranches=1\)\./);
});

});
