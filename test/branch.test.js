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

defineSpawnSuite('branch and guardrail integration suite', () => {

test('agent-branch-start prefers current protected branch over stale configured base and auto-transfers local changes', () => {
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

  result = runCmd('git', ['checkout', '-b', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['config', 'multiagent.baseBranch', 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const packageJsonPath = path.join(repoDir, 'package.json');
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  packageJson.name = 'demo-prefer-dev';
  fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(repoDir, 'dev-untracked.txt'), 'dev untracked change\n', 'utf8');

  result = runBranchStart(['prefer-dev', 'bot'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Moved local changes from 'dev' into 'agent\/codex\//);

  const agentWorktree = extractCreatedWorktree(result.stdout);
  const storedBase = runCmd(
    'git',
    ['config', '--get', `branch.${extractCreatedBranch(result.stdout)}.guardexBase`],
    repoDir,
  );
  assert.equal(storedBase.status, 0, storedBase.stderr || storedBase.stdout);
  assert.equal(storedBase.stdout.trim(), 'dev');

  const rootStatus = runCmd('git', ['status', '--short'], repoDir);
  assert.equal(rootStatus.status, 0, rootStatus.stderr || rootStatus.stdout);
  assert.equal(rootStatus.stdout.trim(), '', 'current protected checkout should be clean after auto-transfer');

  assert.match(fs.readFileSync(path.join(agentWorktree, 'package.json'), 'utf8'), /"name": "demo-prefer-dev"/);
  assert.equal(fs.existsSync(path.join(agentWorktree, 'dev-untracked.txt')), true, 'untracked file should move');

  const stashList = runCmd('git', ['stash', 'list'], repoDir);
  assert.equal(stashList.status, 0, stashList.stderr || stashList.stdout);
  assert.doesNotMatch(stashList.stdout, /guardex-auto-transfer-/);
});


test('agent-branch-start reuses the current agent worktree instead of cloning it', () => {
  const { repoDir } = createBootstrappedRepo({ committed: true });

  let result = runBranchStart(['--tier', 'T1', 'rust repair snapshot selection', 'bot'], repoDir, {
    GUARDEX_OPENSPEC_AUTO_INIT: 'true',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const firstBranch = extractCreatedBranch(result.stdout);
  const firstWorktree = extractCreatedWorktree(result.stdout);

  result = runBranchStart(['--tier', 'T1', 'continue rust worktree', 'bot'], firstWorktree, {
    GUARDEX_OPENSPEC_AUTO_INIT: 'true',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, new RegExp(`Reusing existing branch: ${escapeRegexLiteral(firstBranch)}`));
  assert.equal(extractCreatedWorktree(result.stdout), firstWorktree);
  assert.equal(
    fs.existsSync(path.join(firstWorktree, '.omx', 'agent-worktrees')),
    false,
    'branch start inside an agent worktree must not create nested worktrees',
  );

  const worktreeList = runCmd('git', ['worktree', 'list', '--porcelain'], repoDir);
  assert.equal(worktreeList.status, 0, worktreeList.stderr || worktreeList.stdout);
  assert.equal(
    (worktreeList.stdout.match(/^branch refs\/heads\/agent\//gm) || []).length,
    1,
    'only the original agent branch should remain registered',
  );
});

for (const scenario of ['linked default', 'linked absolute', 'primary absolute']) {
test(`agent-branch-start places fresh worktrees at the canonical root: ${scenario}`, () => {
  const { repoDir } = createBootstrappedRepo({ committed: true });
  let source = repoDir;
  if (scenario.startsWith('linked')) {
    const parent = runBranchStart(['--tier', 'T1', '--no-transfer', 'parent lane', 'bot'], repoDir);
    assert.equal(parent.status, 0, parent.stderr || parent.stdout);
    source = extractCreatedWorktree(parent.stdout);
    commitFile(source, 'parent-only.txt', 'parent commit\n', 'parent-only commit');
    fs.writeFileSync(path.join(source, 'keep-local.txt'), 'uncommitted parent work\n');
  }
  const sourceHead = runCmd('git', ['rev-parse', 'HEAD'], source).stdout.trim();
  const absoluteRoot = path.join(path.dirname(repoDir), 'absolute worktrees');
  const expectedRoot = scenario.endsWith('absolute')
    ? absoluteRoot
    : path.join(repoDir, '.omx', 'agent-worktrees');
  const args = ['--new', '--tier', 'T1', '--no-transfer', 'child lane', 'bot'];
  if (scenario.endsWith('absolute')) args.push('--worktree-root', absoluteRoot);
  const result = runBranchStart(args, source);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const created = extractCreatedWorktree(result.stdout);
  assert.equal(path.dirname(created), expectedRoot);
  assert.match(path.basename(created), new RegExp(`^${escapeRegexLiteral(path.basename(repoDir))}__codex__`));
  assert.equal(runCmd('git', ['rev-parse', 'HEAD'], created).stdout.trim(), sourceHead);
  if (source !== repoDir) {
    assert.equal(fs.readFileSync(path.join(source, 'keep-local.txt'), 'utf8'), 'uncommitted parent work\n');
    assert.equal(fs.existsSync(path.join(created, 'keep-local.txt')), false);
    assert.equal(fs.existsSync(path.join(source, '.omx', 'agent-worktrees')), false);
  }
});
}

test('agent-branch-start sparse exclusions avoid bulky checkout without staging deletions', (t) => {
  const { repoDir } = createBootstrappedRepo({ committed: true });
  const excluded = ['logs', 'artifacts/run data'];
  for (const dir of [...excluded, 'logs-keep']) {
    fs.mkdirSync(path.join(repoDir, dir), { recursive: true });
    fs.writeFileSync(path.join(repoDir, dir, 'payload.bin'), Buffer.alloc(4 * 1024 * 1024, 7));
  }
  commitAll(repoDir, 'seed bulky tracked fixtures');
  const start = (task, extra = []) => runBranchStart(
    ['--new', '--no-transfer', '--tier', 'T1', task, 'bot', ...extra], repoDir,
  );
  const full = start('full checkout');
  assert.equal(full.status, 0, full.stderr || full.stdout);
  const fullPath = extractCreatedWorktree(full.stdout);
  const sparse = start('sparse checkout', excluded.flatMap((dir) => ['--sparse-exclude', dir]));
  assert.equal(sparse.status, 0, sparse.stderr || sparse.stdout);
  const sparsePath = extractCreatedWorktree(sparse.stdout);
  for (const dir of excluded) {
    assert.ok(fs.existsSync(path.join(fullPath, dir, 'payload.bin')));
    assert.equal(fs.existsSync(path.join(sparsePath, dir)), false);
    assert.ok(fs.existsSync(path.join(repoDir, dir, 'payload.bin')), 'source stays complete');
  }
  assert.ok(fs.existsSync(path.join(sparsePath, 'logs-keep/payload.bin')), 'component boundaries are exact');
  const payloadBytes = (root) => [...excluded, 'logs-keep'].reduce((bytes, dir) => {
    const file = path.join(root, dir, 'payload.bin');
    return bytes + (fs.existsSync(file) ? fs.statSync(file).size : 0);
  }, 0);
  assert.equal(payloadBytes(fullPath) - payloadBytes(sparsePath), 8 * 1024 * 1024);
  t.diagnostic(`Tracked fixture payload: full=${payloadBytes(fullPath)} sparse=${payloadBytes(sparsePath)} bytes`);
  assert.equal(runCmd('git', ['config', '--bool', '--get', 'core.sparseCheckout'], repoDir).stdout.trim(), '');
  assert.equal(runCmd('git', ['diff', '--name-only', 'HEAD'], sparsePath).stdout.trim(), '');
  const added = runCmd('git', ['add', '-A'], sparsePath);
  assert.equal(added.status, 0, added.stderr);
  assert.equal(runCmd('git', ['diff', '--cached', '--name-only'], sparsePath).stdout.trim(), '');
  assert.equal(runCmd('git', ['rev-parse', 'HEAD^{tree}'], sparsePath).stdout,
    runCmd('git', ['rev-parse', 'HEAD^{tree}'], fullPath).stdout);
  const restored = runCmd('git', ['sparse-checkout', 'disable'], sparsePath);
  assert.equal(restored.status, 0, restored.stderr);
  for (const dir of excluded) assert.equal(fs.statSync(path.join(sparsePath, dir, 'payload.bin')).size, 4 * 1024 * 1024);
});

test('agent-branch-start sparse exclusions do not first materialize omitted blobs', () => {
  const { repoDir } = createBootstrappedRepo({ committed: true });
  fs.mkdirSync(path.join(repoDir, 'logs'));
  fs.writeFileSync(path.join(repoDir, 'logs/history.txt'), 'log\n');
  fs.writeFileSync(path.join(repoDir, '.gitattributes'), 'logs/** filter=checkout-probe\n');
  commitAll(repoDir, 'seed checkout filter');
  const marker = path.join(path.dirname(repoDir), 'checkout-probe');
  const quotedMarker = "'" + marker.replaceAll("'", "'\\''") + "'";
  assert.equal(runCmd('git', ['config', 'filter.checkout-probe.smudge', `echo copied >> ${quotedMarker}; cat`], repoDir).status, 0);
  const sparse = runBranchStart(['--new', '--no-transfer', '--tier', 'T1', '--sparse-exclude', 'logs', 'no materialization', 'bot'], repoDir);
  assert.equal(sparse.status, 0, sparse.stderr || sparse.stdout);
  assert.equal(fs.existsSync(marker), false, 'excluded blobs never reach checkout filters');
  const full = runBranchStart(['--new', '--no-transfer', '--tier', 'T1', 'full materialization', 'bot'], repoDir);
  assert.equal(full.status, 0, full.stderr || full.stdout);
  assert.ok(fs.existsSync(marker), 'control: a full checkout executes the filter');
});

test('agent-branch-start uses configured sparse exclusions and preserves transferred edits', () => {
  const { repoDir } = createBootstrappedRepo({ committed: true });
  fs.mkdirSync(path.join(repoDir, 'logs'));
  fs.writeFileSync(path.join(repoDir, 'logs/history.txt'), 'original\n');
  fs.writeFileSync(path.join(repoDir, 'logs/unchanged.txt'), 'large unchanged log\n');
  commitAll(repoDir, 'seed logs');
  assert.equal(runCmd('git', ['config', '--add', 'multiagent.worktreeSparseExclude', 'logs'], repoDir).status, 0);
  fs.writeFileSync(path.join(repoDir, 'logs/history.txt'), 'local change\n');
  const result = runBranchStart(['--new', '--tier', 'T1', 'sparse transfer', 'bot'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const worktree = extractCreatedWorktree(result.stdout);
  assert.equal(fs.readFileSync(path.join(worktree, 'logs/history.txt'), 'utf8'), 'local change\n');
  assert.equal(fs.existsSync(path.join(worktree, 'logs/unchanged.txt')), false);
  assert.equal(fs.readFileSync(path.join(repoDir, 'logs/history.txt'), 'utf8'), 'original\n');
});

test('agent-branch-start rejects unsafe sparse exclusions before creating a branch or moving edits', () => {
  const { repoDir } = createBootstrappedRepo({ committed: true });
  fs.writeFileSync(path.join(repoDir, 'keep-local.txt'), 'preserve\n');
  const before = runCmd('git', ['for-each-ref', '--format=%(refname)'], repoDir).stdout;
  for (const dir of ['', '/', '.', '../logs', 'logs/../src', 'logs/*', 'logs\n/src', '.git', '-logs']) {
    const result = runBranchStart(['--sparse-exclude', dir, 'invalid sparse', 'bot'], repoDir);
    assert.notEqual(result.status, 0, dir);
    assert.match(result.stderr, /sparse-exclude/);
    assert.equal(runCmd('git', ['for-each-ref', '--format=%(refname)'], repoDir).stdout, before);
    assert.equal(fs.readFileSync(path.join(repoDir, 'keep-local.txt'), 'utf8'), 'preserve\n');
  }
});

test('agent-branch-start reuses dirty matching worktrees at an absolute root', () => {
  const { repoDir } = createBootstrappedRepo({ committed: true });
  const absoluteRoot = path.join(path.dirname(repoDir), 'absolute worktrees');
  const args = ['--tier', 'T1', '--no-transfer', '--worktree-root', absoluteRoot, 'absolute reuse regression', 'bot'];
  const first = runBranchStart(args, repoDir);
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const worktree = extractCreatedWorktree(first.stdout);
  fs.writeFileSync(path.join(worktree, 'keep-local.txt'), 'uncommitted work\n');
  const second = runBranchStart(args, repoDir);
  assert.equal(second.status, 0, second.stderr || second.stdout);
  assert.match(second.stdout, /Matched dirty managed worktree for requested task/);
  assert.equal(extractCreatedWorktree(second.stdout), worktree);
});

test('agent-branch-start recovers clean detached managed worktrees before creating another lane', () => {
  const { repoDir } = createBootstrappedRepo({ committed: true });
  const staleWorktree = path.join(repoDir, '.omx', 'agent-worktrees', 'agent__stale-detached-lane');

  let result = runCmd(
    'git',
    ['worktree', 'add', '-b', 'agent/stale-detached-lane', staleWorktree, 'dev'],
    repoDir,
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['checkout', '--detach'], staleWorktree);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runBranchStart(
    ['--tier', 'T1', '--no-transfer', 'recover stale lane', 'bot'],
    repoDir,
    { GUARDEX_BRANCH_START_CLEANUP_IDLE_MINUTES: '0' },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Recovered 1 stale managed worktree before branch start/);
  assert.equal(fs.existsSync(staleWorktree), false, 'detached managed worktree should be removed');
});

test('agent-branch-start repairs missing base metadata when reusing with an explicit base', () => {
  const { repoDir } = createBootstrappedRepo({ committed: true });

  let result = runBranchStart(['--tier', 'T1', 'base metadata repair', 'bot'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const branch = extractCreatedBranch(result.stdout);
  const worktree = extractCreatedWorktree(result.stdout);

  result = runCmd('git', ['config', '--unset', `branch.${branch}.guardexBase`], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runBranchStart(['--tier', 'T1', '--base', 'dev', 'continue base metadata repair', 'bot'], worktree);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, new RegExp(`Reusing existing branch: ${escapeRegexLiteral(branch)}`));
  assert.match(result.stdout, /--base dev --via-pr/);

  const storedBase = runCmd('git', ['config', '--get', `branch.${branch}.guardexBase`], repoDir);
  assert.equal(storedBase.status, 0, storedBase.stderr || storedBase.stdout);
  assert.equal(storedBase.stdout.trim(), 'dev');

  result = runBranchStart(['--tier', 'T1', '--base', 'missing-base', 'retry metadata repair', 'bot'], worktree);
  assert.notEqual(result.status, 0, 'a missing explicit base must fail before overwriting metadata');
  assert.match(result.stderr, /Base branch not found locally or on origin: missing-base/);
  const preservedBase = runCmd('git', ['config', '--get', `branch.${branch}.guardexBase`], repoDir);
  assert.equal(preservedBase.status, 0, preservedBase.stderr || preservedBase.stdout);
  assert.equal(preservedBase.stdout.trim(), 'dev');
});

test('agent-branch-start reuses a single dirty matching managed worktree from the protected checkout', () => {
  const { repoDir } = createBootstrappedRepo({ committed: true });

  let result = runBranchStart(['--tier', 'T1', 'add agents recodee billing sections', 'bot'], repoDir, {
    GUARDEX_OPENSPEC_AUTO_INIT: 'true',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const firstBranch = extractCreatedBranch(result.stdout);
  const firstWorktree = extractCreatedWorktree(result.stdout);
  fs.writeFileSync(path.join(firstWorktree, 'billing-note.txt'), 'unfinished billing work\n', 'utf8');

  result = runBranchStart(['--tier', 'T1', 'continue per user saas billing replacement', 'bot'], repoDir, {
    GUARDEX_OPENSPEC_AUTO_INIT: 'true',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Matched dirty managed worktree for requested task/);
  assert.match(result.stdout, new RegExp(`Reusing existing branch: ${escapeRegexLiteral(firstBranch)}`));
  assert.equal(extractCreatedWorktree(result.stdout), firstWorktree);

  const worktreeList = runCmd('git', ['worktree', 'list', '--porcelain'], repoDir);
  assert.equal(worktreeList.status, 0, worktreeList.stderr || worktreeList.stdout);
  assert.equal(
    (worktreeList.stdout.match(/^branch refs\/heads\/agent\//gm) || []).length,
    1,
    'dirty continuation routing should not create a duplicate agent branch',
  );
});

test('agent-branch-start skips a merged-and-cleaned worktree instead of reusing it for a new task', () => {
  const { repoDir } = createBootstrappedRepo({ committed: true });

  let result = runBranchStart(['--tier', 'T1', 'tui plan watcher validator', 'bot'], repoDir, {
    GUARDEX_OPENSPEC_AUTO_INIT: 'true',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const firstBranch = extractCreatedBranch(result.stdout);
  const firstWorktree = extractCreatedWorktree(result.stdout);

  // Simulate post-`gx branch finish --via-pr --cleanup` state on the
  // primary checkout: the branch had been published (upstream config set)
  // and the remote-tracking ref was then deleted by `push --delete`.
  let cmd = runCmd('git', ['config', `branch.${firstBranch}.remote`, 'origin'], repoDir);
  assert.equal(cmd.status, 0, cmd.stderr || cmd.stdout);
  cmd = runCmd('git', ['config', `branch.${firstBranch}.merge`, `refs/heads/${firstBranch}`], repoDir);
  assert.equal(cmd.status, 0, cmd.stderr || cmd.stdout);
  // Leave the worktree dirty so it would otherwise match the reuse heuristic.
  fs.writeFileSync(path.join(firstWorktree, 'leftover.txt'), 'merged-but-not-yet-pruned\n', 'utf8');

  // A new task whose slug tokens overlap with the merged-and-cleaned branch.
  result = runBranchStart(['--tier', 'T1', 'tui plan validator', 'bot'], repoDir, {
    GUARDEX_OPENSPEC_AUTO_INIT: 'true',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.doesNotMatch(result.stdout, /Matched dirty managed worktree for requested task/);
  assert.match(result.stderr, /Skipping merged-and-cleaned worktree/);
  assert.match(result.stdout, /Created branch: agent\/(codex|claude)\/tui-plan-validator-/);
  assert.notEqual(extractCreatedBranch(result.stdout), firstBranch);
  assert.notEqual(extractCreatedWorktree(result.stdout), firstWorktree);
});

test('agent-branch-start creates a fresh branch when dirty matching worktrees are ambiguous', () => {
  const { repoDir } = createBootstrappedRepo({ committed: true });

  let result = runBranchStart(['--tier', 'T1', 'billing alpha implementation', 'bot'], repoDir, {
    GUARDEX_OPENSPEC_AUTO_INIT: 'true',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const alphaWorktree = extractCreatedWorktree(result.stdout);
  fs.writeFileSync(path.join(alphaWorktree, 'alpha-billing-note.txt'), 'unfinished alpha billing work\n', 'utf8');

  result = runBranchStart(['--tier', 'T1', 'billing beta implementation', 'bot'], repoDir, {
    GUARDEX_OPENSPEC_AUTO_INIT: 'true',
    GUARDEX_BRANCH_START_REUSE_EXISTING: 'false',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const betaWorktree = extractCreatedWorktree(result.stdout);
  fs.writeFileSync(path.join(betaWorktree, 'beta-billing-note.txt'), 'unfinished beta billing work\n', 'utf8');

  result = runBranchStart(['--tier', 'T1', 'continue billing implementation', 'bot'], repoDir, {
    GUARDEX_OPENSPEC_AUTO_INIT: 'true',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.doesNotMatch(result.stdout, /Matched dirty managed worktree for requested task/);
  assert.match(result.stdout, /Created branch: agent\/codex\/continue-billing-implementation-/);

  const worktreeList = runCmd('git', ['worktree', 'list', '--porcelain'], repoDir);
  assert.equal(worktreeList.status, 0, worktreeList.stderr || worktreeList.stdout);
  assert.equal(
    (worktreeList.stdout.match(/^branch refs\/heads\/agent\//gm) || []).length,
    3,
    'ambiguous dirty matches should leave both old branches and create a new explicit lane',
  );
});


test('agent-branch-start moves protected-branch local changes into the new agent worktree', () => {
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

  const packageJsonPath = path.join(repoDir, 'package.json');
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  packageJson.name = 'demo-edited';
  fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(repoDir, 'scratch-note.txt'), 'untracked change\n', 'utf8');

  result = runBranchStart(['move-readme', 'bot'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const agentWorktree = extractCreatedWorktree(result.stdout);
  assert.match(result.stdout, /Moved local changes from 'main' into 'agent\/codex\//);

  const rootStatus = runCmd('git', ['status', '--short'], repoDir);
  assert.equal(rootStatus.status, 0, rootStatus.stderr || rootStatus.stdout);
  assert.equal(rootStatus.stdout.trim(), '', 'base branch checkout should be clean after auto-transfer');

  assert.match(fs.readFileSync(path.join(agentWorktree, 'package.json'), 'utf8'), /"name": "demo-edited"/);
  assert.equal(fs.existsSync(path.join(agentWorktree, 'scratch-note.txt')), true, 'untracked file should move');

  const stashList = runCmd('git', ['stash', 'list'], repoDir);
  assert.equal(stashList.status, 0, stashList.stderr || stashList.stdout);
  assert.doesNotMatch(stashList.stdout, /guardex-auto-transfer-/);
});

test('agent-branch-start restores protected-branch changes when startup fails after auto-transfer stash capture', () => {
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

  const packageJsonPath = path.join(repoDir, 'package.json');
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  packageJson.name = 'demo-failed-auto-transfer';
  fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8');
  fs.mkdirSync(path.join(repoDir, 'memory-bank'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'memory-bank', 'note.md'), 'keep me local\n', 'utf8');

  result = runBranchStart(['fail-after-auto-transfer', 'bot'], repoDir, {
    GUARDEX_TEST_FAIL_AFTER_AUTO_TRANSFER_STASH: '1',
  });
  assert.equal(result.status, 1, 'branch start should fail after the simulated post-stash error');
  assert.match(result.stderr, /Simulated failure after capturing auto-transfer stash/);
  assert.match(result.stderr, /Restored moved changes back to 'main' after startup failure/);

  const rootStatus = runCmd('git', ['status', '--short'], repoDir);
  assert.equal(rootStatus.status, 0, rootStatus.stderr || rootStatus.stdout);
  assert.match(rootStatus.stdout, / M package\.json/);
  assert.match(rootStatus.stdout, /\?\? memory-bank\//);

  const stashList = runCmd('git', ['stash', 'list'], repoDir);
  assert.equal(stashList.status, 0, stashList.stderr || stashList.stdout);
  assert.doesNotMatch(stashList.stdout, /guardex-auto-transfer-/);
});

test('agent-branch-start archives the auto-transfer stash instead of leaking it when restore also fails', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  // A dirty, tracked, non-excluded file so protected-branch auto-transfer fires.
  fs.writeFileSync(path.join(repoDir, 'work.txt'), 'original\n', 'utf8');
  let result = runCmd('git', ['add', 'work.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'add work.txt'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  fs.writeFileSync(path.join(repoDir, 'work.txt'), 'local edit\n', 'utf8');

  // Force capture-then-fail AND a failed restore-apply so the archive path runs.
  const scriptPath = path.resolve(__dirname, '..', 'scripts', 'agent-branch-start.sh');
  result = runCmd('bash', [scriptPath, 'archive-leak-fix', 'bot'], repoDir, {
    GUARDEX_TEST_FAIL_AFTER_AUTO_TRANSFER_STASH: '1',
    GUARDEX_TEST_FAIL_RESTORE_APPLY: '1',
  });
  assert.notEqual(result.status, 0, 'branch start should fail after the simulated error');

  // The un-appliable stash must NOT pile up in the stash list...
  const stashList = runCmd('git', ['stash', 'list'], repoDir);
  assert.doesNotMatch(stashList.stdout, /guardex-auto-transfer-/, 'stash must not leak');

  // ...it must be preserved as a permanent archive ref instead.
  const archived = runCmd('git', ['for-each-ref', '--format=%(refname)', 'refs/stash-archive'], repoDir);
  assert.match(archived.stdout, /refs\/stash-archive\/.*guardex-auto-transfer-/, 'work must be archived to a ref');
  assert.match(result.stderr, /Changes archived at refs\/stash-archive\//);
});

test('installed agent-branch-start script survives auto-transfer stash lookup under pipefail', () => {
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

  const packageJsonPath = path.join(repoDir, 'package.json');
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  packageJson.name = 'demo-script-auto-transfer';
  fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8');

  const branchStartScript = path.resolve(__dirname, '..', 'scripts', 'agent-branch-start.sh');

  result = runCmd('bash', [branchStartScript, 'script-auto-transfer', 'bot'], repoDir, {
    GUARDEX_CLI_ENTRY: cliPath,
    GUARDEX_NODE_BIN: process.execPath,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Created branch: agent\/codex\/script-auto-transfer-/);

  const agentWorktree = extractCreatedWorktree(result.stdout);
  assert.equal(fs.existsSync(path.join(agentWorktree, 'package.json')), true, 'worktree should be created');

  const rootStatus = runCmd('git', ['status', '--short'], repoDir);
  assert.equal(rootStatus.status, 0, rootStatus.stderr || rootStatus.stdout);
  assert.equal(rootStatus.stdout.trim(), '', 'base branch checkout should be clean after auto-transfer');

  const stashList = runCmd('git', ['stash', 'list'], repoDir);
  assert.equal(stashList.status, 0, stashList.stderr || stashList.stdout);
  assert.doesNotMatch(stashList.stdout, /guardex-auto-transfer-/);
});


test('agent-branch-start leaves removed workflow helpers out of new worktrees', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const localCodexAgent = path.join(repoDir, 'scripts', 'codex-agent.sh');
  assert.equal(fs.existsSync(localCodexAgent), false, 'zero-copy setup should not provision local codex-agent helper');

  result = runBranchStart(['hydrate-codex', 'bot'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.doesNotMatch(result.stdout, /Hydrated local helper in worktree: scripts\/codex-agent\.sh/);

  const createdWorktree = extractCreatedWorktree(result.stdout);
  const worktreeCodexAgent = path.join(createdWorktree, 'scripts', 'codex-agent.sh');
  assert.equal(fs.existsSync(worktreeCodexAgent), false, 'worktree should stay zero-copy for codex-agent helper');
});


test('agent-branch-start isolates dependencies and refuses nonrelocatable Python environments', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const infoExcludePath = path.join(repoDir, '.git', 'info', 'exclude');
  fs.appendFileSync(infoExcludePath, '\n.venv\nnode_modules\napps/frontend/node_modules\napps/backend/node_modules\n', 'utf8');

  const dependencyDirs = ['.venv', 'node_modules', 'apps/frontend/node_modules', 'apps/backend/node_modules'];
  for (const relativeDir of dependencyDirs) {
    const sourceDir = path.join(repoDir, relativeDir);
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, '.guardex-link-marker'), 'present\n', 'utf8');
  }
  fs.mkdirSync(path.join(repoDir, '.venv', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.venv', 'bin', 'python3'), '#!/usr/bin/env python3\n', 'utf8');

  result = runBranchStart(['hydrate-deps', 'bot'], repoDir, {
    GUARDEX_PROTECTED_BRANCHES: 'main',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Python environments are not relocatable/);
  assert.match(result.stdout, /provision copied: "apps\/frontend\/node_modules"/);
  assert.match(result.stdout, /provision copied: "apps\/backend\/node_modules"/);

  const createdWorktree = extractCreatedWorktree(result.stdout);
  assert.equal(fs.existsSync(path.join(createdWorktree, 'node_modules')), true, 'root node_modules should exist in the worktree');
  for (const relativeDir of dependencyDirs.filter((dir) => dir !== '.venv')) {
    const sourceDir = path.join(repoDir, relativeDir);
    const linkedDir = path.join(createdWorktree, relativeDir);
    assert.equal(fs.existsSync(linkedDir), true, `worktree path should exist: ${relativeDir}`);
    assert.equal(fs.lstatSync(linkedDir).isSymbolicLink(), false, `worktree path must be private: ${relativeDir}`);
    assert.equal(
      fs.existsSync(path.join(linkedDir, '.guardex-link-marker')),
      true,
      `copy should include source contents: ${relativeDir}`,
    );
    fs.writeFileSync(path.join(linkedDir, '.guardex-link-marker'), 'changed');
    assert.equal(fs.readFileSync(path.join(sourceDir, '.guardex-link-marker'), 'utf8'), 'present\n');
  }
  assert.equal(
    fs.existsSync(path.join(createdWorktree, '.venv', 'bin', 'python3')),
    false,
    'Python environments must be recreated, not shared or copied across paths',
  );
});


test('agent-branch-start keeps T1 direct with no OpenSpec scaffold', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runBranchStart(['--tier', 'T1', 'simple: tighten copy', 'bot'], repoDir, {
    GUARDEX_OPENSPEC_AUTO_INIT: 'true',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /\[agent-branch-start\] OpenSpec tier: T1/);
  assert.match(result.stdout, /\[agent-branch-start\] OpenSpec change: skipped by tier T1/);
  assert.match(result.stdout, /\[agent-branch-start\] OpenSpec plan: skipped by tier T1/);
  assert.match(result.stdout, /\[agent-branch-start\] Ready:/);
  assert.match(result.stdout, /  branch:   agent\/codex\/simple-tighten-copy-/);
  assert.match(result.stdout, /  next:\n    cd "/);
  assert.match(
    result.stdout,
    /gx branch finish --branch "agent\/codex\/simple-tighten-copy-[^"]+" --base dev --via-pr --wait-for-merge --cleanup/,
  );

  const createdWorktree = extractCreatedWorktree(result.stdout);

  assert.doesNotMatch(createdWorktree, /masterplan/);
  assert.equal(
    fs.existsSync(path.join(createdWorktree, 'openspec')),
    false,
    'T1 branch start should not create OpenSpec artifacts',
  );
});


test('agent-branch-start defaults to direct T1 with no OpenSpec scaffold', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  // No --tier: resolve to direct T1 without documentation churn.
  result = runBranchStart(['tighten copy', 'bot'], repoDir, {
    GUARDEX_OPENSPEC_AUTO_INIT: 'true',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /\[agent-branch-start\] OpenSpec tier: T1/);
  assert.match(result.stdout, /\[agent-branch-start\] OpenSpec change: skipped by tier T1/);
  assert.doesNotMatch(result.stdout, /T1 minimal scaffold/);

  const createdWorktree = extractCreatedWorktree(result.stdout);
  assert.equal(
    fs.existsSync(path.join(createdWorktree, 'openspec')),
    false,
    'default T1 must not create OpenSpec artifacts',
  );
});


test('agent-branch-start honors T2 full change scaffolding without a plan workspace', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runBranchStart(['--tier', 'T2', 'improve-routing-decider', 'bot'], repoDir, {
    GUARDEX_OPENSPEC_AUTO_INIT: 'true',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /\[agent-branch-start\] OpenSpec tier: T2/);
  assert.match(result.stdout, /\[agent-branch-start\] OpenSpec plan: skipped by tier T2/);

  const createdWorktree = extractCreatedWorktree(result.stdout);
  const changeSlug = extractOpenSpecChangeSlug(result.stdout);
  const changeDir = path.join(createdWorktree, 'openspec', 'changes', changeSlug);

  assert.doesNotMatch(createdWorktree, /masterplan/);
  assert.equal(fs.existsSync(path.join(changeDir, '.openspec.yaml')), true, '.openspec.yaml missing');
  assert.equal(fs.existsSync(path.join(changeDir, 'proposal.md')), true, 'proposal.md missing');
  assert.equal(fs.existsSync(path.join(changeDir, 'tasks.md')), true, 'tasks.md missing');
  assert.equal(
    fs.existsSync(path.join(changeDir, 'specs', 'improve-routing-decider', 'spec.md')),
    true,
    'spec.md missing',
  );
  assert.equal(
    fs.existsSync(path.join(createdWorktree, 'openspec', 'plan', changeSlug)),
    false,
    'T2 branch start should not create a plan workspace',
  );
});


test('protect command manages configured protected branches', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);

  let result = runNode(['protect', 'list', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /dev, main, master/);

  result = runNode(['protect', 'add', 'release', 'staging', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /release, staging/);

  result = runNode(['protect', 'list', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /dev, main, master, release, staging/);

  result = runNode(['protect', 'remove', 'dev', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runNode(['protect', 'list', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /main, master, release, staging/);

  result = runNode(['protect', 'reset', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /reset to defaults/);
});


test('pre-commit allows human commits on custom protected branches with remote counterpart', () => {
  const repoDir = initRepoOnBranch('release');
  seedCommit(repoDir);
  attachOriginRemoteForBranch(repoDir, 'release');

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runNode(['protect', 'add', 'release', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const hookResult = runCmd('bash', ['.githooks/pre-commit'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '0',
    VSCODE_GIT_IPC_HANDLE: '1',
  });
  assert.equal(hookResult.status, 0, hookResult.stderr || hookResult.stdout);
});


test('pre-commit allows human commits on protected branches from VS Code Source Control env by default', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);

  const hookResult = runCmd(
    'bash',
    ['.githooks/pre-commit'],
    repoDir,
    {
      ALLOW_COMMIT_ON_PROTECTED_BRANCH: '0',
      VSCODE_GIT_IPC_HANDLE: '1',
      VSCODE_GIT_ASKPASS_NODE: '1',
      VSCODE_IPC_HOOK_CLI: '1',
    },
  );
  assert.equal(hookResult.status, 0, hookResult.stderr || hookResult.stdout);
});


test('pre-commit allows human commits on protected local-only branches', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);

  const hookResult = runCmd(
    'bash',
    ['.githooks/pre-commit'],
    repoDir,
    {
      ALLOW_COMMIT_ON_PROTECTED_BRANCH: '0',
      VSCODE_GIT_IPC_HANDLE: '1',
      VSCODE_GIT_ASKPASS_NODE: '1',
      VSCODE_IPC_HOOK_CLI: '1',
    },
  );
  assert.equal(hookResult.status, 0, hookResult.stderr || hookResult.stdout);
});


test('pre-commit blocks Claude Code sessions on protected branches', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);

  const hookResult = runCmd(
    'bash',
    ['.githooks/pre-commit'],
    repoDir,
    {
      ALLOW_COMMIT_ON_PROTECTED_BRANCH: '0',
      CLAUDECODE: '1',
      GUARDEX_AUTO_REROUTE_PROTECTED_BRANCH: '0',
    },
  );
  assert.equal(hookResult.status, 1, hookResult.stderr || hookResult.stdout);
  assert.match(hookResult.stderr, /\[agent-branch-guard\] Direct commits on protected branches are blocked\./);
});


test('pre-commit blocks codex commits on protected local-only branches even from VS Code Source Control env', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);

  const hookResult = runCmd(
    'bash',
    ['.githooks/pre-commit'],
    repoDir,
    {
      ALLOW_COMMIT_ON_PROTECTED_BRANCH: '0',
      CODEX_THREAD_ID: 'test-thread',
      VSCODE_GIT_IPC_HANDLE: '1',
      VSCODE_GIT_ASKPASS_NODE: '1',
      VSCODE_IPC_HOOK_CLI: '1',
    },
  );
  assert.equal(hookResult.status, 1, hookResult.stderr || hookResult.stdout);
  assert.match(hookResult.stderr, /\[guardex-preedit-guard\] Codex edit\/commit detected on a protected branch\./);
});


test('adaptive worktree mode allows agent commits and pushes on protected main', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);
  fs.writeFileSync(path.join(repoDir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'notes-main.txt'), 'small direct change\n', 'utf8');

  let result = runCmd('git', ['add', 'notes-main.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'small adaptive direct change'], repoDir, {
    CODEX_THREAD_ID: 'test-thread',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const lockRegistryPath = path.join(repoDir, '.omx', 'state', 'agent-file-locks.json');
  const lockRegistry = fs.existsSync(lockRegistryPath)
    ? JSON.parse(fs.readFileSync(lockRegistryPath, 'utf8'))
    : { locks: {} };
  assert.deepEqual(lockRegistry.locks || {}, {}, 'adaptive direct commits must not create durable file claims');

  result = runCmd(
    'bash',
    [
      '-lc',
      `printf '%s\n' 'refs/heads/main 1111111111111111111111111111111111111111 refs/heads/main 0000000000000000000000000000000000000000' | .githooks/pre-push origin origin`,
    ],
    repoDir,
    { CODEX_THREAD_ID: 'test-thread' },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('adaptive worktree mode recognizes SHA-256 null object IDs', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);
  fs.writeFileSync(path.join(repoDir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n', 'utf8');

  const sha256Oid = '1'.repeat(64);
  const sha256NullOid = '0'.repeat(64);
  let result = runCmd(
    'bash',
    [
      '-lc',
      `printf '%s\\n' 'refs/heads/main ${sha256Oid} refs/heads/main ${sha256NullOid}' | .githooks/pre-push origin origin`,
    ],
    repoDir,
    { CODEX_THREAD_ID: 'test-thread' },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runCmd(
    'bash',
    [
      '-lc',
      `printf '%s\\n' '(delete) ${sha256NullOid} refs/heads/main ${sha256Oid}' | .githooks/pre-push origin origin`,
    ],
    repoDir,
    { CODEX_THREAD_ID: 'test-thread' },
  );
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr, /Codex push detected toward protected branch/);
});

test('adaptive worktree mode rejects protected pushes mixed with non-branch refs', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);
  fs.writeFileSync(path.join(repoDir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n', 'utf8');

  const result = runCmd(
    'bash',
    [
      '-lc',
      `printf '%s\n' 'refs/heads/main 1111111111111111111111111111111111111111 refs/heads/main 0000000000000000000000000000000000000000' 'refs/tags/v1 2222222222222222222222222222222222222222 refs/tags/v1 0000000000000000000000000000000000000000' | .githooks/pre-push origin origin`,
    ],
    repoDir,
    { CODEX_THREAD_ID: 'test-thread' },
  );
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr, /Codex push detected toward protected branch/);
});

test('adaptive rewritten commit completes through the installed pre-commit hook', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);
  fs.writeFileSync(path.join(repoDir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'wrapped.txt'), 'wrapped commit\n', 'utf8');
  let result = runCmd('git', ['add', 'wrapped.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const sessionEnv = {
    ...stripAgentSessionEnv(process.env),
    CODEX_THREAD_ID: 'adaptive-wrapper-owner',
    GUARDEX_CLI_ENTRY: cliPath,
    GUARDEX_WORKTREE_MODE: 'adaptive',
    GUARDEX_NODE_BIN: process.execPath,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const skillGuardHook = path.resolve(__dirname, '..', '.claude', 'hooks', 'skill_guard.py');
  const hookResult = cp.spawnSync('python3', [skillGuardHook], {
    cwd: repoDir,
    encoding: 'utf8',
    env: sessionEnv,
    input: JSON.stringify({
      session_id: 'adaptive-wrapper-owner',
      cwd: repoDir,
      tool_name: 'Bash',
      tool_input: { command: 'git commit -m wrapped' },
    }),
  });
  assert.equal(hookResult.status, 0, hookResult.stderr || hookResult.stdout);
  const rewritten = JSON.parse(hookResult.stdout).hookSpecificOutput.updatedInput.command;

  result = cp.spawnSync('bash', ['-lc', rewritten], {
    cwd: repoDir,
    encoding: 'utf8',
    env: sessionEnv,
    timeout: 5000,
  });
  assert.equal(result.status, 0, result.error || result.stderr || result.stdout);
  assert.match(result.stdout, /wrapped/);
});

test('adaptive lease helper rejects a stale same-session lease during foreign lock ownership', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  const helper = path.resolve(__dirname, '..', 'package/gitguardex/templates', 'scripts', 'guardex-env.sh');
  const commonDirResult = runCmd('git', ['rev-parse', '--git-common-dir'], repoDir);
  assert.equal(commonDirResult.status, 0, commonDirResult.stderr || commonDirResult.stdout);
  const commonDir = path.resolve(repoDir, commonDirResult.stdout.trim());
  const stateDir = path.join(commonDir, 'gitguardex');
  const lockPath = path.join(stateDir, 'adaptive-direct-session.lock');
  const leasePath = path.join(stateDir, 'adaptive-direct-session.json');
  const readyPath = path.join(stateDir, 'foreign-lock-ready');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    leasePath,
    `${JSON.stringify({ session_id: 'stale-owner', last_seen_epoch: Date.now() / 1000 })}\n`,
  );

  const result = runCmd(
    'bash',
    [
      '-lc',
      `source '${helper}'; python3 -c 'import fcntl, sys, time; from pathlib import Path; handle=open(sys.argv[1], "a+"); fcntl.flock(handle.fileno(), fcntl.LOCK_EX); Path(sys.argv[2]).touch(); time.sleep(0.5)' '${lockPath}' '${readyPath}' & holder=$!; while [[ ! -e '${readyPath}' ]]; do sleep 0.01; done; guardex_claim_adaptive_session_lease '${repoDir}' stale-owner; status=$?; wait "$holder"; exit "$status"`,
    ],
    repoDir,
  );
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /owned by another active agent session/);
});

test('adaptive lease helper rejects isolated claims while holding the shared lock', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  const helper = path.resolve(__dirname, '..', 'package/gitguardex/templates', 'scripts', 'guardex-env.sh');
  const otherWorktree = path.join(repoDir, 'other-lane');
  let result = runCmd('git', ['worktree', 'add', '-q', '-b', 'agent/other/lane', otherWorktree], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const stateDir = path.join(otherWorktree, '.omx', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, 'agent-file-locks.json'),
    `${JSON.stringify({ locks: { 'claimed.txt': { branch: 'agent/other/lane' } } })}\n`,
  );

  result = runCmd(
    'bash',
    ['-lc', `source '${helper}'; guardex_claim_adaptive_session_lease '${repoDir}' direct-owner`],
    repoDir,
  );
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /blocked by an active isolated lane/);
});

test('empty repo worktree-mode override falls back to adaptive Git config', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);
  fs.writeFileSync(path.join(repoDir, '.env'), 'GUARDEX_WORKTREE_MODE=\n', 'utf8');
  let result = runCmd('git', ['config', '--local', 'multiagent.worktreeMode', 'adaptive'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  fs.writeFileSync(path.join(repoDir, 'notes-main.txt'), 'configured adaptive change\n', 'utf8');
  result = runCmd('git', ['add', 'notes-main.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'configured adaptive direct change'], repoDir, {
    CODEX_THREAD_ID: 'adaptive-config-owner',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});


test('adaptive worktree mode gives one agent session exclusive protected-main commit ownership', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);
  fs.writeFileSync(path.join(repoDir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n', 'utf8');

  fs.writeFileSync(path.join(repoDir, 'first.txt'), 'first\n', 'utf8');
  let result = runCmd('git', ['add', 'first.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'first adaptive owner'], repoDir, {
    CODEX_THREAD_ID: 'adaptive-owner-a',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  fs.writeFileSync(path.join(repoDir, 'second.txt'), 'second\n', 'utf8');
  result = runCmd('git', ['add', 'second.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'competing adaptive owner'], repoDir, {
    CODEX_THREAD_ID: 'adaptive-owner-b',
  });
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /another agent session owns this checkout/);
});

test('adaptive worktree mode rejects non-finite protected-main lease TTLs', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);
  fs.writeFileSync(path.join(repoDir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'invalid-ttl.txt'), 'invalid\n', 'utf8');
  let result = runCmd('git', ['add', 'invalid-ttl.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  for (const ttl of ['nan', 'inf']) {
    result = runCmd('git', ['commit', '-m', `reject ${ttl} lease`], repoDir, {
      CODEX_THREAD_ID: `adaptive-${ttl}`,
      GUARDEX_ADAPTIVE_SESSION_LEASE_SEC: ttl,
    });
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /another agent session owns this checkout/);
  }
});


test('adaptive pre-commit validates staged files against claims in the current checkout', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);
  fs.writeFileSync(path.join(repoDir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n', 'utf8');
  const stateDir = path.join(repoDir, '.omx', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, 'agent-file-locks.json'),
    `${JSON.stringify({ locks: { 'claimed.txt': { branch: 'agent/other/lane' } } })}\n`,
    'utf8',
  );
  fs.writeFileSync(path.join(repoDir, 'claimed.txt'), 'claimed elsewhere\n', 'utf8');

  let result = runCmd('git', ['add', 'claimed.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'must respect current checkout claim'], repoDir, {
    CODEX_THREAD_ID: 'adaptive-owner',
  });
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /Files claimed by another owner/);
});


test('adaptive worktree hooks fail closed when the competition helper is unavailable', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);
  fs.rmSync(path.join(repoDir, 'scripts', 'guardex-env.sh'));

  fs.writeFileSync(path.join(repoDir, 'notes-main.txt'), 'small direct change\n', 'utf8');
  let result = runCmd('git', ['add', 'notes-main.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('bash', ['.githooks/pre-commit'], repoDir, {
    CODEX_THREAD_ID: 'test-thread',
    GUARDEX_WORKTREE_MODE: 'adaptive',
  });
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /Adaptive direct commit blocked/);

  result = runCmd(
    'bash',
    [
      '-lc',
      `printf '%s\n' 'refs/heads/main 1111111111111111111111111111111111111111 refs/heads/main 0000000000000000000000000000000000000000' | .githooks/pre-push origin origin`,
    ],
    repoDir,
    { CODEX_THREAD_ID: 'test-thread', GUARDEX_WORKTREE_MODE: 'adaptive' },
  );
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /Adaptive direct push blocked/);
});


test('adaptive worktree detection fails closed when the worktree list is unavailable', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const helper = path.join(repoRoot, 'package/gitguardex/templates', 'scripts', 'guardex-env.sh');
  const result = runCmd(
    'bash',
    [
      '-lc',
      `source '${helper}'; guardex_git_clean_env() { return 1; }; guardex_repo_has_competing_worktree_activity '${repoRoot}' node`,
    ],
    repoRoot,
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
});


test('adaptive worktree detection fails closed when the sibling lock parser is unavailable', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  const linkedWorktree = path.join(repoDir, '.omx', 'agent-worktrees', 'other-lane');
  let result = runCmd(
    'git',
    ['worktree', 'add', '-b', 'agent/other/lock-parser', linkedWorktree],
    repoDir,
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const stateDir = path.join(linkedWorktree, '.omx', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'agent-file-locks.json'), '{"locks":{}}\n', 'utf8');

  const helper = path.resolve(__dirname, '..', 'package/gitguardex/templates', 'scripts', 'guardex-env.sh');
  result = runCmd(
    'bash',
    [
      '-lc',
      `source '${helper}'; guardex_repo_has_competing_worktree_activity '${repoDir}' '${path.join(repoDir, 'missing-node')}'`,
    ],
    repoDir,
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
});


test('adaptive worktree detection ignores the current linked worktree by path', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  const linkedWorktree = path.join(repoDir, '.omx', 'agent-worktrees', 'current-lane');
  let result = runCmd(
    'git',
    ['worktree', 'add', '-b', 'agent/current/lane', linkedWorktree],
    repoDir,
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  fs.writeFileSync(path.join(linkedWorktree, 'current-dirty.txt'), 'current lane work\n', 'utf8');

  const helper = path.resolve(__dirname, '..', 'package/gitguardex/templates', 'scripts', 'guardex-env.sh');
  result = runCmd(
    'bash',
    ['-lc', `source '${helper}'; guardex_repo_has_competing_worktree_activity '${linkedWorktree}' node`],
    linkedWorktree,
  );
  assert.equal(result.status, 1, `current worktree must not compete with itself: ${result.stderr}`);
});


test('adaptive worktree mode ignores stale remote branches but blocks shared lock refs', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-shared-remote-'));
  let result = runCmd('git', ['init', '--bare', '-q'], remoteDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['remote', 'add', 'shared', remoteDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['push', '-q', 'shared', 'HEAD:refs/heads/agent/remote/lane'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['config', 'multiagent.sharedState', 'git'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['config', 'multiagent.sharedStateRemote', 'shared'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);
  fs.writeFileSync(path.join(repoDir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n', 'utf8');

  fs.writeFileSync(path.join(repoDir, 'stale-agent-branch.txt'), 'allowed\n', 'utf8');
  result = runCmd('git', ['add', 'stale-agent-branch.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'stale remote branch is inactive'], repoDir, {
    CODEX_THREAD_ID: 'test-thread',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runCmd('git', ['push', '-q', 'shared', 'HEAD:refs/gitguardex/locks/remote-lane'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  fs.writeFileSync(path.join(repoDir, 'notes-main.txt'), 'small direct change\n', 'utf8');
  result = runCmd('git', ['add', 'notes-main.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'blocked by remote shared lane'], repoDir, {
    CODEX_THREAD_ID: 'test-thread',
  });
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /Adaptive direct commit blocked: another agent lane has dirty files or locks\./);
});


test('adaptive worktree mode blocks indirect, deleted, and non-fast-forward protected pushes', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);
  fs.writeFileSync(path.join(repoDir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n', 'utf8');

  let result = runCmd('git', ['rev-parse', 'HEAD'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const remoteSha = result.stdout.trim();

  fs.writeFileSync(path.join(repoDir, 'next.txt'), 'next\n', 'utf8');
  result = runCmd('git', ['add', 'next.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'next protected commit'], repoDir, {
    CODEX_THREAD_ID: 'test-thread',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['rev-parse', 'HEAD'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const localSha = result.stdout.trim();

  const pushes = [
    `refs/heads/agent/foo ${localSha} refs/heads/main ${remoteSha}`,
    `(delete) 0000000000000000000000000000000000000000 refs/heads/main ${remoteSha}`,
    `refs/heads/main ${remoteSha} refs/heads/main ${localSha}`,
    [
      `refs/heads/main ${localSha} refs/heads/main ${remoteSha}`,
      `refs/heads/dev ${localSha} refs/heads/dev ${remoteSha}`,
    ].join('\n'),
    [
      `refs/heads/main ${localSha} refs/heads/main ${remoteSha}`,
      `refs/heads/agent/other ${localSha} refs/heads/agent/other ${remoteSha}`,
    ].join('\n'),
  ];
  for (const push of pushes) {
    result = runCmd(
      'bash',
      ['-lc', `printf '%s\\n' '${push}' | .githooks/pre-push origin origin`],
      repoDir,
      { CODEX_THREAD_ID: 'test-thread' },
    );
    assert.notEqual(result.status, 0, `push must be blocked: ${push}`);
  }
});


test('adaptive worktree mode blocks direct agent commits while another lane has changes', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);
  fs.writeFileSync(path.join(repoDir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n', 'utf8');

  const otherWorktree = path.join(repoDir, '.omx', 'agent-worktrees', 'other-lane');
  let result = runCmd(
    'git',
    ['worktree', 'add', '-b', 'agent/other/concurrent-change', otherWorktree],
    repoDir,
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  fs.writeFileSync(path.join(otherWorktree, 'other-change.txt'), 'in progress\n', 'utf8');

  fs.writeFileSync(path.join(repoDir, 'notes-main.txt'), 'small direct change\n', 'utf8');
  result = runCmd('git', ['add', 'notes-main.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'blocked adaptive direct change'], repoDir, {
    CODEX_THREAD_ID: 'test-thread',
  });
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /Adaptive direct commit blocked: another agent lane has dirty files or locks\./);
  assert.match(result.stderr, /gx branch start --new --no-transfer/);

  fs.rmSync(path.join(otherWorktree, 'other-change.txt'));
  const stateDir = path.join(otherWorktree, '.omx', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'agent-file-locks.json'), '{"locks":[]}\n', 'utf8');
  result = runCmd('git', ['commit', '-m', 'blocked by invalid sibling lock state'], repoDir, {
    CODEX_THREAD_ID: 'test-thread',
  });
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /Adaptive direct commit blocked: another agent lane has dirty files or locks\./);

  result = runCmd(
    'bash',
    [
      '-lc',
      `printf '%s\n' 'refs/heads/main 1111111111111111111111111111111111111111 refs/heads/main 0000000000000000000000000000000000000000' | .githooks/pre-push origin origin`,
    ],
    repoDir,
    { CODEX_THREAD_ID: 'test-thread' },
  );
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /Adaptive direct push blocked: another agent lane has dirty files or locks\./);
});


test('adaptive shared-state detection fails closed when no timeout utility is available', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);
  const marker = path.join(repoDir, 'unbounded-remote-probe');
  const helper = path.resolve(__dirname, '..', 'package/gitguardex/templates', 'scripts', 'guardex-env.sh');
  const result = runCmd(
    'bash',
    [
      '-lc',
      `source '${helper}'; export GUARDEX_SHARED_STATE=git GUARDEX_SHARED_STATE_REMOTE=origin; command() { return 1; }; guardex_git_clean_env() { : > '${marker}'; return 1; }; guardex_repo_has_shared_agent_activity '${repoDir}'`,
    ],
    repoDir,
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.existsSync(marker), false, 'must not start an unbounded remote query');
});


test('pre-push allows human pushes to protected branches from VS Code Source Control env by default', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);

  const hookResult = runCmd(
    'bash',
    [
      '-lc',
      `printf '%s\\n' 'refs/heads/main 1111111111111111111111111111111111111111 refs/heads/main 0000000000000000000000000000000000000000' | .githooks/pre-push origin origin`,
    ],
    repoDir,
    {
      VSCODE_GIT_IPC_HANDLE: '1',
      VSCODE_GIT_ASKPASS_NODE: '1',
      VSCODE_IPC_HOOK_CLI: '1',
    },
  );
  assert.equal(hookResult.status, 0, hookResult.stderr || hookResult.stdout);
});


test('pre-push blocks Claude Code sessions pushing to protected branches', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);

  const hookResult = runCmd(
    'bash',
    [
      '-lc',
      `printf '%s\\n' 'refs/heads/main 1111111111111111111111111111111111111111 refs/heads/main 0000000000000000000000000000000000000000' | .githooks/pre-push origin origin`,
    ],
    repoDir,
    {
      CLAUDECODE: '1',
    },
  );
  assert.equal(hookResult.status, 1, hookResult.stderr || hookResult.stdout);
  assert.match(hookResult.stderr, /\[agent-branch-guard\] Push to protected branch blocked\./);
});


test('pre-commit allows human commits on protected branches even when VS Code write-opt-in is explicitly disabled', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);

  let configResult = runCmd(
    'git',
    ['config', 'multiagent.allowVscodeProtectedBranchWrites', 'false'],
    repoDir,
  );
  assert.equal(configResult.status, 0, configResult.stderr || configResult.stdout);

  const hookResult = runCmd(
    'bash',
    ['.githooks/pre-commit'],
    repoDir,
    {
      ALLOW_COMMIT_ON_PROTECTED_BRANCH: '0',
      VSCODE_GIT_IPC_HANDLE: '1',
      VSCODE_GIT_ASKPASS_NODE: '1',
      VSCODE_IPC_HOOK_CLI: '1',
    },
  );
  assert.equal(hookResult.status, 0, hookResult.stderr || hookResult.stdout);
});


test('pre-commit allows human commits on protected branches under TERM_PROGRAM=vscode', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);
  attachOriginRemote(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);

  let configResult = runCmd(
    'git',
    ['config', 'multiagent.allowVscodeProtectedBranchWrites', 'true'],
    repoDir,
  );
  assert.equal(configResult.status, 0, configResult.stderr || configResult.stdout);

  const hookResult = runCmd(
    'bash',
    ['.githooks/pre-commit'],
    repoDir,
    {
      ALLOW_COMMIT_ON_PROTECTED_BRANCH: '0',
      TERM_PROGRAM: 'vscode',
    },
  );
  assert.equal(hookResult.status, 0, hookResult.stderr || hookResult.stdout);
});


test('pre-push allows non-codex protected branch pushes from VS Code Source Control env when explicitly enabled', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);

  let configResult = runCmd(
    'git',
    ['config', 'multiagent.allowVscodeProtectedBranchWrites', 'true'],
    repoDir,
  );
  assert.equal(configResult.status, 0, configResult.stderr || configResult.stdout);

  const hookResult = runCmd(
    'bash',
    [
      '-lc',
      `printf '%s\\n' 'refs/heads/main 1111111111111111111111111111111111111111 refs/heads/main 0000000000000000000000000000000000000000' | .githooks/pre-push origin origin`,
    ],
    repoDir,
    {
      VSCODE_GIT_IPC_HANDLE: '1',
      VSCODE_GIT_ASKPASS_NODE: '1',
      VSCODE_IPC_HOOK_CLI: '1',
    },
  );
  assert.equal(hookResult.status, 0, hookResult.stderr || hookResult.stdout);
});


test('pre-push blocks codex protected branch pushes even from VS Code Source Control env', () => {
  const repoDir = initRepoOnBranch('main');
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);

  const hookResult = runCmd(
    'bash',
    [
      '-lc',
      `printf '%s\\n' 'refs/heads/main 1111111111111111111111111111111111111111 refs/heads/main 0000000000000000000000000000000000000000' | .githooks/pre-push origin origin`,
    ],
    repoDir,
    {
      CODEX_THREAD_ID: 'test-thread',
      VSCODE_GIT_IPC_HANDLE: '1',
      VSCODE_GIT_ASKPASS_NODE: '1',
      VSCODE_IPC_HOOK_CLI: '1',
    },
  );
  assert.equal(hookResult.status, 1, hookResult.stderr || hookResult.stdout);
  assert.match(hookResult.stderr, /\[guardex-preedit-guard\] Codex push detected toward protected branch\./);
});


test('repo .env GUARDEX_ON=false disables bootstrap scripts and git hook enforcement', () => {
  const repoDir = initRepo();

  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['commit', '-m', 'apply gx setup'], repoDir, {
    ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  fs.writeFileSync(path.join(repoDir, '.env'), 'GUARDEX_ON=false\n', 'utf8');

  result = runBranchStart(['disabled-toggle', 'bot', 'dev'], repoDir);
  assert.notEqual(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stderr, /GitGuardex is disabled for this repo/);

  const preCommitResult = runCmd('bash', ['.githooks/pre-commit'], repoDir, {
    CODEX_THREAD_ID: 'test-thread',
  });
  assert.equal(preCommitResult.status, 0, preCommitResult.stderr || preCommitResult.stdout);

  const prePushResult = runCmd(
    'bash',
    [
      '-lc',
      `printf '%s\\n' 'refs/heads/dev 1111111111111111111111111111111111111111 refs/heads/dev 0000000000000000000000000000000000000000' | .githooks/pre-push origin origin`,
    ],
    repoDir,
    {
      CODEX_THREAD_ID: 'test-thread',
    },
  );
  assert.equal(prePushResult.status, 0, prePushResult.stderr || prePushResult.stdout);

  const checkoutResult = runCmd(
    'git',
    ['checkout', '-b', 'feature/guardex-off'],
    repoDir,
    { CODEX_THREAD_ID: 'test-thread' },
  );
  assert.equal(checkoutResult.status, 0, checkoutResult.stderr || checkoutResult.stdout);
  const currentBranch = runCmd('git', ['rev-parse', '--abbrev-ref', 'HEAD'], repoDir);
  assert.equal(currentBranch.stdout.trim(), 'feature/guardex-off');
});


test('post-checkout guard skips auto-revert and auto-stash when primary tree is dirty', () => {
  const { repoDir } = createBootstrappedRepo({ branch: 'main', committed: true });

  const packageJsonPath = path.join(repoDir, 'package.json');
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  packageJson.description = 'dirty primary edit';
  fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(repoDir, 'untracked-primary.txt'), 'untracked primary work\n', 'utf8');

  const checkoutResult = runCmd('git', ['checkout', '-b', 'feature/dirty-primary'], repoDir, {
    CODEX_THREAD_ID: 'test-thread',
  });
  assert.equal(checkoutResult.status, 0, checkoutResult.stderr || checkoutResult.stdout);
  assert.match(checkoutResult.stderr, /Working tree dirty .* auto-revert skipped/);

  const currentBranch = runCmd('git', ['rev-parse', '--abbrev-ref', 'HEAD'], repoDir);
  assert.equal(currentBranch.status, 0, currentBranch.stderr || currentBranch.stdout);
  assert.equal(currentBranch.stdout.trim(), 'feature/dirty-primary');

  const currentPackageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  assert.equal(currentPackageJson.description, 'dirty primary edit');
  assert.equal(fs.existsSync(path.join(repoDir, 'untracked-primary.txt')), true);

  const stashList = runCmd('git', ['stash', 'list'], repoDir);
  assert.equal(stashList.status, 0, stashList.stderr || stashList.stdout);
  assert.doesNotMatch(stashList.stdout, /guardex-auto-revert/);
});


test('post-merge auto-runs cleanup on base branch and skips non-base branches', () => {
  const repoDir = initRepo();
  seedCommit(repoDir);

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);

  const markerPath = path.join(repoDir, '.post-merge-cleanup-args');
  fs.writeFileSync(
    path.join(repoDir, 'bin', 'multiagent-safety.js'),
    '#!/usr/bin/env node\n' +
      "const fs = require('node:fs');\n" +
      "const marker = process.env.GUARDEX_POST_MERGE_MARKER;\n" +
      "if (marker) fs.appendFileSync(marker, process.argv.slice(2).join(' ') + '\\n', 'utf8');\n",
    'utf8',
  );
  const postMergeAsset = path.join(__dirname, '..', 'package/gitguardex/templates', 'githooks', 'post-merge');
  const hookDispatchEnv = {
    GUARDEX_POST_MERGE_MARKER: markerPath,
    GUARDEX_CLI_ENTRY: path.join(repoDir, 'bin', 'multiagent-safety.js'),
    GUARDEX_NODE_BIN: process.execPath,
  };

  let result = runCmd('bash', [postMergeAsset, '0'], repoDir, hookDispatchEnv);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  let invocations = fs
    .readFileSync(markerPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  assert.equal(invocations.length, 1);
  assert.match(invocations[0], /^cleanup /);
  assert.match(invocations[0], new RegExp(`--target ${escapeRegexLiteral(repoDir)}`));
  assert.match(invocations[0], /--base dev/);
  assert.match(invocations[0], /--include-pr-merged/);
  assert.match(invocations[0], /--keep-clean-worktrees/);

  result = runCmd('git', ['checkout', '-b', 'feature/post-merge-skip'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runCmd('bash', [postMergeAsset, '0'], repoDir, hookDispatchEnv);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  invocations = fs
    .readFileSync(markerPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  assert.equal(invocations.length, 1, 'post-merge should skip cleanup on non-base branch');
});


test('sync command rebases current agent branch onto latest origin/dev', () => {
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

  result = runCmd('git', ['checkout', '-b', 'agent/test-sync'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'agent.txt', 'agent change\n', 'agent change');

  result = runCmd('git', ['checkout', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'dev.txt', 'dev change\n', 'dev change');
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', 'agent/test-sync'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  const checkBefore = runNode(['sync', '--check', '--target', repoDir], repoDir);
  assert.equal(checkBefore.status, 1, checkBefore.stderr || checkBefore.stdout);
  assert.match(checkBefore.stdout, /Sync required: yes/);

  const syncResult = runNode(['sync', '--target', repoDir], repoDir);
  assert.equal(syncResult.status, 0, syncResult.stderr || syncResult.stdout);
  assert.match(syncResult.stdout, /Result: success/);

  const counts = aheadBehindCounts(repoDir, 'agent/test-sync', 'origin/dev');
  assert.equal(counts.behind, 0, 'agent branch should be fully synced with origin/dev');

  const checkAfter = runNode(['sync', '--check', '--target', repoDir, '--json'], repoDir);
  assert.equal(checkAfter.status, 0, checkAfter.stderr || checkAfter.stdout);
  const payload = JSON.parse(checkAfter.stdout);
  assert.equal(payload.behindBefore, 0);
});


test('pre-commit sync gate blocks agent commits when branch is too far behind base', () => {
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

  result = runCmd('git', ['checkout', '-b', 'agent/test-behind-gate'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'dev-gate-ahead.txt', 'dev ahead for gate\n', 'dev ahead for gate');
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', 'agent/test-behind-gate'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['config', 'multiagent.sync.requireBeforeCommit', 'true'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['config', 'multiagent.sync.maxBehindCommits', '0'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  fs.writeFileSync(path.join(repoDir, 'agent-blocked.txt'), 'blocked\n');
  result = runLockTool(['claim', '--branch', 'agent/test-behind-gate', 'agent-blocked.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', 'agent-blocked.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  const commitAttempt = runCmd('git', ['commit', '-m', 'should block due to behind gate'], repoDir);
  assert.equal(commitAttempt.status, 1, commitAttempt.stderr || commitAttempt.stdout);
  assert.match(commitAttempt.stderr, /agent-sync-guard/);
  assert.match(commitAttempt.stderr, /gx sync --base dev/);
});


test('pre-commit sync gate honors maxBehindCommits threshold', () => {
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

  result = runCmd('git', ['checkout', '-b', 'agent/test-behind-threshold'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  commitFile(repoDir, 'dev-threshold-ahead.txt', 'dev ahead threshold\n', 'dev ahead threshold');
  result = runCmd('git', ['push', 'origin', 'dev'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runCmd('git', ['checkout', 'agent/test-behind-threshold'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['config', 'multiagent.sync.requireBeforeCommit', 'true'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['config', 'multiagent.sync.maxBehindCommits', '2'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  fs.writeFileSync(path.join(repoDir, 'agent-allowed.txt'), 'allowed\n');
  result = runLockTool(['claim', '--branch', 'agent/test-behind-threshold', 'agent-allowed.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runCmd('git', ['add', 'agent-allowed.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  const commitAttempt = runCmd('git', ['commit', '-m', 'allowed by behind threshold'], repoDir);
  assert.equal(commitAttempt.status, 0, commitAttempt.stderr || commitAttempt.stdout);
});


test('OpenSpec plan workspace scaffold creates expected role/task structure', () => {
  const repoDir = initRepo();

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);

  const planSlug = 'plan-workspace-smoke';
  const scaffold = runPlanInit([planSlug], repoDir);
  assert.equal(scaffold.status, 0, scaffold.stderr || scaffold.stdout);

  const planDir = path.join(repoDir, 'openspec', 'plan', planSlug);
  const rootExpected = [
    'README.md',
    'summary.md',
    'checkpoints.md',
    'coordinator-prompt.md',
    'kickoff-prompts.md',
    'phases.md',
  ];
  for (const rel of rootExpected) {
    assert.equal(fs.existsSync(path.join(planDir, rel)), true, `${rel} missing`);
  }

  for (const role of ['planner', 'architect', 'critic', 'executor', 'writer', 'verifier']) {
    assert.equal(fs.existsSync(path.join(planDir, role, 'README.md')), true, `${role}/README.md missing`);
    assert.equal(fs.existsSync(path.join(planDir, role, '.openspec.yaml')), true, `${role}/.openspec.yaml missing`);
    assert.equal(fs.existsSync(path.join(planDir, role, 'prompt.md')), true, `${role}/prompt.md missing`);
    assert.equal(fs.existsSync(path.join(planDir, role, 'proposal.md')), true, `${role}/proposal.md missing`);
    assert.equal(fs.existsSync(path.join(planDir, role, 'tasks.md')), true, `${role}/tasks.md missing`);
    assert.equal(
      fs.existsSync(path.join(planDir, role, 'specs', role, 'spec.md')),
      true,
      `${role}/specs/${role}/spec.md missing`,
    );
  }
  assert.equal(fs.existsSync(path.join(planDir, 'planner', 'plan.md')), true, 'planner/plan.md missing');
  assert.equal(
    fs.existsSync(path.join(planDir, 'executor', 'checkpoints.md')),
    true,
    'executor/checkpoints.md missing',
  );

  const coordinatorPrompt = fs.readFileSync(path.join(planDir, 'coordinator-prompt.md'), 'utf8');
  assert.match(coordinatorPrompt, /Drive this plan from draft to execution-ready status/);
  assert.match(coordinatorPrompt, /kickoff-prompts\.md/);

  const executorPrompt = fs.readFileSync(path.join(planDir, 'executor', 'prompt.md'), 'utf8');
  assert.match(executorPrompt, /You are the `executor` role for OpenSpec plan `plan-workspace-smoke`/);
  assert.match(executorPrompt, /gx locks claim --branch <agent-branch> <file\.\.\.>/);
  assert.match(executorPrompt, /gx branch finish --branch <agent-branch> --base dev --via-pr --wait-for-merge --cleanup/);

  const phasesContent = fs.readFileSync(path.join(planDir, 'phases.md'), 'utf8');
  assert.match(phasesContent, /\[PH01\]/);
  assert.match(phasesContent, /session: codex/);

  const plannerTasks = fs.readFileSync(path.join(planDir, 'planner', 'tasks.md'), 'utf8');
  assert.match(plannerTasks, /# planner tasks/);
  assert.match(plannerTasks, /## 1\. Spec/);
  assert.match(plannerTasks, /## 2\. Tests/);
  assert.match(plannerTasks, /## 3\. Implementation/);
  assert.match(plannerTasks, /## 4\. Checkpoints/);
  assert.match(plannerTasks, /## 5\. Collaboration/);
  assert.match(plannerTasks, /## 6\. Cleanup/);
  assert.match(plannerTasks, /\[P1\] READY - Initial planning draft checkpoint/);
  assert.match(plannerTasks, /gx branch finish --branch <agent-branch> --base dev --via-pr --wait-for-merge --cleanup/);

  const plannerPlan = fs.readFileSync(path.join(planDir, 'planner', 'plan.md'), 'utf8');
  assert.match(plannerPlan, /This ExecPlan is a living document/);
  assert.match(plannerPlan, /## Idempotence and Recovery/);
});


test('OpenSpec change workspace scaffold creates proposal/tasks/spec defaults', () => {
  const repoDir = initRepo();

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);

  const changeSlug = 'change-workspace-smoke';
  const capabilitySlug = 'runtime-migration';
  const scaffold = runChangeInit([changeSlug, capabilitySlug], repoDir);
  assert.equal(scaffold.status, 0, scaffold.stderr || scaffold.stdout);

  const changeDir = path.join(repoDir, 'openspec', 'changes', changeSlug);
  assert.equal(fs.existsSync(path.join(changeDir, '.openspec.yaml')), true, '.openspec.yaml missing');
  assert.equal(fs.existsSync(path.join(changeDir, 'proposal.md')), true, 'proposal.md missing');
  assert.equal(fs.existsSync(path.join(changeDir, 'tasks.md')), true, 'tasks.md missing');
  assert.equal(fs.existsSync(path.join(changeDir, 'specs', capabilitySlug, 'spec.md')), true, 'spec.md missing');

  const tasksContent = fs.readFileSync(path.join(changeDir, 'tasks.md'), 'utf8');
  assert.match(tasksContent, /## Definition of Done/);
  assert.match(tasksContent, /append a `BLOCKED:` line under section 4/);
  assert.match(tasksContent, /## Handoff/);
  assert.match(tasksContent, /Handoff: change=`change-workspace-smoke`/);
  assert.match(tasksContent, /Copy prompt: Continue `change-workspace-smoke` on branch `agent\/<your-name>\/<branch-slug>`/);
  assert.match(tasksContent, /## 4\. Cleanup \(mandatory; run before claiming completion\)/);
  assert.match(tasksContent, /Run the cleanup pipeline:/);
  assert.match(tasksContent, /Record the PR URL and final merge state \(`MERGED`\)/);
  assert.match(tasksContent, /Confirm the sandbox worktree is gone/);
});


test('OpenSpec change workspace scaffold supports minimal T1 notes mode', () => {
  const repoDir = initRepo();

  const setupResult = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(setupResult.status, 0, setupResult.stderr || setupResult.stdout);
  let result = runCmd('git', ['config', 'multiagent.baseBranch', 'main'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const changeSlug = 'change-workspace-minimal';
  const capabilitySlug = 'runtime-migration';
  const agentBranch = 'agent/codex/minimal-change';
  const scaffold = runChangeInit([changeSlug, capabilitySlug, agentBranch], repoDir, {
    GUARDEX_OPENSPEC_MINIMAL: '1',
  });
  assert.equal(scaffold.status, 0, scaffold.stderr || scaffold.stdout);

  const changeDir = path.join(repoDir, 'openspec', 'changes', changeSlug);
  assert.equal(fs.existsSync(path.join(changeDir, '.openspec.yaml')), true, '.openspec.yaml missing');
  assert.equal(fs.existsSync(path.join(changeDir, 'notes.md')), true, 'notes.md missing');
  assert.equal(fs.existsSync(path.join(changeDir, 'proposal.md')), false, 'proposal.md should not exist in minimal mode');
  assert.equal(fs.existsSync(path.join(changeDir, 'tasks.md')), false, 'tasks.md should not exist in minimal mode');

  const notesContent = fs.readFileSync(path.join(changeDir, 'notes.md'), 'utf8');
  assert.match(notesContent, /minimal \/ T1/);
  assert.match(notesContent, new RegExp(agentBranch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(notesContent, /Commit message is the spec of record/);
  assert.match(notesContent, /## Handoff/);
  assert.match(notesContent, /Handoff: change=`change-workspace-minimal`/);
  assert.match(notesContent, /Copy prompt: Continue `change-workspace-minimal` on branch `agent\/codex\/minimal-change`/);
  assert.match(notesContent, /--base main --via-pr --wait-for-merge --cleanup/);
  assert.match(notesContent, /Record PR URL \+ `MERGED` state/);
});


test('validate blocks unapproved deletions until allow-delete is set', () => {
  const repoDir = initRepo();

  let result = runNode(['setup', '--target', repoDir], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const featureFile = path.join(repoDir, 'src', 'logic.txt');
  fs.mkdirSync(path.dirname(featureFile), { recursive: true });
  fs.writeFileSync(featureFile, 'hello\n');

  result = runCmd('git', ['add', '.'], repoDir);
  assert.equal(result.status, 0, result.stderr);
  result = runCmd('git', ['commit', '-m', 'seed'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runLockTool(['claim', '--branch', 'agent/test', 'src/logic.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  fs.unlinkSync(featureFile);
  result = runCmd('git', ['add', '-A'], repoDir);
  assert.equal(result.status, 0, result.stderr);

  result = runLockTool(['validate', '--branch', 'agent/test', '--staged'], repoDir);
  assert.equal(result.status, 1, 'deletion should be blocked without allow-delete');
  assert.match(result.stderr, /Delete not approved/);

  result = runLockTool(['allow-delete', '--branch', 'agent/test', 'src/logic.txt'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runLockTool(['validate', '--branch', 'agent/test', '--staged'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

});
