// Claude Stop hook coverage. The hook must delegate completed agent worktrees
// to `gx branch finish --via-pr --wait-for-merge --cleanup` without firing on
// recursive Stop-hook invocations or clean-only dirty lanes.

const {
  test,
  assert,
  fs,
  os,
  path,
  cp,
  initRepo,
  seedCommit,
  runHumanCmd,
  createFakeBin,
  defineSpawnSuite,
  stripAgentSessionEnv
} = require('./helpers/install-test-helpers');

const HOOK = path.resolve(__dirname, '..', 'scripts', 'agent-claude-stop-finish.sh');

function makeLane(repoDir, branch, { commitAhead = false, dirty = false } = {}) {
  const wt = path.join(repoDir, '.omc', 'agent-worktrees', branch.replace(/\//g, '__'));
  const add = runHumanCmd('git', ['worktree', 'add', '-b', branch, wt, 'main'], repoDir);
  assert.equal(add.status, 0, add.stderr || add.stdout);
  const configBase = runHumanCmd(
    'git',
    ['config', `branch.${branch}.guardexBase`, 'main'],
    repoDir
  );
  assert.equal(configBase.status, 0, configBase.stderr || configBase.stdout);
  if (commitAhead) {
    fs.writeFileSync(path.join(wt, 'work.txt'), 'change\n');
    assert.equal(runHumanCmd('git', ['add', '-A'], wt).status, 0);
    assert.equal(runHumanCmd('git', ['commit', '-m', 'lane work'], wt).status, 0);
  }
  if (dirty) {
    fs.writeFileSync(path.join(wt, 'dirty.txt'), 'uncommitted\n');
  }
  return wt;
}

function fakeGx(marker) {
  return createFakeBin('gx', `printf '%s\\n' "$@" > "${marker}"`);
}

function invokeHook(worktree, extraEnv = {}, payload = {}) {
  return cp.spawnSync('bash', [HOOK], {
    cwd: worktree,
    input: JSON.stringify({
      hook_event_name: 'Stop',
      cwd: worktree,
      session_id: 'test-claude-stop-finish',
      ...payload
    }),
    encoding: 'utf8',
    env: { ...stripAgentSessionEnv(process.env), GUARDEX_CLAUDE_STOP_FINISH: 'commit', ...extraEnv }
  });
}

function startSession(options) {
  const repoDir = initRepo({ branch: 'main' });
  seedCommit(repoDir);
  const wt = makeLane(repoDir, 'agent/test/session', options);
  const marker = path.join(repoDir, 'finish-called');
  const env = { PATH: `${fakeGx(marker).fakeBin}:${process.env.PATH}` };
  const start = invokeHook(wt, env, { hook_event_name: 'SessionStart' });
  assert.equal(start.status, 0, start.stderr || start.stdout);
  assert.equal(fs.existsSync(marker), false);
  return { repoDir, wt, env, marker };
}

defineSpawnSuite('agent-claude-stop-finish', () => {
  test('SessionStart records a private baseline in the common git directory', () => {
    const { repoDir, wt } = startSession({ commitAhead: true });
    const dir = path.join(repoDir, '.git', 'guardex-stop-finish');
    const files = fs.readdirSync(dir);
    assert.equal(files.length, 1);
    const file = path.join(dir, files[0]);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const baseline = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(baseline.head, runHumanCmd('git', ['rev-parse', 'HEAD'], wt).stdout.trim());
    assert.match(baseline.dirty, /^[a-f0-9]{64}$/);
  });

  test('a read-only session leaves existing commits and dirty work alone', () => {
    const { wt, env, marker } = startSession({ commitAhead: true, dirty: true });
    fs.mkdirSync(path.join(wt, '.omx/state'), { recursive: true });
    fs.writeFileSync(path.join(wt, '.omx/state/agent-file-locks.json'), '{}');
    const stop = invokeHook(wt, env);
    assert.equal(stop.status, 0, stop.stderr);
    assert.equal(fs.existsSync(marker), false);
    assert.match(stop.stderr, /this session made no changes/);
  });

  test('a different session has no baseline for the same lane', () => {
    const { wt, env, marker } = startSession({ commitAhead: true });
    const stop = invokeHook(wt, env, { session_id: 'another-session' });
    assert.equal(stop.status, 0, stop.stderr);
    assert.match(fs.readFileSync(marker, 'utf8'), /--gate-review/);
  });

  test('a commit after SessionStart triggers finish', () => {
    const { wt, env, marker } = startSession();
    fs.writeFileSync(path.join(wt, 'work.txt'), 'new work\n');
    seedCommit(wt);
    const stop = invokeHook(wt, env);
    assert.equal(stop.status, 0, stop.stderr);
    assert.match(fs.readFileSync(marker, 'utf8'), /--gate-review/);
  });

  test('a resumed or compacted session keeps its first baseline', () => {
    const { wt, env, marker } = startSession();
    fs.writeFileSync(path.join(wt, 'work.txt'), 'new work\n');
    seedCommit(wt);
    const again = invokeHook(wt, env, { hook_event_name: 'SessionStart' });
    assert.equal(again.status, 0, again.stderr);
    const stop = invokeHook(wt, env);
    assert.equal(stop.status, 0, stop.stderr);
    assert.match(fs.readFileSync(marker, 'utf8'), /--gate-review/);
  });

  test('a change to the dirty paths triggers finish even when the count stays the same', () => {
    const { wt, env, marker } = startSession({ dirty: true });
    fs.renameSync(path.join(wt, 'dirty.txt'), path.join(wt, 'other.txt'));
    const stop = invokeHook(wt, env);
    assert.equal(stop.status, 0, stop.stderr);
    assert.match(fs.readFileSync(marker, 'utf8'), /--gate-review/);
  });

  test('a baseline from a different worktree does not suppress finish', () => {
    const { repoDir, env, marker } = startSession({ dirty: true });
    const other = makeLane(repoDir, 'agent/test/other', { dirty: true });
    const stop = invokeHook(other, env);
    assert.equal(stop.status, 0, stop.stderr);
    assert.match(fs.readFileSync(marker, 'utf8'), /--gate-review/);
  });

  test('delegates a committed agent lane to gx branch finish without a baseline', () => {
    const repoDir = initRepo({ branch: 'main' });
    seedCommit(repoDir);
    const wt = makeLane(repoDir, 'agent/test/done', { commitAhead: true });
    const marker = path.join(os.tmpdir(), `gx-stop-finish-${process.pid}-${Date.now()}`);
    const fake = fakeGx(marker);

    const res = invokeHook(wt, { PATH: `${fake.fakeBin}:${process.env.PATH}` });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stderr, /agent\/test\/done: handing off to gx branch finish/);
    assert.deepEqual(fs.readFileSync(marker, 'utf8').trim().split('\n'), [
      'branch',
      'finish',
      '--branch',
      'agent/test/done',
      '--base',
      'main',
      '--via-pr',
      // The hook runs unattended, so it must hand off a GATED finish. Without
      // this flag the merge lands with nothing having reviewed it — four
      // seconds after the PR left draft, on a repo with no required checks
      // (opencue/gitguardex #700).
      '--gate-review',
      '--wait-for-merge',
      '--cleanup'
    ]);
  });

  test('clean-only mode does not auto-commit dirty worktrees', () => {
    const repoDir = initRepo({ branch: 'main' });
    seedCommit(repoDir);
    const wt = makeLane(repoDir, 'agent/test/dirty', { dirty: true });
    const marker = path.join(os.tmpdir(), `gx-stop-clean-${process.pid}-${Date.now()}`);
    const fake = fakeGx(marker);

    const res = invokeHook(wt, {
      PATH: `${fake.fakeBin}:${process.env.PATH}`,
      GUARDEX_CLAUDE_STOP_FINISH: 'clean'
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stderr, /clean-only mode left the sandbox open/);
    assert.equal(fs.existsSync(marker), false, 'gx must not run for dirty clean-only lanes');
  });

  test('recursive Stop hook invocations are ignored', () => {
    const repoDir = initRepo({ branch: 'main' });
    seedCommit(repoDir);
    const wt = makeLane(repoDir, 'agent/test/recursive', { commitAhead: true });
    const marker = path.join(os.tmpdir(), `gx-stop-recursive-${process.pid}-${Date.now()}`);
    const fake = fakeGx(marker);

    const res = invokeHook(
      wt,
      { PATH: `${fake.fakeBin}:${process.env.PATH}` },
      { stop_hook_active: true }
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(fs.existsSync(marker), false, 'gx must not run while Stop hook is already active');
  });
});
