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

defineSpawnSuite('doctor integration suite', () => {

test('doctor warns when required system tool dependencies are missing', () => {
  const repoDir = initRepo();

  const result = runNodeWithEnv(['doctor', '--target', repoDir], repoDir, {
    GUARDEX_RTK_BIN: 'rtk-command-not-found-for-test',
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Missing required system tool\(s\): rtk/);
  assert.match(result.stdout, /Install rtk: Install RTK and ensure `rtk` is on PATH\./);
  assert.doesNotMatch(result.stdout, /fff-mcp/);
});

test('doctor warns when GUARDEX_COMPRESS_CMD is set but the binary is missing (advisory, non-gating)', () => {
  const repoDir = initRepo();

  const result = runNodeWithEnv(['doctor', '--target', repoDir], repoDir, {
    GUARDEX_COMPRESS_CMD: 'guardex-no-such-compressor-zzz',
  });

  // Advisory only: a missing compressor must not flip doctor's exit code.
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(
    result.stdout,
    /Token compression: 'guardex-no-such-compressor-zzz' not found on PATH/,
  );
});

test('doctor reports a configured compressor and stays silent when unset', () => {
  const repoDir = initRepo();

  const present = runNodeWithEnv(['doctor', '--target', repoDir], repoDir, {
    GUARDEX_COMPRESS_CMD: 'tr a-z A-Z',
  });
  assert.equal(present.status, 0, present.stderr || present.stdout);
  assert.match(present.stdout, /Token compression: 'tr' configured\./);
  assert.doesNotMatch(present.stdout, /not found on PATH/);

  const unset = runNodeWithEnv(['doctor', '--target', repoDir], repoDir, {
    GUARDEX_COMPRESS_CMD: '',
  });
  assert.equal(unset.status, 0, unset.stderr || unset.stdout);
  assert.doesNotMatch(unset.stdout, /Token compression:/);
});

test('doctor --json includes the compression health field', () => {
  const repoDir = initRepo();

  const result = runNodeWithEnv(['doctor', '--target', repoDir, '--json'], repoDir, {
    GUARDEX_COMPRESS_CMD: 'guardex-no-such-compressor-zzz',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.compression, {
    configured: true,
    command: 'guardex-no-such-compressor-zzz',
    available: false,
  });
});

test('doctor --force <managed-path> rewrites only the named managed shim', () => {
  const repoDir = initRepo();

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const reviewScriptPath = path.join(repoDir, 'scripts', 'review-bot-watch.sh');
  const workflowPath = path.join(repoDir, '.github', 'workflows', 'ci.yml');
  fs.writeFileSync(reviewScriptPath, '#!/usr/bin/env bash\nprintf "custom review shim\\n"\n', 'utf8');
  fs.chmodSync(reviewScriptPath, 0o755);
  fs.writeFileSync(workflowPath, '# custom workflow\n', 'utf8');

  result = runNode(
    ['doctor', '--target', repoDir, '--force', 'scripts/review-bot-watch.sh'],
    repoDir,
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /Unknown option:/);
  const managedReviewShim = fs.readFileSync(reviewScriptPath, 'utf8');
  assert.match(managedReviewShim, /exec "\$node_bin" "\$GUARDEX_CLI_ENTRY" 'internal' 'run-shell' 'reviewBot' "\$@"/);
  assert.match(managedReviewShim, /exec "\$cli_bin" 'internal' 'run-shell' 'reviewBot' "\$@"/);
  assert.equal(fs.readFileSync(workflowPath, 'utf8'), '# custom workflow\n');
  assert.match(result.stdout, /skipped-conflict\s+\.github\/workflows\/ci\.yml/);
});


test('doctor refreshes existing managed AGENTS block by default', () => {
  const repoDir = initRepo();
  const legacyAgents = `# AGENTS

Project-specific guidance before managed block.

<!-- multiagent-safety:START -->
## Multi-Agent Execution Contract (multiagent-safety)
- legacy managed clause
<!-- multiagent-safety:END -->

Trailing project notes after managed block.
`;

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), legacyAgents, 'utf8');

  result = runNode(['doctor', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const currentAgents = fs.readFileSync(path.join(repoDir, 'AGENTS.md'), 'utf8');
  assert.match(currentAgents, /Project-specific guidance before managed block\./);
  assert.match(currentAgents, /Trailing project notes after managed block\./);
  assert.match(currentAgents, /GitGuardex is enabled by default/);
  assert.match(currentAgents, /GUARDEX_ON=0/);
  // Default refresh installs the minimal block (full contract is opt-in via --contract).
  assert.match(currentAgents, /## Multi-Agent Safety \(minimal\)/);
  assert.match(currentAgents, /gx branch finish .*--via-pr --wait-for-merge --cleanup/);
  assert.match(currentAgents, /Run `gx setup --contract`/);
  assert.doesNotMatch(currentAgents, /## Multi-Agent Execution Contract/);
  assert.doesNotMatch(currentAgents, /legacy managed clause/);
  assert.match(result.stdout, /refreshed gitguardex-managed block/);
});


test('setup --contract opts into the full contract; a later default refresh restores minimal', () => {
  const repoDir = initRepo();

  // Default install ships the minimal block, not the 171-line contract.
  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  let agents = fs.readFileSync(path.join(repoDir, 'AGENTS.md'), 'utf8');
  assert.match(agents, /## Multi-Agent Safety \(minimal\)/);
  assert.doesNotMatch(agents, /## Multi-Agent Execution Contract/);

  // Opt in: --contract upgrades the managed block to the full contract.
  result = runNode(['setup', '--target', repoDir, '--no-global-install', '--contract'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  agents = fs.readFileSync(path.join(repoDir, 'AGENTS.md'), 'utf8');
  assert.match(agents, /## Multi-Agent Execution Contract/);
  assert.doesNotMatch(agents, /## Multi-Agent Safety \(minimal\)/);

  // The full contract is not sticky: a later default run restores the token-light block.
  result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  agents = fs.readFileSync(path.join(repoDir, 'AGENTS.md'), 'utf8');
  assert.match(agents, /## Multi-Agent Safety \(minimal\)/);
  assert.doesNotMatch(agents, /## Multi-Agent Execution Contract/);
});


test('doctor on protected main auto-runs in a sandbox branch/worktree', () => {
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

  assert.equal(fs.existsSync(path.join(repoDir, 'scripts', 'agent-branch-finish.sh')), false);

  result = runNode(['doctor', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /doctor detected protected branch 'main'/);
  const createdBranch = extractCreatedBranch(result.stdout);
  assert.match(createdBranch, /^agent\/gx\/.+-gx-doctor$/);
  assert.equal(fs.existsSync(path.join(repoDir, 'scripts', 'agent-branch-finish.sh')), false);

  const rootStatus = runCmd('git', ['status', '--short', '--untracked-files=no'], repoDir);
  assert.equal(rootStatus.status, 0, rootStatus.stderr || rootStatus.stdout);
  assert.equal(rootStatus.stdout.trim(), '', 'protected main checkout should stay clean');

  const currentBranch = runCmd('git', ['branch', '--show-current'], repoDir);
  assert.equal(currentBranch.status, 0, currentBranch.stderr || currentBranch.stdout);
  assert.equal(currentBranch.stdout.trim(), 'main');
});


test('doctor keeps protected base checkout on main even if local starter script switches branches in-place', () => {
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

  const legacyStartScript = path.join(repoDir, 'scripts', 'agent-branch-start.sh');
  fs.writeFileSync(
    legacyStartScript,
    '#!/usr/bin/env bash\n' +
      'set -euo pipefail\n' +
      'branch_name="agent/legacy/doctor-in-place"\n' +
      'git checkout -B "$branch_name"\n' +
      'echo "[agent-branch-start] Created in-place branch: ${branch_name}"\n',
    'utf8',
  );
  fs.chmodSync(legacyStartScript, 0o755);

  result = runCmd('git', ['add', '-f', 'scripts/agent-branch-start.sh'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'simulate legacy in-place starter'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', 'origin', 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runNode(['doctor', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /doctor detected protected branch 'main'/);
  assert.match(extractCreatedBranch(result.stdout), /^agent\/gx\/.+-gx-doctor$/);

  const currentBranch = runCmd('git', ['branch', '--show-current'], repoDir);
  assert.equal(currentBranch.status, 0, currentBranch.stderr || currentBranch.stdout);
  assert.equal(currentBranch.stdout.trim(), 'main');
});


test('doctor on protected main syncs repaired stale lock state back to base workspace', () => {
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

  const lockPath = path.join(repoDir, '.omx', 'state', 'agent-file-locks.json');
  fs.writeFileSync(
    lockPath,
    JSON.stringify(
      {
        locks: {
          'package.json': {
            branch: 'agent/non-existent',
            claimed_at: '2026-01-01T00:00:00Z',
            allow_delete: false,
          },
        },
      },
      null,
      2,
    ) + '\n',
  );

  const scanBefore = runNode(['scan', '--target', repoDir], repoDir);
  assert.equal(scanBefore.status, 1, scanBefore.stderr || scanBefore.stdout);
  assert.match(scanBefore.stdout, /stale-branch-lock/);

  result = runNode(['doctor', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /doctor detected protected branch 'main'/);
  assert.match(
    result.stdout,
    /(?:Synced repaired lock registry back to protected branch workspace|Lock registry already synced in protected branch workspace)/,
  );

  const lockState = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.deepEqual(lockState.locks, {});

  const scanAfter = runNode(['scan', '--target', repoDir], repoDir);
  assert.equal(scanAfter.status, 0, scanAfter.stderr || scanAfter.stdout);
});


test('doctor on protected main bootstraps sandbox branch even before setup exists', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const result = runNode(['doctor', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /doctor detected protected branch 'main'/);
  assert.match(result.stdout, /\.omx scaffold/);
  const createdBranch = extractCreatedBranch(result.stdout);
  const createdWorktree = extractCreatedWorktree(result.stdout);
  assert.match(createdBranch, /^agent\/gx\/.+-gx-doctor$/);
  assert.equal(
    fs.existsSync(path.join(repoDir, 'scripts', 'guardex-env.sh')),
    true,
    'protected main checkout should regain zero-copy managed scripts',
  );
  assert.equal(fs.existsSync(path.join(repoDir, '.omx', 'state')), true);
  assert.equal(fs.existsSync(path.join(repoDir, '.omx', 'logs')), true);
  assert.equal(fs.existsSync(path.join(repoDir, '.omx', 'plans')), true);
  assert.equal(fs.existsSync(path.join(repoDir, '.omx', 'agent-worktrees')), true);
  assert.equal(fs.existsSync(path.join(repoDir, '.omc')), true);
  assert.equal(fs.existsSync(path.join(repoDir, '.omc', 'agent-worktrees')), true);
  assert.equal(fs.existsSync(path.join(repoDir, '.omx', 'notepad.md')), true);
  assert.equal(fs.existsSync(path.join(repoDir, '.omx', 'project-memory.json')), true);

  const rootStatus = runCmd('git', ['status', '--short', '--untracked-files=no'], repoDir);
  assert.equal(rootStatus.status, 0, rootStatus.stderr || rootStatus.stdout);
  assert.equal(rootStatus.stdout.trim(), '', 'protected main checkout should keep tracked files clean');

  const currentBranch = runCmd('git', ['branch', '--show-current'], repoDir);
  assert.equal(currentBranch.status, 0, currentBranch.stderr || currentBranch.stdout);
  assert.equal(currentBranch.stdout.trim(), 'main');
});


test('doctor on protected main auto-commits sandbox repairs and runs PR finish flow when gh is authenticated', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  attachOriginRemoteForBranch(repoDir, 'main');

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', 'origin', 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  fs.rmSync(path.join(repoDir, 'AGENTS.md'));
  result = runCmd('git', ['add', '-A'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'simulate drift remove agents'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', 'origin', 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "auth" && "$2" == "status" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ " $* " == *" --json body "* ]]; then
    echo ""
    exit 0
  fi
  if [[ " $* " == *" --json url "* ]]; then
    echo "https://example.test/pr/doctor-autofinish"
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

  result = runNodeWithEnv(['doctor', '--target', repoDir], repoDir, { GUARDEX_GH_BIN: fakeGhPath });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const doctorOutput = `${result.stdout}\n${result.stderr}`;
  assert.match(result.stdout, /Auto-committed doctor repairs in sandbox branch/);
  assert.match(result.stdout, /Auto-finish flow completed for sandbox branch/);
  assert.equal(
    fs.existsSync(path.join(repoDir, 'AGENTS.md')),
    false,
    'protected main checkout should stay untouched while sandbox finish flow delivers the repair',
  );
  const repairedRootGitignore = fs.readFileSync(path.join(repoDir, '.gitignore'), 'utf8');
  assertZeroCopyManagedGitignore(repairedRootGitignore);

  const createdBranch = extractCreatedBranch(result.stdout);
  const createdWorktree = extractCreatedWorktree(result.stdout);
  result = runCmd('git', ['show-ref', '--verify', '--quiet', `refs/heads/${createdBranch}`], repoDir);
  assert.notEqual(result.status, 0, 'doctor auto-finish should clean up the merged sandbox branch locally by default');
  result = runCmd('git', ['ls-remote', '--heads', 'origin', createdBranch], repoDir);
  assert.equal(result.stdout.trim(), '', 'doctor auto-finish should clean up the merged sandbox branch remotely by default');
  assert.equal(
    fs.existsSync(createdWorktree),
    false,
    'doctor auto-finish should remove the sandbox worktree after merge cleanup succeeds',
  );
  const worktreeList = runCmd('git', ['worktree', 'list', '--porcelain'], repoDir);
  assert.equal(worktreeList.status, 0, worktreeList.stderr || worktreeList.stdout);
  assert.doesNotMatch(
    worktreeList.stdout,
    new RegExp(`worktree ${escapeRegexLiteral(createdWorktree)}`),
    'doctor auto-finish should not leave the sandbox worktree registered after cleanup',
  );
  assert.doesNotMatch(
    doctorOutput,
    /Current worktree '.*' still exists because it is the active shell cwd/,
    'doctor should not finish from inside the sandbox cwd anymore',
  );

  const rootStatus = runCmd('git', ['status', '--short', '--untracked-files=no'], repoDir);
  assert.equal(rootStatus.status, 0, rootStatus.stderr || rootStatus.stdout);
  assert.equal(rootStatus.stdout.trim(), '', 'protected main checkout should stay clean');
});


test('doctor on protected main fails when sandbox PR is not merged', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  attachOriginRemoteForBranch(repoDir, 'main');

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', 'origin', 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  fs.rmSync(path.join(repoDir, 'AGENTS.md'));
  result = runCmd('git', ['add', '-A'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'simulate drift remove agents'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', 'origin', 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const ghLogPath = path.join(repoDir, 'gh-calls-unmerged.log');
  const { fakePath: fakeGhPath } = createFakeGhScript(`
echo "$*" >> "${ghLogPath}"
if [[ "$1" == "auth" && "$2" == "status" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ " $* " == *" --json body "* ]]; then
    echo ""
    exit 0
  fi
  if [[ " $* " == *" --json url "* ]]; then
    echo "https://example.test/pr/doctor-autofinish-unmerged"
    exit 0
  fi
  if [[ " $* " == *" --json state,mergedAt,url "* ]]; then
    printf "CLOSED\\x1f\\x1fhttps://example.test/pr/doctor-autofinish-unmerged\\n"
    exit 0
  fi
  echo "unexpected gh pr view args: $*" >&2
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "merge" ]]; then
  echo "X Pull request recodeecom/guardex#999 is not mergeable: the base branch policy prohibits the merge." >&2
  exit 1
fi
echo "unexpected gh args: $*" >&2
exit 1
`);

  result = runNodeWithEnv(['doctor', '--target', repoDir], repoDir, { GUARDEX_GH_BIN: fakeGhPath });
  assert.notEqual(result.status, 0, result.stderr || result.stdout);
  const ghCalls = fs.readFileSync(ghLogPath, 'utf8');
  assert.match(ghCalls, /pr merge/);
  assert.match(ghCalls, /pr view .* --json state,mergedAt,url/);
  assert.doesNotMatch(ghCalls, /pr merge .* --auto/);
  const combinedOutput = `${result.stdout}\n${result.stderr}`;
  assert.match(combinedOutput, /PR closed without merge; cannot continue auto-finish/);
  assert.match(combinedOutput, /\[gitguardex\] Auto-finish flow failed for sandbox branch/);
  assert.doesNotMatch(combinedOutput, /Auto-finish flow completed for sandbox branch/);
});


test('doctor rechecks PR history when the PR closes during auto-ship review', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  attachOriginRemoteForBranch(repoDir, 'main');
  prepareDoctorAutoFinishReadyBranch(repoDir);
  const { fakePath } = createFakeGhScript(`
if [[ "$1" == "--version" ]]; then exit 0; fi
if [[ "$1 $2" == "pr list" ]]; then
  state=OPEN
  if [[ -f .git/reviewed ]]; then state=CLOSED; fi
  printf '[{"number":42,"state":"%s","isCrossRepository":false}]' "$state"
  exit 0
fi
exit 1
`);
  const doctor = require.resolve('../package/gitguardex/src/doctor');
  const result = cp.spawnSync(process.execPath, ['-e', `
    const { autoFinishReadyAgentBranches } = require(process.argv[1]);
    const summary = autoFinishReadyAgentBranches(process.cwd(), {
      baseBranch: 'main',
      runReviewGate() { require('node:fs').writeFileSync('.git/reviewed', ''); },
    });
    console.log(JSON.stringify(summary));
  `, doctor], {
    cwd: repoDir, encoding: 'utf8',
    env: withGuardexHome({ GUARDEX_GH_BIN: fakePath, GUARDEX_AUTO_SHIP: '1' }),
  });
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.attempted, 0);
  assert.match(summary.details.join(' '), /PR #42 is CLOSED/);
});

test('doctor never resubmits retired branches or guesses when PR history is unavailable', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  const origin = attachOriginRemoteForBranch(repoDir, 'main');
  const { readyBranch } = prepareDoctorAutoFinishReadyBranch(repoDir);
  const remote = 'https://github.com/example/project.git';
  assert.equal(runHumanCmd('git', ['config', `url.${origin}.insteadOf`, remote], repoDir).status, 0);
  assert.equal(runHumanCmd('git', ['remote', 'set-url', 'origin', remote], repoDir).status, 0);
  const unavailable = runNodeWithEnv(
    ['doctor', '--target', repoDir, '--allow-protected-base-write'],
    repoDir, { GUARDEX_GH_BIN: path.join(repoDir, 'missing-gh') },
  );
  assert.match(unavailable.stdout + unavailable.stderr, /cannot verify GitHub PR history/);
  assert.equal(runCmd('git', ['rev-list', '--count', 'main..' + readyBranch], repoDir).stdout.trim(), '1');
  for (const suffix of ['closed', 'offline', 'invalid', 'zero', 'negative']) {
    const result = runHumanCmd('git', ['branch', 'agent/planner/' + suffix, readyBranch], repoDir);
    assert.equal(result.status, 0, result.stderr);
  }
  const { fakePath } = createFakeGhScript(`
if [[ "$1" == "--version" ]]; then exit 0; fi
if [[ "$1 $2" == "pr list" && "$*" == *"--base main"* && "$*" == *"--repo github.com/example/project "* ]]; then
  case "$*" in
    *"--head ${readyBranch} "*) echo '[{"number":14,"state":"OPEN","isCrossRepository":true},{"number":12,"state":"MERGED","isCrossRepository":false}]' ;;
    *"--head agent/planner/closed "*"--limit 100 "*)
      echo '${JSON.stringify(Array.from({ length: 100 }, (_, i) => ({
        number: 13 + i, state: 'CLOSED', isCrossRepository: i !== 0,
      })))}' ;;
    *"--head agent/planner/closed "*) echo '[]' ;;
    *"--head agent/planner/offline "*) exit 1 ;;
    *"--head agent/planner/zero "*) echo '[{"number":0,"state":"OPEN","isCrossRepository":false},{"number":12,"state":"MERGED","isCrossRepository":false}]' ;;
    *"--head agent/planner/negative "*) echo '[{"number":13,"state":"OPEN","isCrossRepository":false},{"number":-1,"state":"OPEN","isCrossRepository":false}]' ;;
    *) echo 'invalid' ;;
  esac
  exit 0
fi
exit 1
`);
  const result = runNodeWithEnv(
    ['doctor', '--target', repoDir, '--allow-protected-base-write', '--verbose-auto-finish'],
    repoDir, { GUARDEX_GH_BIN: fakePath, GH_REPO: 'example/wrong' },
  );
  const output = result.stdout + result.stderr;
  assert.match(output, /attempted=0, completed=0, skipped=6, failed=0/);
  assert.match(output, /PR #12 is MERGED/);
  assert.match(output, /PR #13 is CLOSED/);
  assert.match(output, /offline: unable to verify PR history/);
  assert.match(output, /invalid: unable to verify PR history/);
  assert.match(output, /zero: unable to verify PR history/);
  assert.match(output, /negative: unable to verify PR history/);
});

test('doctor auto-finishes clean pending agent branches against the current local base branch', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  const origin = attachOriginRemoteForBranch(repoDir, 'main');
  const { readyBranch } = prepareDoctorAutoFinishReadyBranch(repoDir, {
    taskName: 'doctor-ready-finish',
    fileName: 'doctor-ready-finish.txt',
  });

  const ghLogPath = path.join(repoDir, '.doctor-auto-finish-gh.log');
  const remote = 'https://github.com/example/project.git';
  assert.equal(runHumanCmd('git', ['config', `url.${origin}.insteadOf`, remote], repoDir).status, 0);
  assert.equal(runHumanCmd('git', ['remote', 'set-url', 'origin', remote], repoDir).status, 0);
  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1 $2" == "pr list" ]]; then
  if [[ "$*" == *"--limit 100 "* ]]; then
    echo '${JSON.stringify(Array.from({ length: 100 }, (_, i) => ({
      number: 115 - i, state: 'CLOSED', isCrossRepository: true,
    })))}'
    exit 0
  fi
  echo "expanded" >> "${ghLogPath}"
  echo '[{"number":15,"state":"CLOSED","isCrossRepository":true}]'
  exit 0
fi
LOG_PATH="${ghLogPath}"
if [[ "$1 $2" == "pr create" ]]; then echo "repo=$GH_REPO" >> "$LOG_PATH"; fi
echo "$*" >> "$LOG_PATH"
if [[ "$1" == "--version" ]]; then
  echo "gh version 2.0.0"
  exit 0
fi
if [[ "$1" == "auth" && "$2" == "status" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ " $* " == *" --json body "* ]]; then
    echo ""
    exit 0
  fi
  if [[ " $* " == *" --json url "* ]]; then
    echo "https://example.test/pr/doctor-auto-finish-ready"
    exit 0
  fi
  if [[ " $* " == *" --json state,mergedAt,url "* ]]; then
    printf "OPEN\\x1f\\x1f%s\\n" "https://example.test/pr/doctor-auto-finish-ready"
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

  result = runNodeWithEnv(['doctor', '--target', repoDir], repoDir, {
    GUARDEX_GH_BIN: fakeGhPath,
    GH_REPO: 'example/wrong',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const combinedOutput = `${result.stdout}\n${result.stderr}`;
  assert.match(combinedOutput, /Auto-finish sweep \(base=main\): attempted=1, completed=1, skipped=\d+, failed=0/);
  assert.match(combinedOutput, /\[done\] agent\/planner\/.*doctor-ready-finish.*: auto-finish completed\./);

  const ghCalls = fs.readFileSync(ghLogPath, 'utf8');
  assert.match(ghCalls, /expanded/);
  assert.match(ghCalls, /repo=github\.com\/example\/project/);
  assert.match(ghCalls, /pr create/);
  assert.match(ghCalls, /pr merge/);

  result = runCmd('git', ['show-ref', '--verify', '--quiet', `refs/heads/${readyBranch}`], repoDir);
  assert.notEqual(result.status, 0, 'doctor auto-finish should remove local ready branch');
  result = runCmd('git', ['ls-remote', '--heads', 'origin', readyBranch], repoDir);
  assert.equal(result.stdout.trim(), '', 'doctor auto-finish should remove remote ready branch');
});


test('doctor auto-finish preserves each lane recorded base instead of forcing the protected checkout base', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  attachOriginRemoteForBranch(repoDir, 'main');

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  commitAll(repoDir, 'apply gx setup', { allowProtectedBaseWrite: true });
  result = runHumanCmd('git', ['push', 'origin', 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runHumanCmd('git', ['branch', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runHumanCmd('git', ['push', '-u', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runBranchStart(['doctor-lane-base', 'planner', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const readyBranch = extractCreatedBranch(result.stdout);
  const readyWorktree = extractCreatedWorktree(result.stdout);
  const fileName = 'doctor-lane-base.txt';
  fs.writeFileSync(path.join(readyWorktree, fileName), 'lane-specific base\n', 'utf8');
  result = runHumanCmd('git', ['add', fileName], readyWorktree);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runHumanCmd('git', ['commit', '--no-verify', '-m', 'lane-specific base change'], readyWorktree);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const ghLogPath = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-doctor-lane-base-')),
    'gh.log',
  );
  const { fakePath: fakeGhPath } = createFakeGhScript(`
echo "$*" >> "${ghLogPath}"
if [[ "$1 $2" == "pr list" && "$*" == *"--base dev"* ]]; then
  [[ "$*" == *"--limit 100 "* ]] || exit 1
  echo '${JSON.stringify(Array.from({ length: 100 }, (_, i) => ({
    number: 100 - i, state: i === 99 ? 'OPEN' : 'CLOSED', isCrossRepository: false,
  })))}'
  exit 0
fi
if [[ "$1" == "--version" ]]; then
  echo "gh version 2.0.0"
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  echo "a pull request for branch ${readyBranch} into branch dev already exists" >&2
  exit 1
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ " $* " == *" --json body "* ]]; then
    echo ""
    exit 0
  fi
  if [[ " $* " == *" --json url "* ]]; then
    echo "https://example.test/pr/doctor-lane-base"
    exit 0
  fi
  if [[ " $* " == *" --json state,mergedAt,url "* ]]; then
    printf "OPEN\\x1f\\x1f%s\\n" "https://example.test/pr/doctor-lane-base"
    exit 0
  fi
fi
if [[ "$1" == "pr" && "$2" == "merge" ]]; then
  exit 0
fi
echo "unexpected gh args: $*" >&2
exit 1
`);

  result = runNodeWithEnv(['doctor', '--target', repoDir], repoDir, {
    GUARDEX_GH_BIN: fakeGhPath,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const ghCalls = fs.readFileSync(ghLogPath, 'utf8');
  assert.match(ghCalls, /pr list .*--state all .*isCrossRepository/);
  assert.doesNotMatch(ghCalls, /pr list .*--limit 1 /);
  assert.match(
    ghCalls,
    new RegExp(`pr list --head ${escapeRegexLiteral(readyBranch)} --base dev `),
    'doctor must finish the lane against branch.<name>.guardexBase',
  );
  assert.match(ghCalls, new RegExp(`pr merge ${escapeRegexLiteral(readyBranch)} --squash`));
  assert.doesNotMatch(
    ghCalls,
    new RegExp(`pr create --base main --head ${escapeRegexLiteral(readyBranch)}(?: |$)`),
    'the protected checkout branch must not override the lane base',
  );
});


test('doctor auto-finish falls back to local direct merge when origin remote is missing', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  commitAll(repoDir, 'apply gx setup', { allowProtectedBaseWrite: true });

  const taskName = 'doctor-local-fallback';
  const fileName = `${taskName}.txt`;
  result = runBranchStart([taskName, 'planner', 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const readyBranch = extractCreatedBranch(result.stdout);
  const readyWorktree = extractCreatedWorktree(result.stdout);

  fs.writeFileSync(path.join(readyWorktree, fileName), 'local-only merge payload\n', 'utf8');
  result = runHumanCmd('git', ['add', fileName], readyWorktree);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runHumanCmd('git', ['commit', '--no-verify', '-m', 'local-only finish change'], readyWorktree);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const missingGhPath = path.join(repoDir, 'no-such-gh-binary-for-doctor-local-fallback');
  result = runNodeWithEnv(
    ['doctor', '--target', repoDir, '--allow-protected-base-write'],
    repoDir,
    { GUARDEX_GH_BIN: missingGhPath },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const combinedOutput = `${result.stdout}\n${result.stderr}`;
  assert.match(combinedOutput, /origin remote missing; falling back to local direct merge/);
  assert.match(
    combinedOutput,
    /Auto-finish sweep \(base=main\): attempted=1, completed=1, skipped=\d+, failed=0/,
  );
  assert.match(
    combinedOutput,
    new RegExp(`\\[done\\] ${escapeRegexLiteral(readyBranch)}: auto-finish completed\\.`),
  );

  result = runCmd('git', ['show-ref', '--verify', '--quiet', `refs/heads/${readyBranch}`], repoDir);
  assert.notEqual(result.status, 0, 'doctor local fallback should delete the merged agent branch');
  assert.equal(fs.existsSync(readyWorktree), false, 'doctor local fallback should remove the agent worktree');

  const mergedFile = path.join(repoDir, fileName);
  assert.equal(fs.existsSync(mergedFile), true, 'merged payload should land on the local base branch');
});


test('doctor auto-finish skips dirty agent worktrees without committing or rebasing them', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  commitAll(repoDir, 'apply gx setup', { allowProtectedBaseWrite: true });

  const taskName = 'doctor-local-autocommit';
  const fileName = `${taskName}.txt`;
  result = runBranchStart([taskName, 'planner', 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const readyBranch = extractCreatedBranch(result.stdout);
  const readyWorktree = extractCreatedWorktree(result.stdout);
  const headBefore = runCmd('git', ['rev-parse', 'HEAD'], readyWorktree);
  assert.equal(headBefore.status, 0, headBefore.stderr || headBefore.stdout);

  fs.writeFileSync(path.join(readyWorktree, fileName), 'uncommitted payload\n', 'utf8');

  const missingGhPath = path.join(repoDir, 'no-such-gh-binary-for-doctor-local-autocommit');
  result = runNodeWithEnv(
    ['doctor', '--target', repoDir, '--allow-protected-base-write'],
    repoDir,
    { GUARDEX_GH_BIN: missingGhPath },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const combinedOutput = `${result.stdout}\n${result.stderr}`;
  assert.match(combinedOutput, /origin remote missing; falling back to local direct merge/);
  assert.match(
    combinedOutput,
    /Auto-finish sweep \(base=main\): attempted=0, completed=0, skipped=\d+, failed=0/,
  );
  assert.match(
    combinedOutput,
    new RegExp(`\\[skip\\] ${escapeRegexLiteral(readyBranch)}: dirty worktree; refusing unattended auto-commit`),
  );

  result = runCmd('git', ['show-ref', '--verify', '--quiet', `refs/heads/${readyBranch}`], repoDir);
  assert.equal(result.status, 0, 'doctor must keep the dirty agent branch');
  assert.equal(fs.existsSync(readyWorktree), true, 'doctor must keep the dirty agent worktree');

  const branchName = runCmd('git', ['branch', '--show-current'], readyWorktree);
  assert.equal(branchName.status, 0, branchName.stderr || branchName.stdout);
  assert.equal(branchName.stdout.trim(), readyBranch, 'doctor must not detach the dirty worktree');
  const headAfter = runCmd('git', ['rev-parse', 'HEAD'], readyWorktree);
  assert.equal(headAfter.status, 0, headAfter.stderr || headAfter.stdout);
  assert.equal(headAfter.stdout.trim(), headBefore.stdout.trim(), 'doctor must not create an auto-finish commit');
  const statusAfter = runCmd('git', ['status', '--short'], readyWorktree);
  assert.equal(statusAfter.status, 0, statusAfter.stderr || statusAfter.stdout);
  assert.match(statusAfter.stdout, new RegExp(`\\?\\? ${escapeRegexLiteral(fileName)}`));

  const mergedFile = path.join(repoDir, fileName);
  assert.equal(fs.existsSync(mergedFile), false, 'uncommitted payload must not land on the base branch');
});


test('doctor forwards --no-wait-for-merge into the auto-finish sweep', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  attachOriginRemoteForBranch(repoDir, 'main');
  const { readyBranch } = prepareDoctorAutoFinishReadyBranch(repoDir, {
    taskName: 'doctor-no-wait-sweep',
    fileName: 'doctor-no-wait-sweep.txt',
  });

  const ghLogPath = path.join(repoDir, '.doctor-no-wait-gh.log');
  const ghMergeStatePath = path.join(repoDir, '.doctor-no-wait-gh-state');
  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1 $2" == "pr list" ]]; then echo '[]'; exit 0; fi
LOG_PATH="${ghLogPath}"
STATE_PATH="${ghMergeStatePath}"
echo "$*" >> "$LOG_PATH"
if [[ "$1" == "--version" ]]; then
  echo "gh version 2.0.0"
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ " $* " == *" --json body "* ]]; then
    echo ""
    exit 0
  fi
  if [[ " $* " == *" --json url "* ]]; then
    echo "https://example.test/pr/doctor-no-wait"
    exit 0
  fi
  if [[ " $* " == *" --json state,mergedAt,url "* ]]; then
    printf "OPEN\\x1f\\x1f%s\\n" "https://example.test/pr/doctor-no-wait"
    exit 0
  fi
fi
if [[ "$1" == "pr" && "$2" == "merge" ]]; then
  if [[ " $* " == *" --auto "* ]]; then
    exit 0
  fi
  count=$(cat "$STATE_PATH" 2>/dev/null || echo 0)
  count=$((count + 1))
  printf '%s' "$count" > "$STATE_PATH"
  if [[ "$count" -eq 1 ]]; then
    echo "simulated pending merge" >&2
    exit 1
  fi
  exit 0
fi
echo "unexpected gh args: $*" >&2
exit 1
`);

  const result = runNodeWithEnv(
    ['doctor', '--target', repoDir, '--allow-protected-base-write', '--no-wait-for-merge'],
    repoDir,
    {
      GUARDEX_GH_BIN: fakeGhPath,
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const ghCalls = fs.readFileSync(ghLogPath, 'utf8');
  assert.match(ghCalls, /pr create/);
  assert.match(ghCalls, new RegExp(`pr merge ${escapeRegexLiteral(readyBranch)} --squash --delete-branch --auto`));

  const combinedOutput = `${result.stdout}\n${result.stderr}`;
  assert.match(combinedOutput, /Auto-finish sweep \(base=main\): attempted=1, completed=1, skipped=\d+, failed=0/);
});


test('doctor treats recoverable auto-finish rebase conflicts as actionable skips', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  attachOriginRemoteForBranch(repoDir, 'main');
  const { readyBranch, readyWorktree, fileName } = prepareDoctorAutoFinishReadyBranch(repoDir, {
    taskName: 'doctor-compact-failure',
    fileName: 'doctor-compact-failure.txt',
  });
  let result = runCmd('git', ['worktree', 'remove', readyWorktree, '--force'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  fs.writeFileSync(path.join(repoDir, fileName), 'main branch conflicting change\n', 'utf8');
  result = runCmd('git', ['add', fileName], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'main branch conflicting change'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', 'origin', 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1 $2" == "pr list" ]]; then echo '[]'; exit 0; fi
if [[ "$1" == "--version" ]]; then
  echo "gh version 2.0.0"
  exit 0
fi
echo "unexpected gh args: $*" >&2
exit 1
`);

  result = runNodeWithEnv(
    ['doctor', '--target', repoDir, '--allow-protected-base-write'],
    repoDir,
    { GUARDEX_GH_BIN: fakeGhPath },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const compactOutput = `${result.stdout}\n${result.stderr}`;
  assert.match(compactOutput, /Auto-finish sweep \(base=main\): attempted=1, completed=0, skipped=\d+, failed=0/);
  assert.match(
    compactOutput,
    new RegExp(
      `\\[skip\\] ${escapeRegexLiteral(readyBranch)}: manual rebase required on the branch before auto-finish can continue`,
    ),
  );
  assert.doesNotMatch(compactOutput, /git -C "\/tmp\/very\/long\/path\/for\/source-probe-agent-worktree/);

  result = runNodeWithEnv(
    ['doctor', '--target', repoDir, '--allow-protected-base-write', '--verbose-auto-finish'],
    repoDir,
    { GUARDEX_GH_BIN: fakeGhPath },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const verboseOutput = `${result.stdout}\n${result.stderr}`;
  assert.match(verboseOutput, new RegExp(`\\[skip\\] ${escapeRegexLiteral(readyBranch)}: auto-finish requires manual rebase\\.`));
  assert.match(
    verboseOutput,
    new RegExp(`Reattach '${escapeRegexLiteral(readyBranch)}' in a regular worktree, then rebase it onto origin/main manually\\.`),
  );
});


test('doctor colors manual conflict skips yellow and success status lines green', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  attachOriginRemoteForBranch(repoDir, 'main');
  const { readyBranch, readyWorktree, fileName } = prepareDoctorAutoFinishReadyBranch(repoDir, {
    taskName: 'doctor-color-status',
    fileName: 'doctor-color-status.txt',
  });

  let result = runCmd('git', ['worktree', 'remove', readyWorktree, '--force'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  fs.writeFileSync(path.join(repoDir, fileName), 'main branch conflicting color change\n', 'utf8');
  result = runCmd('git', ['add', fileName], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'main branch conflicting color change'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', 'origin', 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1 $2" == "pr list" ]]; then echo '[]'; exit 0; fi
if [[ "$1" == "--version" ]]; then
  echo "gh version 2.0.0"
  exit 0
fi
echo "unexpected gh args: $*" >&2
exit 1
`);

  result = runNodeWithEnv(
    ['doctor', '--target', repoDir, '--allow-protected-base-write'],
    repoDir,
    { GUARDEX_GH_BIN: fakeGhPath, FORCE_COLOR: '1' },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const ansiOutput = `${result.stdout}\n${result.stderr}`;
  assert.match(ansiOutput, /\u001B\[32m\[gitguardex\] ✅ No safety issues detected\.\u001B\[0m/);
  assert.match(
    ansiOutput,
    /\u001B\[33m\[gitguardex\] Auto-finish sweep \(base=main\): attempted=1, completed=0, skipped=\d+, failed=0\u001B\[0m/,
  );
  assert.match(
    ansiOutput,
    new RegExp(
      `\\u001B\\[33m\\[gitguardex\\]\\s+\\[skip\\] ${escapeRegexLiteral(readyBranch)}: manual rebase required on the branch before auto-finish can continue\\u001B\\[0m`,
    ),
  );
  assert.match(ansiOutput, /\u001B\[32m\[gitguardex\] ✅ Repo is fully safe\.\u001B\[0m/);
});


test('fix repairs stale lock issues so scan becomes clean', () => {
  const repoDir = initRepo();

  let result = runNode(['setup', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  // Simulate broken state
  fs.rmSync(path.join(repoDir, 'scripts', 'guardex-env.sh'));
  result = runCmd('git', ['config', 'core.hooksPath', '.git/hooks'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  const lockPath = path.join(repoDir, '.omx', 'state', 'agent-file-locks.json');
  fs.writeFileSync(
    lockPath,
    JSON.stringify(
      {
        locks: {
          'missing/file.ts': {
            branch: 'agent/non-existent',
            claimed_at: '2026-01-01T00:00:00Z',
            allow_delete: false,
          },
        },
      },
      null,
      2,
    ) + '\n',
  );

  result = runNode(['scan', '--target', repoDir], repoDir);
  assert.equal(result.status, 2, 'missing file should yield error');

  result = runNode(['fix', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runNode(['scan', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});


test('doctor repairs setup drift and confirms repo is safe', () => {
  const repoDir = initRepo();

  let result = runNode(['setup', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  // Simulate broken setup + stale lock.
  fs.rmSync(path.join(repoDir, 'scripts', 'guardex-env.sh'));
  fs.rmSync(path.join(repoDir, '.omx', 'notepad.md'));
  fs.rmSync(path.join(repoDir, '.omx', 'project-memory.json'));
  fs.rmSync(path.join(repoDir, '.omx', 'logs'), { recursive: true, force: true });
  fs.rmSync(path.join(repoDir, '.omx', 'plans'), { recursive: true, force: true });
  fs.writeFileSync(path.join(repoDir, '.githooks', 'pre-commit'), '#!/usr/bin/env bash\necho broken hook >&2\nexit 1\n', 'utf8');
  result = runCmd('git', ['config', 'core.hooksPath', '.git/hooks'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  const lockPath = path.join(repoDir, '.omx', 'state', 'agent-file-locks.json');
  fs.writeFileSync(
    lockPath,
    JSON.stringify(
      {
        locks: {
          'missing/file.ts': {
            branch: 'agent/non-existent',
            claimed_at: '2026-01-01T00:00:00Z',
            allow_delete: false,
          },
        },
      },
      null,
      2,
    ) + '\n',
  );

  result = runNode(['doctor', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Doctor\/fix/);
  assert.match(result.stdout, /Repo is fully safe/);

  const repairedHook = fs.readFileSync(path.join(repoDir, '.githooks', 'pre-commit'), 'utf8');
  assert.match(repairedHook, /'hook' 'run' 'pre-commit'/);
  assert.equal(fs.existsSync(path.join(repoDir, '.omx', 'notepad.md')), true);
  assert.equal(fs.existsSync(path.join(repoDir, '.omx', 'project-memory.json')), true);
  assert.equal(fs.existsSync(path.join(repoDir, '.omx', 'logs')), true);
  assert.equal(fs.existsSync(path.join(repoDir, '.omx', 'plans')), true);

  const scanAfter = runNode(['scan', '--target', repoDir], repoDir);
  assert.equal(scanAfter.status, 0, scanAfter.stderr || scanAfter.stdout);
});


test('doctor recurses into nested frontend repos and repairs protected-main drift', () => {
  const repoDir = initRepo();
  const frontendDir = path.join(repoDir, 'frontend');
  const frontendGitignorePath = path.join(frontendDir, '.gitignore');
  fs.mkdirSync(frontendDir, { recursive: true });

  let result = runCmd('git', ['init', '-b', 'main'], frontendDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  fs.writeFileSync(path.join(frontendDir, 'package.json'), '{}\n', 'utf8');
  seedCommit(frontendDir);

  result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.existsSync(path.join(frontendDir, 'AGENTS.md')), true, 'nested frontend should be bootstrapped by setup');
  const initialFrontendGitignore = fs.readFileSync(frontendGitignorePath, 'utf8');
  assertZeroCopyManagedGitignore(initialFrontendGitignore);

  fs.rmSync(path.join(frontendDir, 'AGENTS.md'));
  fs.rmSync(path.join(frontendDir, 'scripts', 'guardex-env.sh'));
  fs.rmSync(path.join(frontendDir, '.githooks', 'pre-commit'));
  fs.writeFileSync(
    frontendGitignorePath,
    initialFrontendGitignore
      .replace(/^scripts\/guardex-env\.sh\n/m, '')
      .replace(/^\.githooks\n/m, ''),
    'utf8',
  );
  fs.writeFileSync(path.join(frontendDir, '.omx', 'state', 'agent-file-locks.json'), '{broken json', 'utf8');

  result = runNode(['doctor', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Detected 2 git repos under/);
  assert.match(result.stdout, new RegExp(`Doctor target: ${escapeRegexLiteral(frontendDir)}`));
  assert.match(result.stdout, new RegExp(`Doctor target complete: ${escapeRegexLiteral(frontendDir)} \\[2/2\\] in `));
  assert.match(result.stdout, /doctor detected protected branch 'main'/);

  assert.equal(fs.existsSync(path.join(frontendDir, 'AGENTS.md')), true, 'nested frontend AGENTS.md should be restored');
  assert.equal(
    fs.existsSync(path.join(frontendDir, 'scripts', 'guardex-env.sh')),
    true,
    'nested frontend zero-copy managed script should be restored',
  );
  const repairedFrontendGitignore = fs.readFileSync(frontendGitignorePath, 'utf8');
  assertZeroCopyManagedGitignore(repairedFrontendGitignore);
  const repairedFrontendHook = fs.readFileSync(path.join(frontendDir, '.githooks', 'pre-commit'), 'utf8');
  assert.match(repairedFrontendHook, /'hook' 'run' 'pre-commit'/);

  const frontendScanAfter = runNode(['scan', '--target', frontendDir], repoDir);
  assert.equal(frontendScanAfter.status, 0, frontendScanAfter.stderr || frontendScanAfter.stdout);
});


test('doctor --current limits repairs to the target repo only', () => {
  const repoDir = initRepo();
  const frontendDir = path.join(repoDir, 'frontend');
  const frontendGitignorePath = path.join(frontendDir, '.gitignore');
  fs.mkdirSync(frontendDir, { recursive: true });

  let result = runCmd('git', ['init', '-b', 'main'], frontendDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  fs.writeFileSync(path.join(frontendDir, 'package.json'), '{}\n', 'utf8');
  seedCommit(frontendDir);

  result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const initialFrontendGitignore = fs.readFileSync(frontendGitignorePath, 'utf8');

  fs.rmSync(path.join(frontendDir, 'AGENTS.md'));
  fs.rmSync(path.join(frontendDir, 'scripts', 'guardex-env.sh'));
  fs.rmSync(path.join(frontendDir, '.githooks', 'pre-commit'));
  fs.writeFileSync(
    frontendGitignorePath,
    initialFrontendGitignore
      .replace(/^scripts\/guardex-env\.sh\n/m, '')
      .replace(/^\.githooks\n/m, ''),
    'utf8',
  );
  fs.writeFileSync(path.join(frontendDir, '.omx', 'state', 'agent-file-locks.json'), '{broken json', 'utf8');

  result = runNode(['doctor', '--target', repoDir, '--current'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.doesNotMatch(result.stdout, /Detected 2 git repos under/);
  assert.doesNotMatch(result.stdout, new RegExp(`Doctor target: ${escapeRegexLiteral(frontendDir)}`));

  assert.equal(fs.existsSync(path.join(frontendDir, 'AGENTS.md')), false, 'nested frontend AGENTS.md should stay broken');
  assert.equal(
    fs.existsSync(path.join(frontendDir, 'scripts', 'guardex-env.sh')),
    false,
    'nested frontend managed script should stay broken',
  );
  assert.equal(
    fs.existsSync(path.join(frontendDir, '.githooks', 'pre-commit')),
    false,
    'nested frontend hook should stay broken',
  );
  assert.equal(fs.readFileSync(frontendGitignorePath, 'utf8'), initialFrontendGitignore
    .replace(/^scripts\/guardex-env\.sh\n/m, '')
    .replace(/^\.githooks\n/m, ''));
  assert.equal(
    fs.readFileSync(path.join(frontendDir, '.omx', 'state', 'agent-file-locks.json'), 'utf8'),
    '{broken json',
  );
});


test('recursive doctor forwards no-wait-for-merge to protected nested sandbox repairs', () => {
  const repoDir = initRepo();
  const frontendDir = path.join(repoDir, 'frontend');
  const frontendGitignorePath = path.join(frontendDir, '.gitignore');
  fs.mkdirSync(frontendDir, { recursive: true });

  let result = runCmd('git', ['init', '-b', 'main'], frontendDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  fs.writeFileSync(path.join(frontendDir, 'package.json'), '{}\n', 'utf8');
  seedCommit(frontendDir);
  attachOriginRemoteForBranch(frontendDir, 'main');

  result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const initialFrontendGitignore = fs.readFileSync(frontendGitignorePath, 'utf8');

  result = runCmd('git', ['add', '.'], frontendDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'publish nested guardex baseline'], frontendDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', 'origin', 'main'], frontendDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  fs.rmSync(path.join(frontendDir, 'AGENTS.md'));
  fs.rmSync(path.join(frontendDir, 'scripts', 'guardex-env.sh'));
  fs.rmSync(path.join(frontendDir, '.githooks', 'pre-commit'));
  fs.writeFileSync(
    frontendGitignorePath,
    initialFrontendGitignore
      .replace(/^scripts\/guardex-env\.sh\n/m, '')
      .replace(/^\.githooks\n/m, ''),
    'utf8',
  );
  fs.writeFileSync(path.join(frontendDir, '.omx', 'state', 'agent-file-locks.json'), '{broken json', 'utf8');

  result = runCmd('git', ['add', '-A'], frontendDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'simulate nested protected drift'], frontendDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', 'origin', 'main'], frontendDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "auth" && "$2" == "status" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "create" ]]; then
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ " $* " == *" --json body "* ]]; then
    echo ""
    exit 0
  fi
  if [[ " $* " == *" --json url "* ]]; then
    echo "https://example.test/pr/nested-doctor-pending"
    exit 0
  fi
  if [[ " $* " == *" --json state,mergedAt,url "* ]]; then
    printf "OPEN\\x1f\\x1fhttps://example.test/pr/nested-doctor-pending\\n"
    exit 0
  fi
fi
if [[ "$1" == "pr" && "$2" == "merge" ]]; then
  echo "simulated pending merge" >&2
  exit 1
fi
echo "unexpected gh args: $*" >&2
exit 1
`);

  const startedAt = Date.now();
  result = runNodeWithEnv(['doctor', '--target', repoDir], repoDir, {
    GUARDEX_GH_BIN: fakeGhPath,
  });
  const durationMs = Date.now() - startedAt;
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stdout, new RegExp(`Doctor target: ${escapeRegexLiteral(frontendDir)}`));
  assert.match(result.stdout, new RegExp(`Doctor target complete: ${escapeRegexLiteral(frontendDir)} \\[2/2\\] in `));
  assert.match(result.stdout, /Auto-finish pending for sandbox branch/);
  assert.match(result.stdout, /PR: https:\/\/example\.test\/pr\/nested-doctor-pending/);
  assert.ok(
    durationMs < 15_000,
    `recursive doctor should surface nested pending PRs quickly; took ${durationMs}ms`,
  );
});

test('gx doctor auto-prunes detached-HEAD agent worktrees under .omc/agent-worktrees', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const worktreeRoot = path.join(repoDir, '.omc', 'agent-worktrees');
  fs.mkdirSync(worktreeRoot, { recursive: true });
  const strandedWorktree = path.join(worktreeRoot, 'stranded-agent-worktree');

  const branchResult = runHumanCmd('git', ['branch', 'agent/claude/stranded-demo'], repoDir);
  assert.equal(branchResult.status, 0, branchResult.stderr || branchResult.stdout);
  const addResult = runHumanCmd('git', ['worktree', 'add', strandedWorktree, 'agent/claude/stranded-demo'], repoDir);
  assert.equal(addResult.status, 0, addResult.stderr || addResult.stdout);

  const detachResult = runHumanCmd('git', ['-C', strandedWorktree, 'checkout', '--detach', 'HEAD'], repoDir);
  assert.equal(detachResult.status, 0, detachResult.stderr || detachResult.stdout);
  const delResult = runHumanCmd('git', ['branch', '-D', 'agent/claude/stranded-demo'], repoDir);
  assert.equal(delResult.status, 0, delResult.stderr || delResult.stdout);

  assert.ok(fs.existsSync(strandedWorktree), 'stranded worktree should exist before doctor');

  const result = runNode(['doctor', '--target', repoDir, '--skip-agents', '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const combined = `${result.stdout}\n${result.stderr}`;
  assert.match(combined, /Stale agent-worktree prune/);

  assert.equal(
    fs.existsSync(strandedWorktree),
    false,
    'doctor should have pruned the detached-HEAD agent worktree',
  );
});

test('gx doctor prunes idle clean no-PR worktrees but preserves their recovery branches', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const worktreeRoot = path.join(repoDir, '.omc', 'agent-worktrees');
  fs.mkdirSync(worktreeRoot, { recursive: true });
  const cleanWorktree = path.join(worktreeRoot, 'idle-clean-agent-worktree');
  const branch = 'agent/claude/idle-clean-demo';

  let result = runHumanCmd('git', ['branch', branch], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runHumanCmd('git', ['worktree', 'add', cleanWorktree, branch], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  commitFile(cleanWorktree, 'completed.txt', 'committed work must remain reachable\n', 'completed agent work');
  result = runLockTool(['release', '--branch', branch], cleanWorktree);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const fakeNowEpoch = Math.floor(Date.now() / 1000) + (2 * 60 * 60);
  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "api" && "$2" == "--paginate" && "$3" == 'repos/{owner}/{repo}/pulls?state=all&per_page=100' ]]; then
  exit 0
fi
exit 0
`);
  result = runNodeWithEnv(
    ['doctor', '--target', repoDir, '--skip-agents', '--no-global-install'],
    repoDir,
    {
      GUARDEX_GH_BIN: fakeGhPath,
      GUARDEX_PRUNE_NOW_EPOCH: String(fakeNowEpoch),
      GUARDEX_SKIP_AUTO_FINISH_READY_BRANCHES: '1',
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(`${result.stdout}\n${result.stderr}`, /Removing worktree \(stale-no-pr-worktree\)/);
  assert.equal(
    fs.existsSync(cleanWorktree),
    false,
    'an automatic doctor sweep should remove an idle clean worktree without a PR',
  );

  const branchExists = runHumanCmd('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoDir);
  assert.equal(branchExists.status, 0, 'unreviewed branch must remain as a recovery point');
  const committedContent = runHumanCmd('git', ['show', `${branch}:completed.txt`], repoDir);
  assert.equal(committedContent.status, 0, committedContent.stderr || committedContent.stdout);
  assert.equal(committedContent.stdout, 'committed work must remain reachable\n');
});

test('gx doctor preserves idle agent and work lanes while their pull requests are still open', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const worktreeRoot = path.join(repoDir, '.omc', 'agent-worktrees');
  fs.mkdirSync(worktreeRoot, { recursive: true });
  const cleanWorktree = path.join(worktreeRoot, 'open-pr-agent-worktree');
  const branch = 'agent/claude/open-pr-demo';
  const branchWithoutWorktree = 'work/open-pr-branch-only';

  let result = runHumanCmd('git', ['branch', branch], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runHumanCmd('git', ['worktree', 'add', cleanWorktree, branch], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runHumanCmd('git', ['branch', branchWithoutWorktree], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const openPrHeadSha = runHumanCmd('git', ['rev-parse', branch], repoDir).stdout.trim();
  const branchOnlyOpenPrHeadSha = runHumanCmd('git', ['rev-parse', branchWithoutWorktree], repoDir).stdout.trim();

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "api" && "$2" == "--paginate" && "$3" == 'repos/{owner}/{repo}/pulls?state=all&per_page=100' ]]; then
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "${branch}" "${openPrHeadSha}" recodeee/gitguardex main OPEN recodeee/gitguardex
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "${branchWithoutWorktree}" "${branchOnlyOpenPrHeadSha}" contributor/gitguardex-fork ksskkfb03 OPEN recodeee/gitguardex
  exit 0
fi
exit 0
`);

  const fakeNowEpoch = Math.floor(Date.now() / 1000) + (2 * 60 * 60);
  result = runNodeWithEnv(
    ['doctor', '--target', repoDir, '--skip-agents', '--no-global-install'],
    repoDir,
    {
      GUARDEX_GH_BIN: fakeGhPath,
      GUARDEX_PRUNE_NOW_EPOCH: String(fakeNowEpoch),
      GUARDEX_SKIP_AUTO_FINISH_READY_BRANCHES: '1',
    },
  );

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(`${result.stdout}\n${result.stderr}`, /Skipping open-PR worktree/);
  assert.match(`${result.stdout}\n${result.stderr}`, /Skipping open-PR branch/);
  assert.equal(
    fs.existsSync(cleanWorktree),
    true,
    'doctor must not delete the head worktree or branch of an open PR',
  );
  const branchExists = runHumanCmd('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoDir);
  assert.equal(branchExists.status, 0, 'open PR branch must remain available for conflict recovery');
  const branchWithoutWorktreeExists = runHumanCmd(
    'git',
    ['show-ref', '--verify', '--quiet', `refs/heads/${branchWithoutWorktree}`],
    repoDir,
  );
  assert.equal(branchWithoutWorktreeExists.status, 0, 'open PR branch without a worktree must remain available');
});

test('gx doctor preserves idle lanes when PR metadata lookup fails', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const worktreeRoot = path.join(repoDir, '.omc', 'agent-worktrees');
  fs.mkdirSync(worktreeRoot, { recursive: true });
  const cleanWorktree = path.join(worktreeRoot, 'unknown-pr-state-worktree');
  const branch = 'agent/claude/unknown-pr-state';

  let result = runHumanCmd('git', ['worktree', 'add', '-b', branch, cleanWorktree, 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  commitFile(cleanWorktree, 'unknown-pr-state.txt', 'keep until GitHub recovers\n', 'unknown PR state');

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "api" && "$2" == "--paginate" && "$3" == 'repos/{owner}/{repo}/pulls?state=all&per_page=100' ]]; then
  exit 1
fi
exit 0
`);
  const fakeNowEpoch = Math.floor(Date.now() / 1000) + (2 * 60 * 60);
  result = runNodeWithEnv(
    ['doctor', '--target', repoDir, '--skip-agents', '--no-global-install'],
    repoDir,
    {
      GUARDEX_GH_BIN: fakeGhPath,
      GUARDEX_PRUNE_NOW_EPOCH: String(fakeNowEpoch),
      GUARDEX_SKIP_AUTO_FINISH_READY_BRANCHES: '1',
    },
  );

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(`${result.stdout}\n${result.stderr}`, /PR state is unavailable \(fail closed\)/);
  assert.equal(fs.existsSync(cleanWorktree), true, 'unknown PR state must preserve the recovery worktree');
  assert.equal(
    runHumanCmd('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoDir).status,
    0,
    'unknown PR state must preserve the recovery branch',
  );
});

test('gx doctor prunes clean merged and closed PR lanes using each PR base branch', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  attachOriginRemoteForBranch(repoDir, 'main');
  let result = runHumanCmd('git', ['branch', 'ksskkfb02'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runHumanCmd('git', ['branch', 'ksskkfb03'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runHumanCmd('git', ['config', 'multiagent.baseBranch', 'ksskkfb02'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const worktreeRoot = path.join(repoDir, '.omc', 'agent-worktrees');
  fs.mkdirSync(worktreeRoot, { recursive: true });
  const mergedBranch = 'agent/claude/merged-to-ksskkfb03';
  const closedBranch = 'work/closed-against-ksskkfb03';
  const mergedWorktree = path.join(worktreeRoot, 'merged-ksskkfb03-worktree');
  const closedWorktree = path.join(worktreeRoot, 'closed-ksskkfb03-worktree');

  result = runHumanCmd('git', ['worktree', 'add', '-b', mergedBranch, mergedWorktree, 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  commitFile(mergedWorktree, 'merged-lane.txt', 'merged lane\n', 'merged lane work');
  result = runHumanCmd('git', ['worktree', 'add', '-b', closedBranch, closedWorktree, 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  commitFile(closedWorktree, 'closed-lane.txt', 'closed lane\n', 'closed lane work');
  result = runLockTool(['release', '--branch', mergedBranch], mergedWorktree);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runLockTool(['release', '--branch', closedBranch], closedWorktree);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const mergedHeadSha = runHumanCmd('git', ['rev-parse', mergedBranch], repoDir).stdout.trim();
  const closedHeadSha = runHumanCmd('git', ['rev-parse', closedBranch], repoDir).stdout.trim();
  result = runHumanCmd('git', ['push', '-u', 'origin', mergedBranch], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runHumanCmd('git', ['push', '-u', 'origin', closedBranch], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "auth" && "$2" == "status" ]]; then
  exit 1
fi
if [[ "$1" == "api" && "$2" == "--paginate" && "$3" == 'repos/{owner}/{repo}/pulls?state=all&per_page=100' ]]; then
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "${mergedBranch}" "${mergedHeadSha}" recodeee/gitguardex ksskkfb03 MERGED recodeee/gitguardex
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "${closedBranch}" "${closedHeadSha}" recodeee/gitguardex ksskkfb03 CLOSED recodeee/gitguardex
  exit 0
fi
exit 0
`);
  const fakeNowEpoch = Math.floor(Date.now() / 1000) + (2 * 60 * 60);
  result = runNodeWithEnv(
    ['doctor', '--target', repoDir, '--skip-agents', '--no-global-install'],
    repoDir,
    {
      GUARDEX_GH_BIN: fakeGhPath,
      GUARDEX_PRUNE_NOW_EPOCH: String(fakeNowEpoch),
      GUARDEX_SKIP_AUTO_FINISH_READY_BRANCHES: '1',
    },
  );

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const combined = `${result.stdout}\n${result.stderr}`;
  assert.match(combined, /Removing worktree \(merged-pr:ksskkfb03\)/);
  assert.match(combined, /Removing worktree \(closed-pr:ksskkfb03\)/);
  assert.equal(fs.existsSync(mergedWorktree), false, 'merged PR worktree should be removed');
  assert.equal(fs.existsSync(closedWorktree), false, 'closed PR worktree should be removed');
  assert.notEqual(
    runHumanCmd('git', ['show-ref', '--verify', '--quiet', `refs/heads/${mergedBranch}`], repoDir).status,
    0,
    'merged PR branch should be deleted even when its base differs from multiagent.baseBranch',
  );
  assert.notEqual(
    runHumanCmd('git', ['show-ref', '--verify', '--quiet', `refs/heads/${closedBranch}`], repoDir).status,
    0,
    'closed PR branch should be deleted after its remote recovery ref is verified',
  );
});

test('gx doctor never force-deletes reused lanes that advanced beyond historical PR heads', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const worktreeRoot = path.join(repoDir, '.omc', 'agent-worktrees');
  fs.mkdirSync(worktreeRoot, { recursive: true });
  const reusedBranch = 'agent/claude/reused-after-merge';
  const reusedWorktree = path.join(worktreeRoot, 'reused-after-merge-worktree');
  const advancedBranch = 'work/advanced-after-close';
  const advancedWorktree = path.join(worktreeRoot, 'advanced-after-close-worktree');
  const forkBranch = 'agent/claude/fork-closed-same-tip';
  const forkWorktree = path.join(worktreeRoot, 'fork-closed-same-tip-worktree');

  let result = runHumanCmd('git', ['worktree', 'add', '-b', reusedBranch, reusedWorktree, 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  commitFile(reusedWorktree, 'historical.txt', 'historical merged work\n', 'historical merged work');
  const mergedPrHeadSha = runHumanCmd('git', ['rev-parse', reusedBranch], repoDir).stdout.trim();
  commitFile(reusedWorktree, 'reused.txt', 'new work on reused branch\n', 'new reused branch work');

  result = runHumanCmd('git', ['worktree', 'add', '-b', advancedBranch, advancedWorktree, 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  commitFile(advancedWorktree, 'closed.txt', 'historical closed work\n', 'historical closed work');
  const closedPrHeadSha = runHumanCmd('git', ['rev-parse', advancedBranch], repoDir).stdout.trim();
  commitFile(advancedWorktree, 'advanced.txt', 'work added after close\n', 'advanced closed branch work');
  result = runHumanCmd('git', ['worktree', 'remove', advancedWorktree], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runHumanCmd('git', ['worktree', 'add', '-b', forkBranch, forkWorktree, 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  commitFile(forkWorktree, 'fork.txt', 'same tip as closed fork PR\n', 'closed fork lane work');
  const forkPrHeadSha = runHumanCmd('git', ['rev-parse', forkBranch], repoDir).stdout.trim();
  result = runLockTool(['release', '--branch', reusedBranch], reusedWorktree);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runLockTool(['release', '--branch', forkBranch], forkWorktree);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const { fakePath: fakeGhPath } = createFakeGhScript(`
if [[ "$1" == "api" && "$2" == "--paginate" && "$3" == 'repos/{owner}/{repo}/pulls?state=all&per_page=100' ]]; then
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "${reusedBranch}" "${mergedPrHeadSha}" recodeee/gitguardex main MERGED recodeee/gitguardex
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "${advancedBranch}" "${closedPrHeadSha}" recodeee/gitguardex main CLOSED recodeee/gitguardex
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "${forkBranch}" "${forkPrHeadSha}" contributor/gitguardex-fork main CLOSED recodeee/gitguardex
  exit 0
fi
exit 0
`);
  const fakeNowEpoch = Math.floor(Date.now() / 1000) + (2 * 60 * 60);
  result = runNodeWithEnv(
    ['doctor', '--target', repoDir, '--skip-agents', '--no-global-install'],
    repoDir,
    {
      GUARDEX_GH_BIN: fakeGhPath,
      GUARDEX_PRUNE_NOW_EPOCH: String(fakeNowEpoch),
      GUARDEX_SKIP_AUTO_FINISH_READY_BRANCHES: '1',
    },
  );

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const combined = `${result.stdout}\n${result.stderr}`;
  assert.match(combined, /Removing worktree \(stale-no-pr-worktree\)/);
  assert.equal(fs.existsSync(reusedWorktree), false, 'stale reused worktree should be removed');
  assert.equal(fs.existsSync(forkWorktree), false, 'closed fork PR must not authorize destructive lane cleanup');
  assert.equal(
    runHumanCmd('git', ['show-ref', '--verify', '--quiet', `refs/heads/${reusedBranch}`], repoDir).status,
    0,
    'reused branch must be preserved',
  );
  assert.equal(
    runHumanCmd('git', ['show-ref', '--verify', '--quiet', `refs/heads/${advancedBranch}`], repoDir).status,
    0,
    'advanced branch without a worktree must be preserved',
  );
  assert.equal(
    runHumanCmd('git', ['show-ref', '--verify', '--quiet', `refs/heads/${forkBranch}`], repoDir).status,
    0,
    'closed fork PR must not authorize deleting a same-named base-repository branch',
  );
});


test('gx doctor preserves dirty detached-HEAD agent worktrees', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const worktreeRoot = path.join(repoDir, '.omc', 'agent-worktrees');
  fs.mkdirSync(worktreeRoot, { recursive: true });
  const dirtyWorktree = path.join(worktreeRoot, 'dirty-detached-agent-worktree');

  let result = runHumanCmd('git', ['branch', 'agent/claude/dirty-detached-demo'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runHumanCmd('git', ['worktree', 'add', dirtyWorktree, 'agent/claude/dirty-detached-demo'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runHumanCmd('git', ['-C', dirtyWorktree, 'checkout', '--detach', 'HEAD'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runHumanCmd('git', ['branch', '-D', 'agent/claude/dirty-detached-demo'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const uncommittedPath = path.join(dirtyWorktree, 'uncommitted.txt');
  fs.writeFileSync(uncommittedPath, 'must survive doctor\n', 'utf8');

  result = runNode(['doctor', '--target', repoDir, '--skip-agents', '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const combined = `${result.stdout}\n${result.stderr}`;
  assert.match(combined, /Skipping dirty worktree \(detached-worktree\)/);
  assert.equal(fs.existsSync(dirtyWorktree), true, 'doctor must preserve a dirty detached worktree');
  assert.equal(fs.readFileSync(uncommittedPath, 'utf8'), 'must survive doctor\n');
});


test('gx doctor preserves detached agent worktrees with live processes', async () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const worktreeRoot = path.join(repoDir, '.omc', 'agent-worktrees');
  fs.mkdirSync(worktreeRoot, { recursive: true });
  const liveWorktree = path.join(worktreeRoot, 'live-agent-worktree');

  let result = runHumanCmd('git', ['branch', 'agent/claude/live-demo'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runHumanCmd('git', ['worktree', 'add', liveWorktree, 'agent/claude/live-demo'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runHumanCmd('git', ['-C', liveWorktree, 'checkout', '--detach', 'HEAD'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runHumanCmd('git', ['branch', '-D', 'agent/claude/live-demo'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const child = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
    cwd: liveWorktree,
    stdio: 'ignore',
  });
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });

  try {
    assert.equal(isPidAlive(child.pid), true, 'live worktree process should be running');
    result = runNode(['doctor', '--target', repoDir, '--skip-agents', '--no-global-install'], repoDir);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const combined = `${result.stdout}\n${result.stderr}`;
    assert.match(combined, /Skipping live process worktree/);
    assert.equal(fs.existsSync(liveWorktree), true, 'live process worktree should be preserved');
  } finally {
    child.kill('SIGTERM');
    await exitPromise;
  }
});

test('gx doctor preserves stranded worktrees when GUARDEX_SKIP_AUTO_WORKTREE_PRUNE=1', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const worktreeRoot = path.join(repoDir, '.omc', 'agent-worktrees');
  fs.mkdirSync(worktreeRoot, { recursive: true });
  const strandedWorktree = path.join(worktreeRoot, 'stranded-optout');

  runHumanCmd('git', ['branch', 'agent/claude/optout-demo'], repoDir);
  const addResult = runHumanCmd('git', ['worktree', 'add', strandedWorktree, 'agent/claude/optout-demo'], repoDir);
  assert.equal(addResult.status, 0, addResult.stderr || addResult.stdout);
  runHumanCmd('git', ['-C', strandedWorktree, 'checkout', '--detach', 'HEAD'], repoDir);
  runHumanCmd('git', ['branch', '-D', 'agent/claude/optout-demo'], repoDir);

  const result = runNodeWithEnv(['doctor', '--target', repoDir, '--skip-agents', '--no-global-install'], repoDir, {
    GUARDEX_SKIP_AUTO_WORKTREE_PRUNE: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const combined = `${result.stdout}\n${result.stderr}`;
  assert.match(combined, /GUARDEX_SKIP_AUTO_WORKTREE_PRUNE=1/);
  assert.doesNotMatch(
    combined,
    /removed_worktrees=\d/,
    'opt-out env must prevent the worktreePrune shell script from running',
  );

  assert.ok(
    fs.existsSync(strandedWorktree),
    'doctor must preserve stranded worktree when opt-out env is set',
  );
});

});

test('doctor uses the origin to select fallback when the configured gh binary is missing', (t) => {
  const previous = process.env.GUARDEX_GH_BIN;
  process.env.GUARDEX_GH_BIN = 'missing-gh';
  t.after(() => {
    if (previous === undefined) delete process.env.GUARDEX_GH_BIN;
    else process.env.GUARDEX_GH_BIN = previous;
  });
  const { autoFinishReadyAgentBranches } = require('../package/gitguardex/src/doctor');
  t.mock.method(cp, 'spawnSync', (cmd, args) => {
    if (cmd !== 'git') return { status: null };
    const origin = args.includes('origin') || args.includes('remote.origin.url');
    return { status: 0, stdout: origin ? `https://${args[1]}/example/repo.git` : '' };
  });
  const sweep = (host) => autoFinishReadyAgentBranches(host, { baseBranch: 'main' }).details;
  assert.match(sweep('github.com')[0], /cannot verify GitHub PR history/);
  assert.match(sweep('example.org')[0], /falling back to direct merge \+ push/);
});

// Pure classifier guard: a held merge (--no-auto-promote / guardex:merge-hold)
// exits 0 with the PR open and the lane deliberately retained. It MUST classify
// as pending — anything else sends the doctor sandbox cleanup after a live held
// PR, force-deleting its worktree, local branch, and remote branch.
test('doctorFinishFlowIsPending treats a held merge as pending', () => {
  const { doctorFinishFlowIsPending } = require('../package/gitguardex/src/doctor');
  assert.equal(doctorFinishFlowIsPending('prelude\nMERGE_HELD=1\n'), true);
  assert.equal(
    doctorFinishFlowIsPending('[agent-branch-finish] Merge hold active; worktree retained.'),
    true,
  );
  assert.equal(
    doctorFinishFlowIsPending("[agent-branch-finish] Merged 'agent/x' into 'main' via pr flow."),
    false,
  );
  // The trailer must match as a full line, not inside prose.
  assert.equal(doctorFinishFlowIsPending('note: set MERGE_HELD=1 to hold'), false);
});
