// Agent-identity scoping for `gx locks` — lets two agents sharing ONE worktree
// (hence one branch) hold distinct file claims against each other. Without an
// agent identity the lock owner is the branch alone, so same-branch agents see
// no conflict and silently overwrite. `--agent` / GUARDEX_AGENT_ID add that
// missing dimension. Opt-in: with no identity anywhere, behavior is unchanged.

const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const {
  test,
  assert,
  fs,
  path,
  cp,
  cliPath,
  runLockTool,
  runNodeWithEnv,
  initRepo,
  seedCommit,
  runHumanCmd,
  defineSpawnSuite
} = require('./helpers/install-test-helpers');

const LOCK_PY = path.resolve(
  __dirname,
  '../package/gitguardex/templates/scripts/agent-file-locks.py'
);

function writeFile(repoDir, rel, content = 'x\n') {
  const abs = path.join(repoDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return rel;
}

function makeRepo() {
  const repoDir = initRepo();
  seedCommit(repoDir);
  return repoDir;
}

function fireSessionHook(cwd, client, event, env = {}, { throughCli = false } = {}) {
  // Only policy checks use the launcher, which may detach its worker.
  const [runner, ...prefix] = throughCli ? [process.execPath, cliPath, 'locks'] : ['python3', LOCK_PY];
  const result = cp.spawnSync(runner, [...prefix, 'session-end', client], {
    cwd,
    env: { ...process.env, GUARDEX_ON: '1', GUARDEX_SHARED_STATE: '', ...env },
    encoding: 'utf8',
    input: JSON.stringify({ cwd, ...event }),
    timeout: 30_000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stderr;
}

defineSpawnSuite('agent-file-locks agent identity', () => {
  for (const [client, idEnv] of [
    ['codex', 'CODEX_THREAD_ID'],
    ['claude', 'CLAUDE_CODE_SESSION_ID']
  ]) {
    test(`${client} session close releases only its clean, unshared local claims`, () => {
      const repoDir = initRepo({ branch: 'agent/team/shared' });
      const branch = 'agent/team/shared';
      const clean = [
        'clean.txt',
        'dirty.txt',
        'staged.txt',
        'shared.txt',
        'live.txt',
        'legacy.txt',
        'hidden.txt'
      ];
      for (const file of clean) writeFile(repoDir, file);
      seedCommit(repoDir);
      const claim = (id, ...files) => {
        const result = runLockTool(['claim', '--branch', branch, ...files], repoDir, {
          CODEX_THREAD_ID: '',
          CLAUDE_CODE_SESSION_ID: '',
          [idEnv]: id
        });
        assert.equal(result.status, 0, result.stderr);
      };
      claim(
        'closing',
        'clean.txt',
        'dirty.txt',
        'staged.txt',
        'shared.txt',
        'untracked.txt',
        'hidden.txt'
      );
      claim('live', 'live.txt', 'shared.txt');
      claim('closing', 'shared.txt'); // ambiguity must survive another refresh
      claim('', 'legacy.txt');
      claim('closing', 'legacy.txt'); // do not adopt an unattributed lock
      writeFile(repoDir, 'dirty.txt', 'unstaged\n');
      writeFile(repoDir, 'staged.txt', 'staged\n');
      writeFile(repoDir, 'untracked.txt');
      assert.equal(runHumanCmd('git', ['add', 'staged.txt'], repoDir).status, 0);
      assert.equal(
        runHumanCmd('git', ['update-index', '--assume-unchanged', 'hidden.txt'], repoDir).status,
        0
      );
      writeFile(repoDir, 'hidden.txt', 'hidden edit\n');

      const lockFile = path.join(repoDir, '.omx/state/agent-file-locks.json');
      const locks = () => fs.readFileSync(lockFile, 'utf8');
      const event = (name, reason = client === 'codex' ? 'other' : 'prompt_input_exit') => ({
        hook_event_name: name,
        session_id: ' closing ',
        reason
      });
      const end = event('SessionEnd');
      const before = locks();
      for (const env of [{ GUARDEX_ON: '0' }, { GUARDEX_SHARED_STATE: 'git' }]) {
        fireSessionHook(repoDir, client, end, env, { throughCli: true });
        assert.equal(fs.existsSync(path.join(repoDir, '.git/guardex-session-end.log')), false);
      }
      fireSessionHook(repoDir, client, event('Stop'));
      fireSessionHook(repoDir, client, event('SessionEnd', 'resume'));
      assert.equal(locks(), before);
      fireSessionHook(repoDir, client, end);
      const after = locks();
      assert.deepEqual(listedLocks(repoDir), [
        'dirty.txt',
        'hidden.txt',
        'legacy.txt',
        'live.txt',
        'shared.txt',
        'staged.txt',
        'untracked.txt'
      ]);
      fireSessionHook(repoDir, client, end);
      assert.equal(locks(), after);
    });
  }

  test('a different agent on the SAME branch cannot claim a held file', () => {
    const repoDir = makeRepo();
    writeFile(repoDir, 'fileA.txt');
    const branch = 'agent/team/shared';

    const first = runLockTool(
      ['claim', '--branch', branch, '--agent', 'alice', 'fileA.txt'],
      repoDir
    );
    assert.equal(first.status, 0, first.stderr || first.stdout);

    const second = runLockTool(
      ['claim', '--branch', branch, '--agent', 'bob', 'fileA.txt'],
      repoDir
    );
    assert.equal(
      second.status,
      1,
      `expected same-branch foreign-agent claim to be rejected, got ${second.status}: ${second.stdout}${second.stderr}`
    );
    assert.match(second.stderr, /alice/, 'conflict message should name the current owner');
  });

  test('same agent re-claiming on the same branch is idempotent', () => {
    const repoDir = makeRepo();
    writeFile(repoDir, 'fileA.txt');
    const branch = 'agent/team/shared';

    assert.equal(
      runLockTool(['claim', '--branch', branch, '--agent', 'alice', 'fileA.txt'], repoDir).status,
      0
    );
    const again = runLockTool(
      ['claim', '--branch', branch, '--agent', 'alice', 'fileA.txt'],
      repoDir
    );
    assert.equal(again.status, 0, again.stderr || again.stdout);
  });

  test('GUARDEX_AGENT_ID env supplies the agent identity when --agent is omitted', () => {
    const repoDir = makeRepo();
    writeFile(repoDir, 'fileA.txt');
    const branch = 'agent/team/shared';

    const first = runNodeWithEnv(['locks', 'claim', '--branch', branch, 'fileA.txt'], repoDir, {
      GUARDEX_AGENT_ID: 'alice'
    });
    assert.equal(first.status, 0, first.stderr || first.stdout);

    const second = runNodeWithEnv(['locks', 'claim', '--branch', branch, 'fileA.txt'], repoDir, {
      GUARDEX_AGENT_ID: 'bob'
    });
    assert.equal(
      second.status,
      1,
      `expected env-identity conflict, got ${second.status}: ${second.stderr}`
    );
  });

  test('backward compatible: with no agent identity, branch-only semantics hold', () => {
    const repoDir = makeRepo();
    writeFile(repoDir, 'fileA.txt');

    // Two anonymous claims on the same branch stay idempotent (today's behavior).
    assert.equal(runLockTool(['claim', '--branch', 'agent/foo/x', 'fileA.txt'], repoDir).status, 0);
    assert.equal(runLockTool(['claim', '--branch', 'agent/foo/x', 'fileA.txt'], repoDir).status, 0);

    // A different branch still conflicts (today's behavior, unchanged).
    const other = runLockTool(['claim', '--branch', 'agent/bar/y', 'fileA.txt'], repoDir);
    assert.equal(other.status, 1, `expected branch conflict, got ${other.status}: ${other.stderr}`);
  });

  test('validate blocks a commit when a different agent owns a staged file', () => {
    const repoDir = makeRepo();
    writeFile(repoDir, 'fileA.txt');
    const branch = 'agent/team/shared';

    assert.equal(
      runLockTool(['claim', '--branch', branch, '--agent', 'alice', 'fileA.txt'], repoDir).status,
      0
    );
    assert.equal(runHumanCmd('git', ['add', 'fileA.txt'], repoDir).status, 0);

    const foreign = runLockTool(
      ['validate', '--branch', branch, '--agent', 'bob', '--staged'],
      repoDir
    );
    assert.equal(
      foreign.status,
      1,
      `expected foreign-agent validate to block, got ${foreign.status}: ${foreign.stderr}`
    );

    const owner = runLockTool(
      ['validate', '--branch', branch, '--agent', 'alice', '--staged'],
      repoDir
    );
    assert.equal(owner.status, 0, owner.stderr || owner.stdout);
  });
});

defineSpawnSuite('agent-file-locks migration path', () => {
  test('a named agent can adopt a pre-existing anonymous lock on its own branch', () => {
    const repoDir = makeRepo();
    writeFile(repoDir, 'fileA.txt');
    const branch = 'agent/team/shared';

    // Pre-feature anonymous claim (no agent id).
    assert.equal(runLockTool(['claim', '--branch', branch, 'fileA.txt'], repoDir).status, 0);

    // An agent id is now in play (fleet rollout). The owner must be able to
    // re-claim and commit its own file, not get locked out.
    const adopt = runLockTool(
      ['claim', '--branch', branch, '--agent', 'alice', 'fileA.txt'],
      repoDir
    );
    assert.equal(adopt.status, 0, `named agent must adopt anonymous lock: ${adopt.stderr}`);

    assert.equal(runHumanCmd('git', ['add', 'fileA.txt'], repoDir).status, 0);
    const val = runLockTool(
      ['validate', '--branch', branch, '--agent', 'alice', '--staged'],
      repoDir
    );
    assert.equal(val.status, 0, `owner must commit after adopting: ${val.stderr}`);

    // After adoption a DIFFERENT named agent is still excluded.
    const bob = runLockTool(['claim', '--branch', branch, '--agent', 'bob', 'fileA.txt'], repoDir);
    assert.equal(
      bob.status,
      1,
      `different agent still blocked after adoption: ${bob.stdout}${bob.stderr}`
    );
  });
});

defineSpawnSuite('agent-file-locks adaptive direct coordination', () => {
  test('a live adaptive primary-checkout lease blocks isolated claims', () => {
    const repoDir = makeRepo();
    writeFile(repoDir, 'fileA.txt');
    const stateDir = path.join(repoDir, '.git', 'gitguardex');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'adaptive-direct-session.json'),
      `${JSON.stringify({ session_id: 'direct-owner', last_seen_epoch: Date.now() / 1000 })}\n`
    );

    const blocked = runLockTool(
      ['claim', '--branch', 'agent/other/lane', '--agent', 'isolated-owner', 'fileA.txt'],
      repoDir
    );
    assert.equal(blocked.status, 1, blocked.stderr || blocked.stdout);
    assert.match(blocked.stderr, /adaptive direct work owns the primary checkout as direct-owner/);

    const spoofedOwner = runLockTool(
      ['claim', '--branch', 'main', '--agent', 'direct-owner', 'fileA.txt'],
      repoDir
    );
    assert.equal(spoofedOwner.status, 1, spoofedOwner.stderr || spoofedOwner.stdout);

    const owner = runNodeWithEnv(
      ['locks', 'claim', '--branch', 'main', '--agent', 'direct-owner', 'fileA.txt'],
      repoDir,
      { CODEX_THREAD_ID: 'direct-owner' }
    );
    assert.equal(owner.status, 0, owner.stderr || owner.stdout);
  });
});

// Drive the python tool directly with an explicit cwd so a LINKED worktree
// resolves to itself (git rev-parse --show-toplevel), exercising the real
// cross-worktree path rather than whatever the CLI collapses cwd to.
function locksAt(cwd, args, env = {}, timeout) {
  return cp.spawnSync('python3', [LOCK_PY, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, CODEX_THREAD_ID: '', CLAUDE_CODE_SESSION_ID: '', ...env },
    timeout
  });
}

function listedLocks(cwd, ...args) {
  const result = locksAt(cwd, ['status', ...args], { GUARDEX_AGENT_ID: '' }, 15_000);
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  return result.stdout
    .split('\n')
    .filter((line) => line.startsWith('  - '))
    .map((line) => line.slice(4).split(' | ')[0]);
}

defineSpawnSuite('agent-file-locks cross-worktree (G2)', () => {
  test('session end processes clean claims despite an unreadable sibling registry', () => {
    const branch = 'agent/a';
    const repo = initRepo({ branch });
    const file = writeFile(repo, 'clean.txt');
    seedCommit(repo);
    const sibling = path.join(repo, 'sibling');
    assert.equal(runHumanCmd('git', ['worktree', 'add', '-b', 'agent/b', sibling], repo).status, 0);
    assert.equal(
      locksAt(repo, ['claim', '--branch', branch, file], {
        CODEX_THREAD_ID: 'closing',
        CLAUDE_CODE_SESSION_ID: ''
      }).status,
      0
    );
    const registry = '.omx/state/agent-file-locks.json';
    writeFile(sibling, registry, '{');

    fireSessionHook(repo, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });

    const claim = JSON.parse(fs.readFileSync(path.join(repo, registry), 'utf8')).locks[file];
    assert.equal(claim.session_release.branch, `refs/heads/${branch}`);
    assert.equal(fs.readFileSync(path.join(sibling, registry), 'utf8'), '{');
  });

  test('status keeps a clean claim visible with a separate primary Git directory', () => {
    const branch = 'agent/a';
    const repo = initRepo({ branch });
    const file = 'planned.txt';
    const gitDir = path.join(path.dirname(repo), 'separate-git');
    const init = runHumanCmd('git', ['init', '--separate-git-dir', gitDir], repo);
    assert.equal(init.status, 0, init.stderr);
    const claim = locksAt(repo, ['claim', '--branch', branch, '--agent', 'original', file], {
      CODEX_THREAD_ID: 'closing',
      CLAUDE_CODE_SESSION_ID: ''
    });
    assert.equal(claim.status, 0, claim.stderr);
    const closed = cp.spawnSync('python3', [LOCK_PY, 'session-end', 'codex'], {
      cwd: repo,
      encoding: 'utf8',
      input: JSON.stringify({
        hook_event_name: 'SessionEnd',
        session_id: 'closing',
        reason: 'other'
      })
    });
    assert.equal(closed.status, 0, closed.stderr);
    const competing = locksAt(repo, ['claim', '--branch', branch, '--agent', 'competitor', file], {
      CODEX_THREAD_ID: 'new-session',
      CLAUDE_CODE_SESSION_ID: ''
    });
    assert.equal(competing.status, 2, competing.stderr);
    const refreshed = locksAt(repo, ['claim', '--branch', branch, '--agent', 'original', file], {
      CODEX_THREAD_ID: 'new-session',
      CLAUDE_CODE_SESSION_ID: ''
    });
    assert.equal(refreshed.status, 0, refreshed.stderr);
    assert.deepEqual(listedLocks(repo), [file]);
  });

  test('session end releases a file claimed before the first commit', () => {
    const branch = 'agent/a';
    const repo = initRepo({ branch });
    const file = 'new.txt';
    const claim = locksAt(repo, ['claim', '--branch', branch, file], {
      CODEX_THREAD_ID: 'closing',
      CLAUDE_CODE_SESSION_ID: ''
    });
    assert.equal(claim.status, 0, claim.stderr);
    writeFile(repo, file);
    seedCommit(repo);
    fireSessionHook(repo, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });
    assert.deepEqual(listedLocks(repo), []);
  });

  test('session end releases an absent planned file on an unborn branch', () => {
    const repo = initRepo({ branch: 'agent/a' });
    const owner = { CODEX_THREAD_ID: 'closing', CLAUDE_CODE_SESSION_ID: '' };
    const claim = locksAt(
      repo,
      ['claim', '--branch', 'agent/a', 'planned.txt', 'staged.txt'],
      owner
    );
    assert.equal(claim.status, 0, claim.stderr);
    writeFile(repo, 'staged.txt');
    assert.equal(runHumanCmd('git', ['add', 'staged.txt'], repo).status, 0);
    fireSessionHook(repo, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });
    const acquired = locksAt(repo, ['claim', '--branch', 'agent/b', 'planned.txt']);
    assert.equal(acquired.status, 0, acquired.stderr);
    assert.deepEqual(listedLocks(repo, '--branch', 'agent/a'), ['staged.txt']);
  });

  test('a second session with the same owner can reclaim and release a clean file', () => {
    const repo = initRepo({ branch: 'agent/a' });
    const file = writeFile(repo, 'clean.txt');
    seedCommit(repo);
    for (const session of ['first', 'second']) {
      const claim = locksAt(repo, ['claim', '--branch', 'agent/a', '--agent', 'alice', file], {
        CODEX_THREAD_ID: session,
        CLAUDE_CODE_SESSION_ID: ''
      });
      assert.equal(claim.status, 0, claim.stderr);
      assert.deepEqual(listedLocks(repo), [file]);
      fireSessionHook(repo, 'codex', {
        hook_event_name: 'SessionEnd',
        session_id: session,
        reason: 'other'
      });
      assert.deepEqual(listedLocks(repo), []);
    }
  });

  test('session end keeps a same-size edit hidden by cached Git stat data', () => {
    const branch = 'agent/a';
    const repo = initRepo({ branch });
    const changed = writeFile(repo, 'changed.txt', 'old\n');
    const clean = writeFile(repo, 'clean.txt');
    const abs = path.join(repo, changed);
    const mtime = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(abs, mtime, mtime);
    seedCommit(repo);
    assert.equal(runHumanCmd('git', ['config', 'core.trustctime', 'false'], repo).status, 0);
    const claim = locksAt(repo, ['claim', '--branch', branch, changed, clean], {
      CODEX_THREAD_ID: 'closing',
      CLAUDE_CODE_SESSION_ID: ''
    });
    assert.equal(claim.status, 0, claim.stderr);
    writeFile(repo, changed, 'new\n');
    fs.utimesSync(abs, mtime, mtime);
    const status = runHumanCmd('git', ['status', '--porcelain', '--', changed], repo);
    assert.equal(status.status, 0, status.stderr);
    assert.equal(status.stdout, '', 'the regular index must hide the same-size edit');

    fireSessionHook(repo, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });

    assert.deepEqual(listedLocks(repo), [changed]);
  });

  test('session end keeps an edited path hidden by core.ignoreStat', () => {
    const branch = 'agent/a';
    const repo = initRepo({ branch });
    const changed = writeFile(repo, 'changed.txt', 'old\n');
    seedCommit(repo);
    assert.equal(runHumanCmd('git', ['config', 'core.ignoreStat', 'true'], repo).status, 0);
    assert.equal(
      runHumanCmd('git', ['update-index', '--assume-unchanged', changed], repo).status,
      0
    );
    const claim = locksAt(repo, ['claim', '--branch', branch, changed], {
      CODEX_THREAD_ID: 'closing',
      CLAUDE_CODE_SESSION_ID: ''
    });
    assert.equal(claim.status, 0, claim.stderr);
    writeFile(repo, changed, 'new\n');
    const status = runHumanCmd('git', ['status', '--porcelain', '--', changed], repo);
    assert.equal(status.status, 0, status.stderr);
    assert.equal(status.stdout, '');
    fireSessionHook(repo, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });
    assert.deepEqual(listedLocks(repo), [changed]);
  });

  test('session end keeps a submodule claim even when clean or removed', () => {
    const sub = makeRepo();
    const branch = 'agent/a';
    const repo = initRepo({ branch });
    const clean = writeFile(repo, 'clean.txt');
    seedCommit(repo);
    const added = runHumanCmd(
      'git',
      ['-c', 'protocol.file.allow=always', 'submodule', 'add', sub, 'sub'],
      repo
    );
    assert.equal(added.status, 0, added.stderr);
    const committed = runHumanCmd('git', ['commit', '-m', 'add submodule'], repo);
    assert.equal(committed.status, 0, committed.stderr);
    const claim = locksAt(repo, ['claim', '--branch', branch, clean, 'sub'], {
      CODEX_THREAD_ID: 'closing',
      CLAUDE_CODE_SESSION_ID: ''
    });
    assert.equal(claim.status, 0, claim.stderr);

    fireSessionHook(repo, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });

    assert.deepEqual(listedLocks(repo), ['sub']);

    const removed = runHumanCmd('git', ['rm', 'sub'], repo);
    assert.equal(removed.status, 0, removed.stderr);
    const removalCommit = runHumanCmd('git', ['commit', '-m', 'remove submodule'], repo);
    assert.equal(removalCommit.status, 0, removalCommit.stderr);
    assert.equal(fs.existsSync(path.join(repo, 'sub')), false);

    fireSessionHook(repo, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });
    assert.deepEqual(listedLocks(repo), ['sub']);
  });

  test('session end keeps a directory and submodule claimed after their deletions were staged', () => {
    const sub = makeRepo();
    const branch = 'agent/a';
    const repo = initRepo({ branch });
    const clean = writeFile(repo, 'clean.txt');
    writeFile(repo, 'dir/tracked.txt');
    seedCommit(repo);
    assert.equal(
      runHumanCmd('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', sub, 'sub'], repo)
        .status,
      0
    );
    assert.equal(runHumanCmd('git', ['commit', '-m', 'add submodule'], repo).status, 0);
    assert.equal(runHumanCmd('git', ['rm', '-r', 'dir', 'sub'], repo).status, 0);
    const claim = locksAt(repo, ['claim', '--branch', branch, clean, 'dir', 'sub'], {
      CODEX_THREAD_ID: 'closing',
      CLAUDE_CODE_SESSION_ID: ''
    });
    assert.equal(claim.status, 0, claim.stderr);
    assert.equal(
      runHumanCmd('git', ['commit', '-m', 'remove directory and submodule'], repo).status,
      0
    );

    fireSessionHook(repo, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });

    assert.deepEqual(listedLocks(repo), ['dir', 'sub']);
  });

  test('session end keeps claims on edited and deleted files inside a submodule', () => {
    const sub = initRepo();
    writeFile(sub, 'tracked.txt');
    writeFile(sub, 'deleted.txt');
    seedCommit(sub);
    const branch = 'agent/a';
    const repo = initRepo({ branch });
    const clean = writeFile(repo, 'clean.txt');
    const nested = 'sub/tracked.txt';
    const deleted = 'sub/deleted.txt';
    seedCommit(repo);
    const added = runHumanCmd(
      'git',
      ['-c', 'protocol.file.allow=always', 'submodule', 'add', sub, 'sub'],
      repo
    );
    assert.equal(added.status, 0, added.stderr);
    const committed = runHumanCmd('git', ['commit', '-m', 'add submodule'], repo);
    assert.equal(committed.status, 0, committed.stderr);
    const claim = locksAt(repo, ['claim', '--branch', branch, clean, nested, deleted], {
      CODEX_THREAD_ID: 'closing',
      CLAUDE_CODE_SESSION_ID: ''
    });
    assert.equal(claim.status, 0, claim.stderr);
    writeFile(repo, nested, 'edited in submodule\n');
    fs.unlinkSync(path.join(repo, deleted));

    fireSessionHook(repo, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });

    assert.deepEqual(listedLocks(repo), [deleted, nested]);
  });

  test('session end releases a sparse-excluded claim and keeps an edited included claim', () => {
    const branch = 'agent/a';
    const repo = initRepo({ branch });
    const excluded = writeFile(
      repo,
      process.platform === 'win32' ? 'excluded/file.txt' : 'excluded/file\rname.txt'
    );
    const included = writeFile(repo, 'included/file.txt');
    seedCommit(repo);
    const claim = locksAt(repo, ['claim', '--branch', branch, excluded, included], {
      CODEX_THREAD_ID: 'closing',
      CLAUDE_CODE_SESSION_ID: ''
    });
    assert.equal(claim.status, 0, claim.stderr);
    const sparse = runHumanCmd('git', ['sparse-checkout', 'set', '--cone', 'included'], repo);
    assert.equal(sparse.status, 0, sparse.stderr);
    assert.equal(fs.existsSync(path.join(repo, excluded)), false);
    assert.equal(fs.existsSync(path.join(repo, included)), true);
    writeFile(repo, included, 'edited in sparse checkout\n');

    fireSessionHook(repo, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });

    assert.deepEqual(listedLocks(repo), [included]);

    // Leave the index and file untouched.
    const rules = runHumanCmd('git', ['rev-parse', '--git-path', 'info/sparse-checkout'], repo);
    assert.equal(rules.status, 0, rules.stderr);
    fs.appendFileSync(path.resolve(repo, rules.stdout.trim()), '/excluded/\n');
    assert.equal(fs.existsSync(path.join(repo, excluded)), false);
    assert.equal(locksAt(repo, ['claim', '--branch', 'agent/b', excluded]).status, 1);
    assert.deepEqual(listedLocks(repo), [excluded, included]);
  });

  test(
    'session end keeps a planned claim that becomes a FIFO',
    { skip: process.platform === 'win32' },
    () => {
      const branch = 'agent/a';
      const repo = initRepo({ branch });
      const clean = writeFile(repo, 'clean.txt');
      seedCommit(repo);
      const claim = locksAt(repo, ['claim', '--branch', branch, clean, 'pipe'], {
        CODEX_THREAD_ID: 'closing',
        CLAUDE_CODE_SESSION_ID: ''
      });
      assert.equal(claim.status, 0, claim.stderr);
      cp.execFileSync('mkfifo', [path.join(repo, 'pipe')]);

      fireSessionHook(repo, 'codex', {
        hook_event_name: 'SessionEnd',
        session_id: 'closing',
        reason: 'other'
      });

      assert.deepEqual(listedLocks(repo), ['pipe']);
    }
  );

  test('session end ignores Git overrides and keeps claims in a corrupt worktree', () => {
    const repo = initRepo({ branch: 'agent/a' });
    const linked = path.join(repo, 'next-worktree');
    for (const file of ['corrupt.txt', 'clean.txt', 'dirty.txt']) writeFile(repo, file);
    seedCommit(repo);
    const added = runHumanCmd('git', ['worktree', 'add', '-q', '-b', 'agent/b', linked], repo);
    assert.equal(added.status, 0, added.stderr);
    const identity = { CODEX_THREAD_ID: 'closing', CLAUDE_CODE_SESSION_ID: '' };
    const mainClaim = locksAt(repo, ['claim', '--branch', 'agent/a', 'corrupt.txt'], identity);
    assert.equal(mainClaim.status, 0, mainClaim.stderr);
    const linkedClaim = locksAt(
      linked,
      ['claim', '--branch', 'agent/b', 'clean.txt', 'dirty.txt'],
      identity
    );
    assert.equal(linkedClaim.status, 0, linkedClaim.stderr);
    writeFile(linked, 'dirty.txt', 'linked edit\n');
    const alternateIndex = path.join(repo, '.git', 'alternate-index');
    fs.copyFileSync(path.join(repo, '.git', 'index'), alternateIndex);
    fs.writeFileSync(path.join(repo, '.git', 'index'), 'broken index');

    const cleanupStderr = fireSessionHook(
      linked,
      'codex',
      {
        hook_event_name: 'SessionEnd',
        session_id: 'closing',
        reason: 'other'
      },
      { GIT_DIR: path.join(repo, '.git'), GIT_WORK_TREE: repo, GIT_INDEX_FILE: alternateIndex }
    );

    assert.deepEqual(listedLocks(linked, '--branch', 'agent/a'), ['corrupt.txt']);
    assert.deepEqual(listedLocks(linked, '--branch', 'agent/b'), ['dirty.txt']);
    assert.match(cleanupStderr, /corrupt\.txt.*index/);
  });

  test('session end cannot release a nested worktree claim through the enclosing repository', () => {
    const repo = makeRepo();
    const linked = path.join(repo, 'nested-worktree');
    const branch = 'agent/nested';
    const file = 'absent.txt';
    assert.equal(
      runHumanCmd('git', ['worktree', 'add', '-q', '-b', branch, linked], repo).status,
      0
    );
    const claim = locksAt(linked, ['claim', '--branch', branch, file], {
      CODEX_THREAD_ID: 'closing',
      CLAUDE_CODE_SESSION_ID: ''
    });
    assert.equal(claim.status, 0, claim.stderr);
    const registry = path.join(linked, '.omx/state/agent-file-locks.json');
    const before = fs.readFileSync(registry, 'utf8');
    fs.renameSync(path.join(linked, '.git'), path.join(linked, '.git.unavailable'));

    fireSessionHook(repo, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });

    assert.equal(fs.readFileSync(registry, 'utf8'), before);
    assert.equal(locksAt(repo, ['claim', '--branch', 'agent/other', file]).status, 1);
  });

  test('session end keeps a claim when a deletion is staged after the status check', () => {
    const branch = 'agent/a';
    const repo = initRepo({ branch });
    const file = writeFile(repo, 'cached.txt');
    seedCommit(repo);
    const claim = locksAt(repo, ['claim', '--branch', branch, file], {
      CODEX_THREAD_ID: 'closing',
      CLAUDE_CODE_SESSION_ID: ''
    });
    assert.equal(claim.status, 0, claim.stderr);
    const fakeBin = path.join(repo, 'fake-bin');
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(
      path.join(fakeBin, 'git'),
      `#!/bin/sh
export PATH="$GUARDEX_TEST_REAL_PATH"
git "$@" || exit $?
case " $* " in
  *" status "*" -- cached.txt ") git update-index --force-remove -- cached.txt ;;
esac
`,
      { mode: 0o755 }
    );

    fireSessionHook(
      repo,
      'codex',
      {
        hook_event_name: 'SessionEnd',
        session_id: 'closing',
        reason: 'other'
      },
      {
        PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
        GUARDEX_TEST_REAL_PATH: process.env.PATH
      }
    );

    assert.equal(fs.readFileSync(path.join(repo, file), 'utf8'), 'x\n');
    assert.match(
      runHumanCmd('git', ['status', '--porcelain', '--', file], repo).stdout,
      /^D  cached\.txt/m
    );
    assert.deepEqual(listedLocks(repo), [file]);
  });

  test('session end keeps a claim when a soft reset makes it dirty after the status check', () => {
    const branch = 'agent/a';
    const repo = initRepo({ branch });
    const changed = writeFile(repo, 'changed.txt', 'before\n');
    const clean = writeFile(repo, 'clean.txt');
    seedCommit(repo);
    writeFile(repo, changed, 'after\n');
    seedCommit(repo);
    const claim = locksAt(repo, ['claim', '--branch', branch, changed, clean], {
      CODEX_THREAD_ID: 'closing',
      CLAUDE_CODE_SESSION_ID: ''
    });
    assert.equal(claim.status, 0, claim.stderr);
    const fakeBin = path.join(repo, 'fake-bin');
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(
      path.join(fakeBin, 'git'),
      `#!/bin/sh
export PATH="$GUARDEX_TEST_REAL_PATH"
git "$@" || exit $?
case " $* " in
  *" status "*" -- changed.txt ")
    if [ -n "$GIT_INDEX_FILE" ]; then
      unset GIT_INDEX_FILE
      git reset --soft HEAD^
    fi
    ;;
esac
`,
      { mode: 0o755 }
    );

    fireSessionHook(
      repo,
      'codex',
      {
        hook_event_name: 'SessionEnd',
        session_id: 'closing',
        reason: 'other'
      },
      {
        PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
        GUARDEX_TEST_REAL_PATH: process.env.PATH
      }
    );

    const status = runHumanCmd('git', ['status', '--porcelain', '--', changed], repo);
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /^M  changed\.txt/m);
    assert.deepEqual(listedLocks(repo), [changed]);
  });

  test(
    'an interrupted final session-end check leaves the original claim on disk',
    { skip: process.platform === 'win32' },
    () => {
      const branch = 'agent/a';
      const repo = initRepo({ branch });
      const file = writeFile(repo, 'changing.txt');
      seedCommit(repo);
      const claim = locksAt(repo, ['claim', '--branch', branch, file], {
        CODEX_THREAD_ID: 'closing',
        CLAUDE_CODE_SESSION_ID: ''
      });
      assert.equal(claim.status, 0, claim.stderr);
      const registry = path.join(repo, '.omx/state/agent-file-locks.json');
      const before = fs.readFileSync(registry, 'utf8');
      const fakeBin = path.join(repo, 'fake-bin');
      fs.mkdirSync(fakeBin);
      fs.writeFileSync(
        path.join(fakeBin, 'git'),
        `#!/bin/sh
case " $* " in
  *" diff --cached "*" -- changing.txt ")
    printf 'edited during final validation\n' > changing.txt
    kill -KILL "$PPID"
    exit 1 ;;
esac
PATH="$GUARDEX_TEST_REAL_PATH" exec git "$@"
`,
        { mode: 0o755 }
      );

      // Wait for cleanup, not launcher exit.
      const stopped = cp.spawnSync('python3', [LOCK_PY, 'session-end', 'codex'], {
        cwd: repo,
        env: {
          ...process.env,
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
          GUARDEX_TEST_REAL_PATH: process.env.PATH
        },
        input: JSON.stringify({
          hook_event_name: 'SessionEnd',
          session_id: 'closing',
          reason: 'other'
        }),
        encoding: 'utf8',
        timeout: 5000
      });
      assert.equal(stopped.signal, 'SIGKILL', stopped.stderr);
      assert.equal(
        fs.readFileSync(path.join(repo, file), 'utf8'),
        'edited during final validation\n'
      );
      assert.equal(fs.readFileSync(registry, 'utf8'), before);
      const other = locksAt(repo, ['claim', '--branch', 'agent/b', file]);
      assert.equal(other.status, 1, other.stderr || other.stdout);
    }
  );

  test(
    'session end preserves a claim edited at registry publication, even if the worker dies',
    {
      skip: process.platform === 'win32'
    },
    () => {
      const branch = 'agent/a';
      const repo = initRepo({ branch });
      const file = writeFile(repo, 'changing.txt');
      const clean = writeFile(repo, 'clean.txt');
      const later = writeFile(repo, 'later.txt');
      seedCommit(repo);
      const sibling = path.join(repo, 'next-worktree');
      assert.equal(
        runHumanCmd('git', ['worktree', 'add', '-b', 'agent/b', sibling], repo).status,
        0
      );
      assert.equal(
        locksAt(repo, ['claim', '--branch', branch, file, clean, later], {
          CODEX_THREAD_ID: 'closing',
          CLAUDE_CODE_SESSION_ID: ''
        }).status,
        0
      );

      const worker = cp.spawnSync(
        'python3',
        [
          '-c',
          `
from pathlib import Path
import os, runpy, signal, sys
scope = runpy.run_path(sys.argv[1])['cmd_session_end'].__globals__
replace = Path.replace
def publish(src, dest):
    final = dest.name == 'agent-file-locks.json'
    if final:
        Path('changing.txt').write_text('edited at registry publication\\n')
    res = replace(src, dest)
    if final:
        os.kill(os.getpid(), signal.SIGKILL)
    return res
Path.replace = publish
scope['cmd_session_end']('codex', Path.cwd(), float('inf'))
`,
          LOCK_PY
        ],
        {
          cwd: repo,
          encoding: 'utf8',
          input: JSON.stringify({
            hook_event_name: 'SessionEnd',
            session_id: 'closing',
            reason: 'other'
          }),
          timeout: 5000
        }
      );
      assert.equal(worker.signal, 'SIGKILL', worker.stderr);
      const denied = locksAt(sibling, ['claim', '--branch', 'agent/b', file]);
      assert.equal(denied.status, 1, denied.stderr || denied.stdout);
      assert.match(denied.stderr, /already locked by another owner/);

      fireSessionHook(repo, 'codex', {
        hook_event_name: 'SessionEnd',
        session_id: 'closing',
        reason: 'other'
      });
      assert.deepEqual(listedLocks(repo), [file]);
      writeFile(repo, later, 'edited after session close\n');
      const changed = locksAt(sibling, ['claim', '--branch', 'agent/b', later]);
      assert.equal(changed.status, 1, changed.stderr || changed.stdout);
      const acquired = locksAt(sibling, ['claim', '--branch', 'agent/b', clean]);
      assert.equal(acquired.status, 0, acquired.stderr);
      const oldOwner = locksAt(repo, ['claim', '--branch', branch, clean]);
      assert.equal(oldOwner.status, 1, oldOwner.stderr || oldOwner.stdout);
    }
  );

  function journalUnawareLocksAt(cwd, args) {
    const releasedHelper = process.env.GUARDEX_TEST_LEGACY_LOCK_HELPER;
    return cp.spawnSync(
      'python3',
      releasedHelper
        ? [releasedHelper, ...args]
        : [
            '-c',
            `
import runpy, sys
sys.argv = sys.argv[1:]
main = runpy.run_path(sys.argv[0])['main']
main.__globals__['recover_claim'] = lambda *args, **kwargs: set()
raise SystemExit(main())
`,
            LOCK_PY,
            ...args
          ],
      { cwd, encoding: 'utf8' }
    );
  }

  function checkInterruptedAcquisition(change) {
    const branch = 'agent/a';
    const main = initRepo({ branch: 'main' });
    let repo = path.join(main, 'source-worktree');
    let sibling = path.join(main, 'next-worktree');
    seedCommit(main);
    assert.equal(runHumanCmd('git', ['worktree', 'add', '-b', branch, repo], main).status, 0);
    const file = writeFile(repo, 'changing.txt');
    const clean = writeFile(repo, 'clean.txt');
    seedCommit(repo);
    assert.equal(runHumanCmd('git', ['worktree', 'add', '-b', 'agent/b', sibling], main).status, 0);
    if (change === 'independent source checkout') {
      fs.unlinkSync(path.join(repo, '.git'));
      const init = runHumanCmd('git', ['init', '-b', branch], repo);
      assert.equal(init.status, 0, init.stderr);
      seedCommit(repo);
    }
    assert.equal(
      locksAt(repo, ['claim', '--branch', branch, file, clean], {
        CODEX_THREAD_ID: 'closing',
        CLAUDE_CODE_SESSION_ID: ''
      }).status,
      0
    );
    if (change === 'independent source checkout') {
      const registry = path.join(repo, '.omx/state/agent-file-locks.json');
      const before = fs.readFileSync(registry, 'utf8');
      const siblingClose = cp.spawnSync('python3', [LOCK_PY, 'session-end', 'codex'], {
        cwd: main,
        encoding: 'utf8',
        input: JSON.stringify({
          hook_event_name: 'SessionEnd',
          session_id: 'closing',
          reason: 'other'
        })
      });
      assert.equal(siblingClose.status, 0, siblingClose.stderr);
      assert.equal(fs.readFileSync(registry, 'utf8'), before);
    }
    const closed = cp.spawnSync('python3', [LOCK_PY, 'session-end', 'codex'], {
      cwd: repo,
      encoding: 'utf8',
      input: JSON.stringify({
        hook_event_name: 'SessionEnd',
        session_id: 'closing',
        reason: 'other'
      })
    });
    assert.equal(closed.status, 0, closed.stderr);
    assert.deepEqual(listedLocks(repo), []);
    if (change === 'independent source checkout') {
      const claim = locksAt(sibling, ['claim', '--branch', 'agent/b', file]);
      assert.equal(claim.status, 2, claim.stderr);
      assert.match(claim.stderr, /not a linked worktree/);
      return;
    }

    const removeAfterRelease = change === 'legacy release and removal after publication';
    const releaseAfterCommit = change === 'legacy release after publication' || removeAfterRelease;
    const afterCommit = change === 'after destination publication' || releaseAfterCommit;
    const worker = cp.spawnSync(
      'python3',
      [
        '-c',
        `
from pathlib import Path
import json, os, runpy, signal, subprocess, sys
script, source, phase, *files = sys.argv[1:]
sys.argv = [script, 'claim', '--branch', 'agent/b', *files]
destination = Path.cwd()
after_commit = phase in ('after destination publication', 'legacy release after publication',
                         'legacy release and removal after publication', 'remove immediately after publication')
before_publish = phase == 'remove at destination publication'
registry = (destination if after_commit or before_publish else Path(source)) / '.omx/state/agent-file-locks.json'
replace = Path.replace
replace_at = os.replace
read_text = Path.read_text
unlink = Path.unlink
journal_writes = 0
recovering = False
def retire(src, *args, **kwargs):
    if phase in ('remove after primary cleanup', 'legacy claim after primary cleanup') and src.name == 'agent-file-locks.pending.cleanup':
        os.kill(os.getpid(), signal.SIGKILL)
    return unlink(src, *args, **kwargs)
def read(src, *args, **kwargs):
    global recovering
    content = read_text(src, *args, **kwargs)
    if src.name == 'agent-file-locks.pending.cleanup':
        recovering = True
    if phase == 'edit at recovery registry read' and recovering and src == destination / '.omx/state/agent-file-locks.json':
        (Path(source) / files[0]).write_text('edited at recovery registry read\\n')
    if phase == 'remove before publication' and src.name == 'agent-file-locks.pending.cleanup' and destination.exists():
        subprocess.run(['git', 'worktree', 'remove', '--force', str(destination)],
                       cwd=Path(source).parent, check=True)
    return content
def publish(src, dest, swap=replace):
    global journal_writes
    if phase == 'legacy release and removal after publication' and dest.suffix == '.cleanup':
        if json.loads(src.read_text()).get('publication_completed'):
            swap(src, dest)
            os.kill(os.getpid(), signal.SIGKILL)
    if phase == 'edit at journal rename' and src.name == 'agent-file-locks.pending.json' and dest.suffix == '.cleanup':
        (Path(source) / files[0]).write_text('edited at journal rename\\n')
        return swap(src, dest)
    if (phase in ('edit at cleanup write', 'interrupt at cleanup write')
            and src.suffix == '.tmp' and dest.suffix == '.cleanup'):
        state = json.loads(src.read_text())
        if not (state.get('publication_completed') or state.get('validation_pending')):
            (Path(source) / files[0]).write_text('edited at cleanup write\\n')
            result = swap(src, dest)
            if phase == 'interrupt at cleanup write':
                os.kill(os.getpid(), signal.SIGKILL)
            return result
    if dest.name == 'agent-file-locks.pending.json':
        journal_writes += 1
        if journal_writes == 2:
            if phase == 'edit at intent publication':
                (Path(source) / files[0]).write_text('edited at intent publication\\n')
            elif phase == 'before destination publication':
                swap(src, dest)
                os.kill(os.getpid(), signal.SIGKILL)
    if phase == 'remove during primary cleanup':
        result = swap(src, dest)
        if dest == Path(source).parent / '.omx/state/agent-file-locks.json' and not json.loads(dest.read_text())['locks']:
            subprocess.run(['git', 'worktree', 'remove', '--force', str(destination)],
                           cwd=Path(source).parent, check=True)
        return result
    if phase in ('edit at intent publication', 'before destination publication',
                 'edit at journal rename', 'edit at cleanup write', 'interrupt at cleanup write',
                 'edit at recovery registration', 'edit at recovery registry read',
                 'remove before publication', 'remove after primary cleanup',
                 'legacy claim after primary cleanup'):
        return swap(src, dest)
    if dest != registry:
        return swap(src, dest)
    if phase in ('during source cleanup', 'remove after source cleanup'):
        if files[0] in json.loads(src.read_text())['locks']:
            return swap(src, dest)
        assert not (Path(source).parent / '.git/agent-file-locks.pending.json').exists()
        if phase == 'remove after source cleanup':
            swap(src, dest)
        os.kill(os.getpid(), signal.SIGKILL)
    if after_commit or before_publish:
        if json.loads(src.read_text())['locks'].get(files[0], {}).get('branch') != 'agent/b':
            return swap(src, dest)
        if before_publish:
            os.kill(os.getpid(), signal.SIGKILL)
        if phase == 'legacy release and removal after publication':
            return swap(src, dest)
    else:
        (Path(source) / files[0]).write_text('edited at registry publication\\n')
    swap(src, dest)
    os.kill(os.getpid(), signal.SIGKILL)
def publish_at(src, dest, **kwargs):
    if not kwargs:
        return replace_at(src, dest)
    return publish(Path(src), destination / '.omx/state' / dest,
                   lambda *_: replace_at(src, dest, **kwargs))
os.replace = publish_at
if phase in ('source moves during recovery', 'edit at recovery registration'):
    main = runpy.run_path(script)['main']
    resolve = main.__globals__['claim_recovery_root']
    moved = Path(source).with_name('moved-source')
    source_checks = 0
    def move_source(repo_root, common, registration):
        global source_checks
        if phase == 'edit at recovery registration' and recovering:
            (Path(source) / files[0]).write_text('edited at recovery registration\\n')
        elif phase == 'source moves during recovery' and registration['git_dir'] == 'worktrees/source-worktree':
            source_checks += 1
            if source_checks == 2:
                subprocess.run(['git', 'worktree', 'move', source, str(moved)],
                               cwd=Path(source).parent, check=True)
        return resolve(repo_root, common, registration)
    main.__globals__['claim_recovery_root'] = move_source
    Path.read_text = read
    raise SystemExit(main())
Path.replace = publish
Path.read_text = read
Path.unlink = retire
runpy.run_path(script, run_name='__main__')
`,
        LOCK_PY,
        repo,
        change,
        file,
        clean
      ],
      {
        cwd: sibling,
        encoding: 'utf8',
        timeout: 5000
      }
    );
    if (change === 'source moves during recovery') {
      assert.equal(worker.status, 0, worker.error?.message || worker.stderr);
      assert.equal(fs.existsSync(path.join(main, 'moved-source')), true);
      assert.equal(fs.existsSync(path.join(main, '.git/agent-file-locks.pending.cleanup')), false);
      assert.equal(locksAt(sibling, ['validate', '--branch', 'agent/b', file, clean]).status, 0);
      assert.deepEqual(listedLocks(sibling, '--branch', branch), []);
      return;
    }
    if (change.startsWith('edit at ') || change === 'interrupt at cleanup write') {
      if (change === 'interrupt at cleanup write') {
        assert.equal(worker.signal, 'SIGKILL', worker.stderr);
        assert.equal(locksAt(sibling, ['claim', '--branch', 'agent/b', file]).status, 1);
      } else {
        assert.equal(worker.status, 1, worker.error?.message || worker.stderr);
      }
      assert.deepEqual(listedLocks(sibling, '--branch', branch), [file]);
      assert.deepEqual(listedLocks(sibling, '--branch', 'agent/b'), []);
      return;
    }
    if (change === 'remove before publication' || change === 'remove during primary cleanup') {
      assert.equal(worker.status, 2, worker.error?.message || worker.stderr);
      assert.equal(fs.existsSync(sibling), false);
      assert.equal(
        locksAt(repo, ['validate', '--branch', branch, file, clean]).status,
        change === 'remove before publication' ? 0 : 1
      );
      return;
    }
    assert.equal(worker.signal, 'SIGKILL', worker.stderr);
    if (change === 'remove at destination publication') {
      const remove = runHumanCmd('git', ['worktree', 'remove', '--force', sibling], main);
      assert.equal(remove.status, 0, remove.stderr);
      assert.equal(locksAt(repo, ['release', '--branch', branch, clean]).status, 0);
      assert.equal(locksAt(repo, ['validate', '--branch', branch, file]).status, 0);
      return;
    }
    if (change === 'legacy claim after primary cleanup') {
      const other = path.join(main, 'other-worktree');
      assert.equal(runHumanCmd('git', ['worktree', 'add', '-b', 'agent/c', other], main).status, 0);
      assert.equal(runHumanCmd('git', ['worktree', 'remove', '--force', sibling], main).status, 0);
      const unrelated = writeFile(other, 'unrelated.txt');
      const legacy = journalUnawareLocksAt(other, ['claim', '--branch', 'agent/c', file, unrelated]);
      assert.equal(legacy.status, 0, legacy.stderr);
      const validation = locksAt(other, ['validate', '--branch', 'agent/c', file, unrelated]);
      assert.equal(validation.status, 0, validation.stderr);
      assert.deepEqual(listedLocks(other, '--branch', 'agent/c'), [file, unrelated].sort());
      assert.equal(locksAt(repo, ['validate', '--branch', branch, file]).status, 1);
      // Removing the recipient must not resurrect the source lock.
      assert.equal(locksAt(other, ['claim', '--branch', 'agent/c', clean]).status, 0);
      return;
    }
    if (
      change === 'remove immediately after publication' ||
      change === 'remove after source cleanup' ||
      change === 'remove after primary cleanup'
    ) {
      const remove = runHumanCmd('git', ['worktree', 'remove', '--force', sibling], main);
      assert.equal(remove.status, 0, remove.stderr);
      assert.equal(locksAt(main, ['claim', '--branch', 'agent/c', file, clean]).status, 0);
      return;
    }
    if (change === 'during source cleanup') {
      const offline = path.join(main, 'offline-destination');
      const offlineSource = path.join(main, 'offline-source');
      fs.renameSync(sibling, offline);
      fs.renameSync(repo, offlineSource);
      const legacy = journalUnawareLocksAt(main, ['claim', '--branch', 'agent/c', file]);
      assert.equal(legacy.status, 1, legacy.stderr || legacy.stdout);
      fs.renameSync(offlineSource, repo);
      fs.renameSync(offline, sibling);
      assert.equal(locksAt(sibling, ['validate', '--branch', 'agent/b', file, clean]).status, 0);
      assert.deepEqual(listedLocks(sibling, '--branch', branch), []);
      return;
    }
    if (releaseAfterCommit) {
      const release = journalUnawareLocksAt(sibling, ['release', '--branch', 'agent/b']);
      assert.equal(release.status, 0, release.stderr);
      assert.match(release.stdout, /Released 2 file/);
      if (removeAfterRelease) {
        const remove = runHumanCmd('git', ['worktree', 'remove', '--force', sibling], main);
        assert.equal(remove.status, 0, remove.stderr);
      } else {
        assert.deepEqual(listedLocks(sibling, '--branch', branch), []);
        assert.deepEqual(listedLocks(sibling, '--branch', 'agent/b'), []);
      }
      assert.equal(locksAt(main, ['claim', '--branch', 'agent/c', file, clean]).status, 0);
      return;
    }
    if (afterCommit || change === 'before transfer validation') {
      const approval = journalUnawareLocksAt(sibling, [
        'allow-delete',
        '--branch',
        'agent/b',
        file
      ]);
      assert.equal(approval.status, afterCommit ? 0 : 1, approval.stderr || approval.stdout);
      if (afterCommit) {
        assert.equal(locksAt(sibling, ['validate', '--branch', 'agent/b', file, clean]).status, 0);
        const state = JSON.parse(
          fs.readFileSync(path.join(sibling, '.omx/state/agent-file-locks.json'), 'utf8')
        );
        assert.equal(state.locks[file].allow_delete, true);
        assert.deepEqual(listedLocks(sibling, '--branch', branch), []);
      } else {
        assert.equal(locksAt(sibling, ['claim', '--branch', 'agent/b', file]).status, 1);
        assert.deepEqual(listedLocks(sibling, '--branch', branch), [file]);
      }
      return;
    }
    const moved = path.join(main, 'moved-worktree');
    if (change === 'destination moves') {
      const move = runHumanCmd('git', ['worktree', 'move', sibling, moved], main);
      assert.equal(move.status, 0, move.stderr);
      sibling = moved;
    } else if (change === 'source is copied and repaired') {
      fs.cpSync(repo, moved, { recursive: true });
      assert.notEqual(fs.statSync(repo).ino, fs.statSync(moved).ino);
      fs.rmSync(repo, { recursive: true });
      const blocked = locksAt(sibling, ['release', '--branch', 'agent/b', file]);
      assert.equal(blocked.status, 2, blocked.stderr);
      assert.match(blocked.stderr, /worktree is unavailable/i);
      const unrelated = writeFile(sibling, 'unrelated.txt');
      const claimed = locksAt(sibling, ['claim', '--branch', 'agent/b', unrelated]);
      assert.equal(claimed.status, 0, claimed.stderr);
      assert.equal(locksAt(sibling, ['validate', '--branch', 'agent/b', unrelated]).status, 0);
      assert.equal(
        locksAt(sibling, ['validate', '--branch', 'agent/b', file, unrelated]).status,
        2
      );
      const repair = runHumanCmd('git', ['worktree', 'repair', moved], main);
      assert.equal(repair.status, 0, repair.stderr);
      repo = moved;
    } else {
      const unrelated = path.join(main, 'unrelated-worktree');
      assert.equal(
        runHumanCmd('git', ['worktree', 'add', '-b', 'agent/c', unrelated], main).status,
        0
      );
      fs.renameSync(unrelated, moved);
      const remove = runHumanCmd('git', ['worktree', 'remove', '--force', sibling], main);
      assert.equal(remove.status, 0, remove.stderr);
      const recovered = locksAt(repo, ['release', '--branch', branch, clean]);
      assert.equal(recovered.status, 0, recovered.stderr);
      assert.equal(locksAt(repo, ['validate', '--branch', branch, file]).status, 0);
      assert.equal(fs.existsSync(path.join(main, '.git/agent-file-locks.pending.json')), false);
      return;
    }
    // The next claim recovers without a status probe.
    const retried = locksAt(sibling, ['claim', '--branch', 'agent/b', clean]);
    if (change === 'source is copied and repaired') {
      // The copy changes the stamp, preserving the original claim.
      assert.equal(retried.status, 1, retried.stderr);
      assert.deepEqual(listedLocks(sibling, '--branch', 'agent/b'), ['unrelated.txt']);
      assert.deepEqual(listedLocks(sibling, '--branch', branch).sort(), [file, clean].sort());
      assert.equal(locksAt(repo, ['validate', '--branch', branch, file, clean]).status, 0);
      return;
    }
    assert.equal(retried.status, 0, retried.stderr);
    assert.deepEqual(listedLocks(sibling, '--branch', 'agent/b'), [clean]);
    assert.deepEqual(listedLocks(sibling, '--branch', branch), [file]);
    assert.equal(locksAt(repo, ['validate', '--branch', branch, file]).status, 0);
    assert.equal(locksAt(sibling, ['claim', '--branch', 'agent/b', file]).status, 1);
    assert.equal(locksAt(sibling, ['validate', '--branch', 'agent/b', clean]).status, 0);
  }
  for (const change of [
    'destination moves',
    'source is copied and repaired',
    'destination is removed while another checkout is offline'
  ]) {
    test(
      `an interrupted acquisition restores the source claim after the ${change}`,
      {
        skip: process.platform === 'win32'
      },
      () => checkInterruptedAcquisition(change)
    );
  }
  test(
    'a journal-unaware helper cannot approve deletion before transfer validation',
    {
      skip: process.platform === 'win32'
    },
    () => checkInterruptedAcquisition('before transfer validation')
  );
  test(
    'transfer recovery preserves a journal-unaware helper approval after publication',
    {
      skip: process.platform === 'win32'
    },
    () => checkInterruptedAcquisition('after destination publication')
  );
  for (const [phase, description] of [
    [
      'source moves during recovery',
      'a linked source move during committed recovery completes the claim'
    ],
    ['legacy release after publication', 'recovery does not undo a legacy destination release'],
    [
      'legacy release and removal after publication',
      'recovery preserves a legacy destination release after worktree removal'
    ],
    [
      'before destination publication',
      'a removed destination before claim publication restores the source'
    ],
    ['edit at intent publication', 'an edit at intent publication preserves the source claim'],
    ['edit at journal rename', 'an edit at journal rename preserves the source claim'],
    ['edit at cleanup write', 'an edit at cleanup write preserves the source claim'],
    [
      'edit at recovery registration',
      'an edit during recovery registration preserves the source claim'
    ],
    [
      'edit at recovery registry read',
      'an edit during recovery registry reads preserves the source claim'
    ],
    ['interrupt at cleanup write', 'recovery preserves an edited source after a cleanup write'],
    ['remove before publication', 'destination removal during committed recovery preserves the source claim'],
    [
      'remove at destination publication',
      'destination removal after an interrupted registry write restores the source claim'
    ],
    [
      'remove immediately after publication',
      'destination removal immediately after publication leaves the files claimable'
    ],
    [
      'remove after source cleanup',
      'destination removal after linked source cleanup leaves the files claimable'
    ],
    [
      'remove after primary cleanup',
      'destination removal after primary fence cleanup leaves the files claimable'
    ],
    [
      'remove during primary cleanup',
      'destination removal during primary fence retirement retires source claims'
    ],
    [
      'legacy claim after primary cleanup',
      'recovery preserves a legacy claim made after primary fence retirement'
    ],
    [
      'independent source checkout',
      'transfer rejects an independent checkout at a registered worktree path'
    ],
    [
      'during source cleanup',
      'an interrupted cleanup fences a legacy claim while the destination is offline'
    ]
  ]) {
    test(description, { skip: process.platform === 'win32' }, () =>
      checkInterruptedAcquisition(phase)
    );
  }

  test('a linked checkout can transfer a tracked state file into the primary registry', () => {
    const main = initRepo({ branch: 'main' });
    const file = writeFile(main, '.omx/state/clean.txt');
    seedCommit(main);
    const source = path.join(main, 'source-worktree');
    assert.equal(runHumanCmd('git', ['worktree', 'add', '-b', 'agent/a', source], main).status, 0);
    assert.equal(
      locksAt(source, ['claim', '--branch', 'agent/a', file], {
        CODEX_THREAD_ID: 'closing',
        CLAUDE_CODE_SESSION_ID: ''
      }).status,
      0
    );
    fireSessionHook(source, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });
    assert.deepEqual(listedLocks(source), []);
    const claim = locksAt(main, ['claim', '--branch', 'main', file]);
    assert.equal(claim.status, 0, claim.stderr);
    assert.deepEqual(listedLocks(main, '--branch', 'main'), [file]);
    assert.deepEqual(listedLocks(main, '--branch', 'agent/a'), []);
  });

  for (const phase of ['generation', 'destination', 'cross-device destination']) {
    test(`claim transfer recovers from a ${phase} write failure`, () => {
      const repo = initRepo({ branch: 'agent/a' });
      const file = writeFile(repo, 'clean.txt');
      seedCommit(repo);
      const next = path.join(repo, 'destination');
      assert.equal(runHumanCmd('git', ['worktree', 'add', '-b', 'agent/b', next], repo).status, 0);
      assert.equal(
        locksAt(repo, ['claim', '--branch', 'agent/a', file], {
          CODEX_THREAD_ID: 'closing',
          CLAUDE_CODE_SESSION_ID: ''
        }).status,
        0
      );
      fireSessionHook(repo, 'codex', {
        hook_event_name: 'SessionEnd',
        session_id: 'closing',
        reason: 'other'
      });

      const result = cp.spawnSync(
        'python3',
        [
          '-c',
          `
from pathlib import Path
import errno, os, runpy, sys
script, phase, file = sys.argv[1:]
sys.argv = [script, 'claim', '--branch', 'agent/b', file]
main = runpy.run_path(script)['main']
replace_json = main.__globals__['replace_json']
replace_path = os.replace
failed = False
def fail_once():
    global failed
    if not failed:
        failed = True
        raise OSError('injected write failure')
def publish(path, state):
    if phase == 'generation' and path.suffix == '.generation':
        fail_once()
    replace_json(path, state)
def publish_registry(source, target, **kwargs):
    global failed
    if Path(source).suffix == '.publication' and Path(target).name == 'agent-file-locks.json':
        if phase == 'destination':
            fail_once()
        if phase == 'cross-device destination' and Path(source).parent.name == '.git':
            failed = True
            raise OSError(errno.EXDEV, 'injected cross-device rename')
    return replace_path(source, target, **kwargs)
main.__globals__['replace_json'] = publish
os.replace = publish_registry
result = main()
assert failed
raise SystemExit(result)
`,
          LOCK_PY,
          phase,
          file
        ],
        { cwd: next, encoding: 'utf8', timeout: 5000 }
      );
      assert.equal(result.status, phase === 'generation' ? 2 : 0, result.stderr);
      if (phase === 'generation') {
        fs.renameSync(next, path.join(repo, 'offline-destination'));
        const status = locksAt(repo, ['status']);
        assert.equal(status.status, 0, status.stderr);
        const released = locksAt(repo, ['release', '--branch', 'agent/a']);
        assert.equal(released.status, 0, released.stderr);
      } else {
        assert.deepEqual(listedLocks(next, '--branch', 'agent/b'), [file]);
        assert.deepEqual(listedLocks(next, '--branch', 'agent/a'), []);
      }
      assert.equal(fs.existsSync(path.join(repo, '.git/agent-file-locks.pending.json')), false);
    });
  }

  test('an interrupted acquisition with a removed worktree does not block release', () => {
    const branch = 'agent/a';
    const repo = initRepo({ branch });
    const file = writeFile(repo, 'clean.txt');
    seedCommit(repo);
    const destination = path.join(repo, 'destination');
    assert.equal(
      runHumanCmd('git', ['worktree', 'add', '-b', 'agent/b', destination], repo).status,
      0
    );
    assert.equal(locksAt(repo, ['claim', '--branch', branch, file]).status, 0);
    const journal = path.join(repo, '.git/agent-file-locks.pending.json');
    const registry = path.join(repo, '.omx/state/agent-file-locks.json');
    const snapshot = JSON.parse(fs.readFileSync(registry, 'utf8'));
    const identity = (root) => {
      const { dev, ino } = fs.statSync(root);
      return [dev, ino];
    };
    fs.writeFileSync(
      journal,
      JSON.stringify({
        registries: [
          [identity(destination), { locks: {} }],
          [identity(repo), snapshot]
        ]
      })
    );
    fs.writeFileSync(registry, JSON.stringify({ locks: {} }));
    const offline = path.join(repo, 'offline-destination');
    fs.renameSync(destination, offline);
    fs.mkdirSync(destination);
    try {
      assert.equal(locksAt(repo, ['validate', '--branch', branch, file]).status, 2);
      assert.equal(fs.existsSync(journal), true);
    } finally {
      fs.rmdirSync(destination);
      fs.renameSync(offline, destination);
    }
    const removed = runHumanCmd('git', ['worktree', 'remove', destination], repo);
    assert.equal(removed.status, 0, removed.stderr);
    const recovered = locksAt(repo, ['validate', '--branch', branch, file]);
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(registry, 'utf8')), snapshot);
    const released = locksAt(repo, ['release', '--branch', branch, file]);
    assert.equal(released.status, 0, released.stderr);
    assert.equal(fs.existsSync(journal), false);
    assert.deepEqual(listedLocks(repo), []);
  });

  test('recovery keeps the pending claim until an unavailable source returns', () => {
    const repo = initRepo({ branch: 'agent/a' });
    const file = writeFile(repo, 'clean.txt');
    seedCommit(repo);
    const source = path.join(repo, 'source-worktree');
    const offline = path.join(repo, 'offline-source');
    assert.equal(runHumanCmd('git', ['worktree', 'add', '-b', 'agent/b', source], repo).status, 0);
    assert.equal(locksAt(source, ['claim', '--branch', 'agent/b', file]).status, 0);
    const registry = '.omx/state/agent-file-locks.json';
    const sourceRegistry = path.join(source, registry);
    const original = JSON.parse(fs.readFileSync(sourceRegistry, 'utf8'));
    const empty = { locks: {} };
    const destinationRegistry = path.join(repo, registry);
    const published = { locks: { [file]: { ...original.locks[file], branch: 'agent/a' } } };
    fs.mkdirSync(path.dirname(destinationRegistry), { recursive: true });
    fs.writeFileSync(destinationRegistry, JSON.stringify(published));
    fs.writeFileSync(sourceRegistry, JSON.stringify(empty));
    const identity = (root) => {
      const { dev, ino } = fs.statSync(root);
      return [dev, ino];
    };
    const journal = path.join(repo, '.git/agent-file-locks.pending.json');
    fs.writeFileSync(
      journal,
      JSON.stringify({
        registries: [
          [identity(repo), empty],
          [identity(source), original]
        ]
      })
    );

    fs.renameSync(source, offline);
    try {
      const blocked = locksAt(repo, ['release', '--branch', 'agent/a', file]);
      assert.equal(blocked.status, 2, blocked.stderr || blocked.stdout);
      assert.match(blocked.stderr, /worktree is unavailable/i);
      assert.equal(fs.existsSync(journal), true);
      assert.deepEqual(JSON.parse(fs.readFileSync(destinationRegistry, 'utf8')), published);
    } finally {
      fs.renameSync(offline, source);
    }

    const recovered = locksAt(source, ['validate', '--branch', 'agent/b', file]);
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.equal(fs.existsSync(journal), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(destinationRegistry, 'utf8')), empty);
    assert.deepEqual(JSON.parse(fs.readFileSync(sourceRegistry, 'utf8')), original);
  });

  function checkReclaimRace(change, acrossWorktrees = false, pass = 1) {
    const repo = initRepo({ branch: 'agent/a' });
    const first = writeFile(repo, 'a-first.txt', change === 'attributes edit' ? 'x\r\n' : 'x\n');
    const later = writeFile(repo, 'z-later.txt');
    seedCommit(repo);
    if (['soft reset', 'loose replacement ref', 'packed replacement ref'].includes(change)) {
      writeFile(repo, first, 'committed change\n');
      seedCommit(repo);
    }
    if (change === 'worktree config edit') {
      assert.equal(
        runHumanCmd('git', ['config', 'extensions.worktreeConfig', 'true'], repo).status,
        0
      );
      assert.equal(
        runHumanCmd('git', ['config', '--worktree', 'core.fileMode', 'false'], repo).status,
        0
      );
      fs.chmodSync(path.join(repo, first), 0o755);
    }
    const next = path.join(repo, 'next-worktree');
    assert.equal(runHumanCmd('git', ['worktree', 'add', '-b', 'agent/b', next], repo).status, 0);
    const laterRoot = acrossWorktrees ? path.join(repo, 'later-worktree') : repo;
    const ownerEnv = { CODEX_THREAD_ID: 'closing', CLAUDE_CODE_SESSION_ID: '' };
    if (acrossWorktrees) {
      assert.equal(
        runHumanCmd('git', ['worktree', 'add', '-b', 'agent/c', laterRoot], repo).status,
        0
      );
      assert.equal(locksAt(laterRoot, ['claim', '--branch', 'agent/c', later], ownerEnv).status, 0);
    }
    const firstFiles = acrossWorktrees ? [first] : [first, later];
    assert.equal(
      locksAt(repo, ['claim', '--branch', 'agent/a', ...firstFiles], ownerEnv).status,
      0
    );
    const closed = cp.spawnSync('python3', [LOCK_PY, 'session-end', 'codex'], {
      cwd: repo,
      encoding: 'utf8',
      input: JSON.stringify({
        hook_event_name: 'SessionEnd',
        session_id: 'closing',
        reason: 'other'
      }),
      timeout: 5000
    });
    assert.equal(closed.status, 0, closed.error?.message || closed.stderr);
    assert.deepEqual(listedLocks(repo), []);
    if (acrossWorktrees) assert.deepEqual(listedLocks(laterRoot), []);

    const result = cp.spawnSync(
      'python3',
      [
        '-c',
        `
from pathlib import Path
from threading import Event
import runpy, subprocess, sys
script, source, first, later, change, pass_number = sys.argv[1:]
sys.argv = [script, 'claim', '--branch', 'agent/b', first, later]
main = runpy.run_path(script)['main']
original = main.__globals__['session_release_ready']
original_inputs = main.__globals__['session_release_inputs']
original_content = main.__globals__['session_file_content']
journal = Path(source) / '.git/agent-file-locks.pending.json'
checks = 0
def content(path):
    if path.name == first and journal.exists():
        Event().wait()
    return original_content(path)
if change == 'stalled read':
    main.__globals__['session_file_content'] = content
if change == 'stalled replacement refs':
    iterdir = Path.iterdir
    def list_refs(path):
        if path.name == 'replace' and journal.exists():
            Event().wait()
        return iterdir(path)
    (Path(source) / '.git/refs/replace').mkdir(exist_ok=True)
    Path.iterdir = list_refs
if change.startswith('stalled '):
    main.__globals__['CLAIM_CONTENT_TIMEOUT'] = 0.1
def ready(root, name, entry, *, check_clean=False):
    global checks
    result = original(root, name, entry, check_clean=check_clean)
    if name == later and not check_clean and journal.exists():
        checks += 1
    if name == later and not check_clean and journal.exists() and checks == int(pass_number):
        if change == 'staged edit':
            blob = subprocess.check_output(['git', 'hash-object', '-w', '--stdin'],
                                           cwd=source, input=b'staged only').decode().strip()
            subprocess.check_call(['git', 'update-index', '--cacheinfo',
                                   f'100644,{blob},{first}'], cwd=source)
        elif change == 'unstaged edit':
            (Path(source) / first).write_text('unstaged edit')
        elif change == 'worktree config edit':
            subprocess.check_call(['git', 'config', '--worktree', 'core.fileMode', 'true'], cwd=source)
        elif change == 'attributes edit':
            (Path(source) / '.gitattributes').write_text(f'{first} text eol=lf\\n')
        elif change == 'soft reset':
            subprocess.check_call(['git', 'reset', '--soft', 'HEAD^'], cwd=source)
    return result
def inputs(root, name):
    result = original_inputs(root, name)
    if change in ('loose replacement ref', 'packed replacement ref') and name == later and journal.exists() and checks == int(pass_number):
        head, replacement = subprocess.check_output(['git', 'rev-parse', 'HEAD', 'HEAD^'],
                                                     cwd=source, text=True).splitlines()
        git_dir = Path(source) / '.git'
        if change == 'packed replacement ref':
            with (git_dir / 'packed-refs').open('a') as refs:
                refs.write(f'{replacement} refs/replace/{head}\\n')
        else:
            ref = git_dir / 'refs' / 'replace' / head
            ref.parent.mkdir(exist_ok=True)
            ref.write_text(replacement + '\\n')
    return result
main.__globals__['session_release_ready'] = ready
main.__globals__['session_release_inputs'] = inputs
raise SystemExit(main())
`,
        LOCK_PY,
        repo,
        first,
        later,
        change,
        String(pass)
      ],
      {
        cwd: next,
        encoding: 'utf8',
        timeout: 5000
      }
    );
    assert.equal(
      result.status,
      change.startsWith('stalled ') ? 2 : 1,
      result.error?.message || result.stderr
    );
    if (change.startsWith('stalled ')) {
      assert.match(result.stderr, /timed out checking source (file contents|release inputs)/);
      assert.equal(fs.existsSync(path.join(repo, '.git/agent-file-locks.pending.json')), false);
    } else {
      assert.match(result.stderr, /Cannot claim files already locked by another owner/);
    }
    const expected = change.startsWith('stalled ')
      ? []
      : change === 'soft reset' && !acrossWorktrees
        ? [first, later]
        : [first];
    assert.deepEqual(listedLocks(next, '--branch', 'agent/a'), expected);
    assert.deepEqual(listedLocks(next, '--branch', 'agent/b'), []);
    const registry = '.omx/state/agent-file-locks.json';
    const sourceLocks = JSON.parse(fs.readFileSync(path.join(repo, registry), 'utf8')).locks;
    assert.deepEqual(Object.keys(sourceLocks).sort(), firstFiles);
    if (acrossWorktrees) {
      const laterLocks = JSON.parse(fs.readFileSync(path.join(laterRoot, registry), 'utf8')).locks;
      assert.equal(laterLocks[later].branch, 'agent/c');
    }
    if (change.startsWith('stalled ')) {
      const unrelated = locksAt(next, ['claim', '--branch', 'agent/b', 'unrelated.txt'], {}, 2000);
      assert.equal(unrelated.status, 0, unrelated.error?.message || unrelated.stderr);
    }
  }
  for (const change of ['staged edit', 'unstaged edit', 'soft reset']) {
    test(`${change} during the final reclaim check preserves the source claim`, () =>
      checkReclaimRace(change));
  }
  test('a stalled final reclaim read rolls back the transfer and releases the mutex', () => {
    checkReclaimRace('stalled read');
  });
  test('stalled replacement ref enumeration rolls back the transfer and releases the mutex', () => {
    checkReclaimRace('stalled replacement refs');
  });
  for (const command of ['ls-files', 'ls-tree']) {
    test(`an absent claim stays protected when ${command} times out`, () => {
      const repo = initRepo({ branch: 'agent/a' });
      seedCommit(repo);
      const result = cp.spawnSync(
        'python3',
        [
          '-c',
          `
import runpy, subprocess, sys
script, command = sys.argv[1:]
sys.argv = [script, 'claim', '--branch', 'agent/a', 'absent.txt']
main = runpy.run_path(script)['main']
original = main.__globals__['run_git']
def git(args, cwd, **kw):
    if command in args and args[-1] == 'absent.txt':
        assert kw.get('timeout', 0) > 0
        raise subprocess.TimeoutExpired(['git', *args], kw['timeout'])
    return original(args, cwd, **kw)
main.__globals__['run_git'] = git
raise SystemExit(main())
`,
          LOCK_PY,
          command
        ],
        {
          cwd: repo,
          encoding: 'utf8',
          timeout: 5000,
          env: { ...process.env, CODEX_THREAD_ID: 'closing', CLAUDE_CODE_SESSION_ID: '' }
        }
      );
      assert.equal(result.status, 0, result.error?.message || result.stderr);
      fireSessionHook(repo, 'codex', {
        hook_event_name: 'SessionEnd',
        session_id: 'closing',
        reason: 'other'
      });
      assert.deepEqual(listedLocks(repo), ['absent.txt']);
    });
  }
  test('a batch rechecks the first worktree if its HEAD changes while reading another', () => {
    checkReclaimRace('soft reset', true);
  });
  for (const change of ['unstaged edit', 'staged edit', 'soft reset']) {
    test(`${change} during the second reclaim pass preserves the earlier source claim`, () => {
      checkReclaimRace(change, true, 2);
    });
  }
  test(
    'a worktree config edit during the second reclaim pass preserves the earlier source claim',
    {
      skip: process.platform === 'win32'
    },
    () => checkReclaimRace('worktree config edit', true, 2)
  );
  test('an attributes edit during the second reclaim pass preserves the earlier source claim', () => {
    checkReclaimRace('attributes edit', true, 2);
  });
  test('a loose replacement ref during the second reclaim pass preserves the earlier source claim', () => {
    checkReclaimRace('loose replacement ref', true, 2);
  });
  test('a packed replacement ref before the final metadata snapshot preserves the earlier source claim', () => {
    checkReclaimRace('packed replacement ref', true);
  });

  test(
    'reclaim preserves a source claim if tracking executable changes is enabled during transfer',
    {
      skip: process.platform === 'win32'
    },
    () => {
      const repo = initRepo({ branch: 'agent/a' });
      const file = writeFile(repo, 'script.sh');
      seedCommit(repo);
      assert.equal(runHumanCmd('git', ['config', 'core.fileMode', 'false'], repo).status, 0);
      fs.chmodSync(path.join(repo, file), 0o755);
      const next = path.join(repo, 'next-worktree');
      assert.equal(runHumanCmd('git', ['worktree', 'add', '-b', 'agent/b', next], repo).status, 0);
      assert.equal(
        locksAt(repo, ['claim', '--branch', 'agent/a', file], {
          CODEX_THREAD_ID: 'closing',
          CLAUDE_CODE_SESSION_ID: ''
        }).status,
        0
      );
      fireSessionHook(repo, 'codex', {
        hook_event_name: 'SessionEnd',
        session_id: 'closing',
        reason: 'other'
      });
      assert.deepEqual(listedLocks(repo), []);

      const result = cp.spawnSync(
        'python3',
        [
          '-c',
          `
from pathlib import Path
import runpy, subprocess, sys
script, source, file = sys.argv[1:]
sys.argv = [script, 'claim', '--branch', 'agent/b', file]
main = runpy.run_path(script)['main']
original = main.__globals__['session_release_ready']
journal = Path(source) / '.git/agent-file-locks.pending.json'
def ready(root, name, entry, *, check_clean=False):
    allowed = original(root, name, entry, check_clean=check_clean)
    if allowed and journal.exists() and not check_clean:
        subprocess.check_call(['git', 'config', 'core.fileMode', 'true'], cwd=source)
    return allowed
main.__globals__['session_release_ready'] = ready
raise SystemExit(main())
`,
          LOCK_PY,
          repo,
          file
        ],
        { cwd: next, encoding: 'utf8', timeout: 5000 }
      );
      assert.equal(result.status, 1, result.error?.message || result.stderr);
      assert.deepEqual(listedLocks(next, '--branch', 'agent/a'), [file]);
      assert.deepEqual(listedLocks(next, '--branch', 'agent/b'), []);
    }
  );

  test('reclaim preserves a claim when a clean filter input can change during publication', () => {
    const repo = initRepo({ branch: 'agent/a' });
    const file = writeFile(repo, 'clean.txt');
    writeFile(repo, '.gitattributes', 'clean.txt filter=example\n');
    const filter = 'if test -f .git/filter-changed; then printf dirty; else cat; fi';
    assert.equal(runHumanCmd('git', ['config', 'filter.example.clean', filter], repo).status, 0);
    seedCommit(repo);
    assert.equal(
      locksAt(repo, ['claim', '--branch', 'agent/a', file], {
        CODEX_THREAD_ID: 'closing',
        CLAUDE_CODE_SESSION_ID: ''
      }).status,
      0
    );
    fireSessionHook(repo, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });

    const result = cp.spawnSync(
      'python3',
      [
        '-c',
        `
from pathlib import Path
import runpy, sys
script, file = sys.argv[1:]
sys.argv = [script, 'claim', '--branch', 'agent/b', file]
main = runpy.run_path(script)['main']
write_json = main.__globals__['write_json']
def publish(path, state):
    write_json(path, state)
    if path.suffix == '.generation':
        Path('.git/filter-changed').touch()
main.__globals__['write_json'] = publish
raise SystemExit(main())
`,
        LOCK_PY,
        file
      ],
      { cwd: repo, encoding: 'utf8', timeout: 5000 }
    );
    assert.equal(result.status, 1, result.error?.message || result.stderr);
    assert.deepEqual(listedLocks(repo, '--branch', 'agent/a'), [file]);
    assert.deepEqual(listedLocks(repo, '--branch', 'agent/b'), []);
  });

  test('reclaim preserves a claim when an index-only clean filter reads another staged file', () => {
    const repo = initRepo({ branch: 'agent/a' });
    const file = writeFile(repo, 'nested/clean.txt');
    writeFile(repo, 'nested/.gitattributes', 'clean.txt filter=example\n');
    const filter = 'if git cat-file -e :filter-input 2>/dev/null; then cat; else printf "x\\n"; fi';
    assert.equal(runHumanCmd('git', ['config', 'filter.example.clean', filter], repo).status, 0);
    seedCommit(repo);
    fs.unlinkSync(path.join(repo, 'nested/.gitattributes'));
    assert.equal(runHumanCmd('git', ['update-index', '--assume-unchanged', file], repo).status, 0);
    writeFile(repo, 'filter-input');
    assert.equal(runHumanCmd('git', ['add', 'filter-input'], repo).status, 0);
    writeFile(repo, file, 'dirty\n');
    assert.equal(
      locksAt(repo, ['claim', '--branch', 'agent/a', file], {
        CODEX_THREAD_ID: 'closing',
        CLAUDE_CODE_SESSION_ID: ''
      }).status,
      0
    );
    fireSessionHook(repo, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });
    const result = locksAt(repo, ['claim', '--branch', 'agent/b', file]);
    assert.equal(result.status, 1, result.error?.message || result.stderr || result.stdout);
    assert.deepEqual(listedLocks(repo, '--branch', 'agent/a'), [file]);
    assert.deepEqual(listedLocks(repo, '--branch', 'agent/b'), []);
  });

  test('reclaim transfers a clean claim after its owner exits with detached HEAD', () => {
    const repo = initRepo({ branch: 'agent/a' });
    const file = writeFile(repo, 'clean.txt');
    seedCommit(repo);
    assert.equal(
      locksAt(repo, ['claim', '--branch', 'agent/a', file], {
        CODEX_THREAD_ID: 'closing',
        CLAUDE_CODE_SESSION_ID: ''
      }).status,
      0
    );
    assert.equal(runHumanCmd('git', ['switch', '--detach'], repo).status, 0);
    fireSessionHook(repo, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });

    const result = locksAt(repo, ['claim', '--branch', 'agent/b', file]);
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.deepEqual(listedLocks(repo, '--branch', 'agent/b'), [file]);
  });

  function checkDestinationMove(phase) {
    const repo = initRepo({ branch: 'agent/a' });
    const file = writeFile(repo, 'clean.txt');
    seedCommit(repo);
    const next = path.join(repo, 'next-worktree');
    assert.equal(runHumanCmd('git', ['worktree', 'add', '-b', 'agent/b', next], repo).status, 0);
    assert.equal(
      locksAt(repo, ['claim', '--branch', 'agent/a', file], {
        CODEX_THREAD_ID: 'closing',
        CLAUDE_CODE_SESSION_ID: ''
      }).status,
      0
    );
    fireSessionHook(repo, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });
    assert.deepEqual(listedLocks(repo), []);

    const moved = path.join(repo, 'moved-worktree');
    const result = cp.spawnSync(
      'python3',
      [
        '-c',
        `
from pathlib import Path
import runpy, subprocess, sys
script, source, destination, moved, file, phase = sys.argv[1:]
sys.argv = [script, 'claim', '--branch', 'agent/b', file]
main = runpy.run_path(script)['main']
scope = main.__globals__
write_json = scope['write_json']
write_state = scope['write_state']
resolve = scope['claim_recovery_root']
recover = scope['recover_fenced_claim']
checks = 0
def move():
    subprocess.check_call(['git', 'worktree', 'move', destination, moved], cwd=source)
def publish(path, state):
    write_json(path, state)
    if phase == 'generation' and path.suffix == '.generation':
        move()
def fence(root, state):
    if phase == 'fence write' and root == Path(destination):
        move()
    write_state(root, state)
def lookup(repo, common, registration):
    global checks
    if phase == 'committed recovery':
        checks += 1
        if checks == 2:
            move()
    return resolve(repo, common, registration)
def recover_with_move(repo, journal, pending, committed, allow_pending, require_destination, validate_sources):
    if phase == 'source validation' and validate_sources is not None:
        validate = validate_sources
        def validate_sources():
            if not Path(moved).exists():
                move()
                registry = Path(destination) / '.omx/state/agent-file-locks.json'
                registry.parent.mkdir(parents=True)
                registry.write_text('{"locks":{"unrelated.txt":{"branch":"agent/other"}}}')
            validate()
    return recover(repo, journal, pending, committed, allow_pending, require_destination, validate_sources)
scope.update(write_json=publish, write_state=fence, claim_recovery_root=lookup,
             recover_fenced_claim=recover_with_move)
raise SystemExit(main())
`,
        LOCK_PY,
        repo,
        next,
        moved,
        file,
        phase
      ],
      { cwd: next, encoding: 'utf8', timeout: 5000 }
    );
    const committed = phase === 'committed recovery' || phase === 'source validation';
    assert.equal(
      result.status,
      committed ? 0 : 2,
      result.error?.message || result.stderr || result.stdout
    );
    if (phase === 'source validation') {
      assert.deepEqual(
        JSON.parse(fs.readFileSync(path.join(next, '.omx/state/agent-file-locks.json'), 'utf8')),
        { locks: { 'unrelated.txt': { branch: 'agent/other' } } }
      );
    } else {
      assert.equal(fs.existsSync(next), false);
    }
    assert.equal(fs.existsSync(path.join(repo, '.git/agent-file-locks.pending.cleanup')), false);
    const registry = '.omx/state/agent-file-locks.json';
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(repo, registry), 'utf8')).locks[file]?.branch,
      committed ? undefined : 'agent/a'
    );
    assert.equal(fs.existsSync(path.join(repo, '.git/agent-file-locks.pending.json')), false);
    assert.deepEqual(listedLocks(repo, '--branch', 'agent/b'), committed ? [file] : []);
  }
  for (const phase of ['generation', 'fence write', 'committed recovery', 'source validation']) {
    test(`reclaim handles a destination move during ${phase}`, () => checkDestinationMove(phase));
  }

  test('status detects a transfer completed between worktree registry reads', () => {
    const repo = initRepo({ branch: 'agent/a' });
    const file = writeFile(repo, 'clean.txt');
    seedCommit(repo);
    const next = path.join(repo, 'next-worktree');
    assert.equal(runHumanCmd('git', ['worktree', 'add', '-b', 'agent/b', next], repo).status, 0);
    assert.equal(
      locksAt(next, ['claim', '--branch', 'agent/b', file], {
        CODEX_THREAD_ID: 'closing',
        CLAUDE_CODE_SESSION_ID: ''
      }).status,
      0
    );
    fireSessionHook(next, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });

    const result = cp.spawnSync(
      'python3',
      [
        '-c',
        `
from pathlib import Path
import runpy, subprocess, sys
script, destination, source, file = sys.argv[1:]
sys.argv = [script, 'status']
main = runpy.run_path(script)['main']
scope = main.__globals__
load = scope['load_state']
scope['list_worktree_roots'] = lambda _: [Path(destination), Path(source)]
def load_and_transfer(root):
    state = load(root)
    if root == Path(destination):
        subprocess.run([sys.executable, script, 'claim', '--branch', 'agent/a', file],
                       cwd=destination, stdout=subprocess.DEVNULL, check=True)
    return state
scope['load_state'] = load_and_transfer
raise SystemExit(main())
`,
        LOCK_PY,
        repo,
        next,
        file
      ],
      {
        cwd: repo,
        encoding: 'utf8',
        timeout: 5000
      }
    );
    assert.equal(result.status, 2, result.error?.message || result.stdout || result.stderr);
    assert.match(result.stderr, /retry status/);
    assert.deepEqual(listedLocks(repo, '--branch', 'agent/a'), [file]);
  });

  test(
    'status keeps a released claim and its owner can refresh when core.fileMode exposes a dirty mode',
    {
      skip: process.platform === 'win32'
    },
    () => {
      const branch = 'agent/a';
      const repo = initRepo({ branch });
      const file = writeFile(repo, 'script.sh');
      seedCommit(repo);
      assert.equal(runHumanCmd('git', ['config', 'core.fileMode', 'false'], repo).status, 0);
      assert.equal(
        locksAt(repo, ['claim', '--branch', branch, file], {
          CODEX_THREAD_ID: 'closing',
          CLAUDE_CODE_SESSION_ID: ''
        }).status,
        0
      );
      fs.chmodSync(path.join(repo, file), 0o755);
      fireSessionHook(repo, 'codex', {
        hook_event_name: 'SessionEnd',
        session_id: 'closing',
        reason: 'other'
      });
      assert.deepEqual(listedLocks(repo), []);
      assert.equal(runHumanCmd('git', ['config', 'core.fileMode', 'true'], repo).status, 0);
      assert.equal(locksAt(repo, ['claim', '--branch', 'agent/b', file]).status, 1);
      assert.deepEqual(listedLocks(repo), [file]);
      const refreshed = locksAt(repo, ['claim', '--branch', branch, file]);
      assert.equal(refreshed.status, 0, refreshed.stderr);
      assert.equal(runHumanCmd('git', ['config', 'core.fileMode', 'false'], repo).status, 0);
      assert.deepEqual(listedLocks(repo), [file]);
    }
  );

  test('session end retains a timed-out claim and rechecks HEAD at publication', () => {
    const branch = 'agent/a';
    const repo = initRepo({ branch });
    const files = ['blocked.txt', 'changed.txt', 'clean.txt'];
    for (const file of files) writeFile(repo, file);
    seedCommit(repo);
    writeFile(repo, 'changed.txt', 'after\n');
    seedCommit(repo);
    assert.equal(
      locksAt(repo, ['claim', '--branch', branch, ...files], {
        CODEX_THREAD_ID: 'closing',
        CLAUDE_CODE_SESSION_ID: ''
      }).status,
      0
    );

    const result = cp.spawnSync(
      'python3',
      [
        '-c',
        `
from pathlib import Path
import json, runpy, subprocess, sys
scope = runpy.run_path(sys.argv[1])['cmd_session_end'].__globals__
run_git, replace = scope['run_git'], Path.replace
def git(args, cwd, **kw):
    if 'status' in args and args[-1] == 'blocked.txt':
        assert kw.get('timeout', 0) > 0
        raise subprocess.TimeoutExpired(['git', *args], kw['timeout'])
    return run_git(args, cwd, **kw)
def publish(src, dest):
    if src.name == 'agent-file-locks.json.tmp' and not Path('reset-once').exists():
        if json.loads(src.read_text())['locks']['changed.txt'].get('session_release'):
            Path('reset-once').touch()
            subprocess.run(['git', 'reset', '--soft', 'HEAD^'], check=True)
    return replace(src, dest)
scope['run_git'] = git
Path.replace = publish
scope['cmd_session_end']('codex', Path.cwd(), float('inf'))
`,
        LOCK_PY
      ],
      {
        cwd: repo,
        encoding: 'utf8',
        input: JSON.stringify({
          hook_event_name: 'SessionEnd',
          session_id: 'closing',
          reason: 'other'
        }),
        timeout: 5000
      }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /blocked\.txt.*timed out/);
    assert.deepEqual(listedLocks(repo), files.slice(0, 2));
  });

  test('session end bounds the final common-directory check in a sibling worktree', () => {
    const repo = initRepo({ branch: 'main' });
    const file = writeFile(repo, 'clean.txt');
    seedCommit(repo);
    const sibling = path.join(repo, 'sibling');
    assert.equal(runHumanCmd('git', ['worktree', 'add', '-b', 'agent/a', sibling], repo).status, 0);
    assert.equal(
      locksAt(sibling, ['claim', '--branch', 'agent/a', file], {
        CODEX_THREAD_ID: 'closing'
      }).status,
      0
    );
    const result = cp.spawnSync(
      'python3',
      [
        '-c',
        `
from pathlib import Path
import runpy, subprocess, sys
scope = runpy.run_path(sys.argv[1])['cmd_session_end'].__globals__
run_git = scope['run_git']
def git(args, cwd, **kw):
    if args == ['rev-parse', '--git-common-dir'] and cwd == Path(sys.argv[2]):
        assert kw.get('timeout', 0) > 0
        raise subprocess.TimeoutExpired(['git', *args], kw['timeout'])
    return run_git(args, cwd, **kw)
scope['run_git'] = git
scope['cmd_session_end']('codex', Path.cwd(), float('inf'))
`,
        LOCK_PY,
        sibling
      ],
      {
        cwd: repo,
        encoding: 'utf8',
        input: JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 'closing', reason: 'other' }),
        timeout: 5000
      }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /clean\.txt.*timed out/);
    assert.deepEqual(listedLocks(sibling), [file]);
    const claim = locksAt(repo, ['claim', '--branch', 'main', 'unrelated.txt'], {}, 2000);
    assert.equal(claim.status, 0, claim.stderr);
  });

  test('plain claims scan the registries once and reject a competing worktree owner', () => {
    const repo = initRepo({ branch: 'agent/a' });
    const file = writeFile(repo, 'owned.txt');
    seedCommit(repo);
    const next = path.join(repo, 'next-worktree');
    assert.equal(runHumanCmd('git', ['worktree', 'add', '-b', 'agent/b', next], repo).status, 0);
    const run = (cwd, branch) =>
      cp.spawnSync(
        'python3',
        [
          '-c',
          `
import runpy, sys
script, branch, file = sys.argv[1:]
sys.argv = [script, 'claim', '--branch', branch, file]
main = runpy.run_path(script)['main']
load = main.__globals__['load_all_locks']
scans = []
def counted(root):
    scans.append(root)
    return load(root)
main.__globals__['load_all_locks'] = counted
result = main()
assert len(scans) == 1, scans
raise SystemExit(result)
`,
          LOCK_PY,
          branch,
          file
        ],
        { cwd, encoding: 'utf8', timeout: 5000 }
      );
    const first = run(repo, 'agent/a');
    assert.equal(first.status, 0, first.stderr);
    const competing = run(next, 'agent/b');
    assert.equal(competing.status, 1, competing.stderr);
    assert.deepEqual(listedLocks(next, '--branch', 'agent/a'), [file]);
    assert.deepEqual(listedLocks(next, '--branch', 'agent/b'), []);
  });

  test(
    'session end exits at its deadline with the cross-worktree lock held, then releases only eligible claims',
    { timeout: 10000 },
    async (t) => {
      const branch = 'agent/a';
      const repo = initRepo({ branch });
      const next = path.join(repo, 'next-worktree');
      const files = ['changed.txt', 'dirty.txt', 'pending.txt', 'resumed.txt', 'zz-clean.txt'];
      for (const file of files) writeFile(repo, file);
      seedCommit(repo);
      const worktree = runHumanCmd('git', ['worktree', 'add', '-q', '-b', 'agent/b', next], repo);
      assert.equal(worktree.status, 0, worktree.stderr);
      const claim = locksAt(repo, ['claim', '--branch', branch, ...files], {
        CODEX_THREAD_ID: 'closing',
        CLAUDE_CODE_SESSION_ID: ''
      });
      assert.equal(claim.status, 0, claim.stderr);
      const pending = locksAt(next, ['handoff-request', 'pending.txt']);
      assert.equal(pending.status, 0, pending.stderr);
      writeFile(repo, 'dirty.txt', 'unstaged\n');

      const fakeBin = path.join(repo, 'fake-bin');
      fs.mkdirSync(fakeBin);
      fs.writeFileSync(
        path.join(fakeBin, 'git'),
        `#!/bin/sh
PATH="$GUARDEX_TEST_REAL_PATH" git "$@"
result=$?
case " $* " in
  *" status "*" -- changed.txt ") printf 'edited after status\\n' > changed.txt ;;
esac
exit "$result"
`,
        { mode: 0o755 }
      );

      const mutexPath = path.join(repo, '.git/agent-file-locks.lock');
      const holder = cp.spawn('python3', [
        '-c',
        "import fcntl,sys; f=open(sys.argv[1],'a+'); fcntl.flock(f,fcntl.LOCK_EX); print('ready',flush=True); sys.stdin.read()",
        mutexPath
      ]);
      t.after(() => holder.kill());
      const holderExit = once(holder, 'exit');
      assert.equal(String((await once(holder.stdout, 'data'))[0]).trim(), 'ready');

      const registry = path.join(repo, '.omx/state/agent-file-locks.json');
      const stderrPath = path.join(repo, '.git', 'session-end-hook.stderr');
      const stderrFd = fs.openSync(stderrPath, 'w');
      t.after(() => fs.closeSync(stderrFd));
      const hook = cp.spawn(process.execPath, [cliPath, 'locks', 'session-end', 'codex'], {
        cwd: next,
        env: {
          ...process.env,
          GUARDEX_ON: '1',
          GUARDEX_SHARED_STATE: '',
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
          GUARDEX_TEST_REAL_PATH: process.env.PATH
        },
        stdio: ['pipe', 'ignore', stderrFd],
        timeout: 5000
      });
      hook.stdin.end(
        JSON.stringify({
          cwd: next,
          hook_event_name: 'SessionEnd',
          session_id: 'closing',
          reason: 'other'
        })
      );
      const exit = await once(hook, 'exit');
      // The CLI reports its deadline and exits before we unblock the worker.
      const stderr = fs.readFileSync(stderrPath, 'utf8');
      assert.deepEqual(exit, [0, null], stderr);
      assert.equal(holder.exitCode, null, 'the hook returned before the mutex owner released it');
      assert.equal(holder.signalCode, null);
      const mutexProbe = cp.spawnSync(
        'python3',
        [
          '-c',
          `
import fcntl, sys
with open(sys.argv[1]) as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit(73)
`,
          mutexPath
        ],
        { encoding: 'utf8' }
      );
      assert.equal(
        mutexProbe.status,
        73,
        mutexProbe.stderr || 'cross-worktree lock must still be held after CLI exit'
      );
      const readRegistry = () => JSON.parse(fs.readFileSync(registry, 'utf8'));
      assert.deepEqual(Object.keys(readRegistry().locks).sort(), files);
      assert.ok(Object.values(readRegistry().locks).every((entry) => !entry.session_release));
      assert.match(stderr, /Session-end cleanup is still running/);
      // Refresh a claim after the close hook starts.
      const renewed = readRegistry();
      renewed.locks['resumed.txt'].claimed_at = new Date().toISOString();
      fs.writeFileSync(registry, JSON.stringify(renewed));
      holder.stdin.end();
      assert.deepEqual(await holderExit, [0, null]);
      const until = Date.now() + 2000;
      // The last claim's release proves cleanup completed.
      while (!readRegistry().locks['zz-clean.txt'].session_release && Date.now() < until)
        await delay(25);
      const { 'zz-clean.txt': clean, ...held } = readRegistry().locks;
      assert.ok(clean.session_release);
      const { 'zz-clean.txt': originalClean, ...expectedHeld } = renewed.locks;
      assert.deepEqual(clean, { ...originalClean, session_release: clean.session_release });
      assert.deepEqual(held, expectedHeld);
      assert.equal(
        fs.readFileSync(path.join(repo, 'changed.txt'), 'utf8'),
        'edited after status\n'
      );
      // Dirty and pending claims stay active.
      assert.deepEqual(listedLocks(repo), [
        'changed.txt',
        'dirty.txt',
        'pending.txt',
        'resumed.txt'
      ]);
      const acquired = locksAt(next, ['claim', '--branch', 'agent/b', 'zz-clean.txt']);
      assert.equal(acquired.status, 0, acquired.stderr);
      assert.deepEqual(readRegistry().locks, expectedHeld);
      assert.deepEqual(listedLocks(next, '--branch', 'agent/b'), ['zz-clean.txt']);
    }
  );

  test('claim ignores a lock whose deleted lane pane has moved to another branch', () => {
    const repoDir = makeRepo();
    writeFile(repoDir, '.vscode/settings.json');
    const stateDir = path.join(repoDir, '.omx', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'agent-file-locks.json'),
      `${JSON.stringify(
        {
          locks: {
            '.vscode/settings.json': {
              branch: 'agent/codex/deleted-lane',
              claimed_at: '2026-06-05T12:00:00+00:00',
              allow_delete: false,
              agent: 'codex',
              pane: '%22'
            }
          }
        },
        null,
        2
      )}\n`
    );
    const fakeBin = path.join(repoDir, 'fake-bin');
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(path.join(fakeBin, 'tmux'), `#!/bin/sh\nprintf '%s\\n' '${repoDir}'\n`, {
      mode: 0o755
    });

    const currentBranch = runHumanCmd('git', ['branch', '--show-current'], repoDir).stdout.trim();
    const claim = locksAt(repoDir, ['claim', '--branch', currentBranch, '.vscode/settings.json'], {
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`
    });

    assert.equal(claim.status, 0, claim.stderr || claim.stdout);
    const locks = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'agent-file-locks.json'), 'utf8')
    ).locks;
    assert.equal(locks['.vscode/settings.json'].branch, currentBranch);
  });

  test('claim keeps blocking when the recorded branch still exists', () => {
    const repoDir = makeRepo();
    writeFile(repoDir, 'shared.txt');
    const liveBranch = 'agent/codex/live-lane';
    assert.equal(runHumanCmd('git', ['branch', liveBranch], repoDir).status, 0);
    const stateDir = path.join(repoDir, '.omx', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'agent-file-locks.json'),
      `${JSON.stringify(
        {
          locks: {
            'shared.txt': {
              branch: liveBranch,
              claimed_at: '2026-06-05T12:00:00+00:00',
              allow_delete: false,
              agent: 'codex',
              pane: '%22'
            }
          }
        },
        null,
        2
      )}\n`
    );
    const fakeBin = path.join(repoDir, 'fake-bin');
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(path.join(fakeBin, 'tmux'), `#!/bin/sh\nprintf '%s\\n' '${repoDir}'\n`, {
      mode: 0o755
    });
    const currentBranch = runHumanCmd('git', ['branch', '--show-current'], repoDir).stdout.trim();

    const claim = locksAt(repoDir, ['claim', '--branch', currentBranch, 'shared.txt'], {
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`
    });

    assert.equal(
      claim.status,
      1,
      'an existing branch remains authoritative even if its pane moved'
    );
    assert.match(claim.stderr, new RegExp(liveBranch.replaceAll('/', '\\/')));
  });

  test('claim fails closed when the pane branch cannot be inspected', () => {
    const repoDir = makeRepo();
    writeFile(repoDir, 'shared.txt');
    const stateDir = path.join(repoDir, '.omx', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'agent-file-locks.json'),
      `${JSON.stringify(
        {
          locks: {
            'shared.txt': {
              branch: 'agent/codex/unresolved-lane',
              claimed_at: '2026-06-05T12:00:00+00:00',
              allow_delete: false,
              agent: 'codex',
              pane: '%22'
            }
          }
        },
        null,
        2
      )}\n`
    );
    const fakeBin = path.join(repoDir, 'fake-bin');
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(path.join(fakeBin, 'tmux'), `#!/bin/sh\nprintf '%s\\n' '${repoDir}'\n`, {
      mode: 0o755
    });
    fs.writeFileSync(
      path.join(fakeBin, 'git'),
      `#!/bin/sh\nif [ "$1" = rev-parse ] && [ "$2" = --abbrev-ref ]; then exit 1; fi\nexec /usr/bin/git "$@"\n`,
      { mode: 0o755 }
    );
    const currentBranch = runHumanCmd('git', ['branch', '--show-current'], repoDir).stdout.trim();

    const claim = locksAt(repoDir, ['claim', '--branch', currentBranch, 'shared.txt'], {
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`
    });

    assert.equal(claim.status, 1, 'uncertain Git state must preserve the existing lock');
    assert.match(claim.stderr, /agent\/codex\/unresolved-lane/);
  });

  test('claim fails closed when tmux cannot inspect the recorded pane', () => {
    const repoDir = makeRepo();
    writeFile(repoDir, 'shared.txt');
    const stateDir = path.join(repoDir, '.omx', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'agent-file-locks.json'),
      `${JSON.stringify(
        {
          locks: {
            'shared.txt': {
              branch: 'agent/codex/unresolved-lane',
              claimed_at: '2026-06-05T12:00:00+00:00',
              allow_delete: false,
              agent: 'codex',
              pane: '%22'
            }
          }
        },
        null,
        2
      )}\n`
    );
    const fakeBin = path.join(repoDir, 'fake-bin');
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(path.join(fakeBin, 'tmux'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const currentBranch = runHumanCmd('git', ['branch', '--show-current'], repoDir).stdout.trim();

    const claim = locksAt(repoDir, ['claim', '--branch', currentBranch, 'shared.txt'], {
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`
    });

    assert.equal(claim.status, 1, 'unknown tmux state must preserve the existing lock');
    assert.match(claim.stderr, /agent\/codex\/unresolved-lane/);
  });

  test('a claim in one worktree blocks a claim AND a commit of the same file from a sibling worktree', () => {
    const repoDir = makeRepo(); // wt1
    writeFile(repoDir, 'shared.txt');
    const wt2 = path.join(repoDir, '..', 'wt2');
    assert.equal(
      runHumanCmd('git', ['worktree', 'add', '-q', '-b', 'agent/two/lane', wt2], repoDir).status,
      0,
      'git worktree add must succeed'
    );

    // wt2 (agent/two/lane) claims shared.txt.
    const c2 = locksAt(wt2, ['claim', '--branch', 'agent/two/lane', 'shared.txt'], {
      TMUX_PANE: '%42'
    });
    assert.equal(c2.status, 0, c2.stderr || c2.stdout);

    // wt1 (agent/one/lane) tries to claim the SAME repo-relative file -> blocked
    // by the sibling worktree's claim (cross-worktree enforcement).
    const c1 = locksAt(repoDir, ['claim', '--branch', 'agent/one/lane', 'shared.txt']);
    assert.equal(
      c1.status,
      1,
      `cross-worktree claim must conflict: ${c1.status} ${c1.stdout}${c1.stderr}`
    );
    assert.match(c1.stderr, /agent\/two\/lane/, 'names the sibling owner');
    assert.match(c1.stderr, /pane %42/, 'names the locking pane immediately');
    assert.match(
      c1.stderr,
      new RegExp(wt2.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      'names the owner worktree'
    );

    // wt1 stages shared.txt and validates -> blocked (foreign owner in wt2).
    assert.equal(runHumanCmd('git', ['add', 'shared.txt'], repoDir).status, 0);
    const v1 = locksAt(repoDir, ['validate', '--branch', 'agent/one/lane', '--staged']);
    assert.equal(v1.status, 1, `cross-worktree validate must block the commit: ${v1.stderr}`);
    assert.match(v1.stderr, /another owner/);
  });

  test('claims in a submodule under a LINKED worktree are visible to validate (gitdir-root quirk)', () => {
    // A submodule checked out inside a linked worktree reports its gitdir
    // (<parent>/.git/worktrees/<wt>/modules/<sub>) as the worktree path in
    // `git worktree list`, so load_all_locks used to miss the REAL working
    // tree's lock file — validate rejected claims it had just recorded.
    const subSrc = makeRepo();
    const parent = makeRepo();
    assert.equal(
      runHumanCmd(
        'git',
        ['-c', 'protocol.file.allow=always', 'submodule', 'add', subSrc, 'sub'],
        parent
      ).status,
      0,
      'submodule add must succeed'
    );
    assert.equal(runHumanCmd('git', ['commit', '-m', 'add submodule'], parent).status, 0);

    const wtSub = path.join(parent, '..', 'wt-sub');
    assert.equal(
      runHumanCmd('git', ['worktree', 'add', '-q', '-b', 'agent/sub/lane', wtSub], parent).status,
      0
    );
    assert.equal(
      runHumanCmd(
        'git',
        ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'],
        wtSub
      ).status,
      0,
      'submodule init inside the linked worktree must succeed'
    );

    const subWt = path.join(wtSub, 'sub');
    writeFile(subWt, 'sub-file.txt');
    assert.equal(locksAt(subWt, ['claim', '--branch', 'agent/sub/lane', 'sub-file.txt']).status, 0);

    const v = locksAt(subWt, ['validate', '--branch', 'agent/sub/lane', 'sub-file.txt']);
    assert.equal(v.status, 0, `validate must see the claim it just wrote: ${v.stderr}`);

    const branch = 'agent/sub/lane';
    const file = 'package.json';
    const original = locksAt(
      subWt,
      ['claim', '--branch', branch, '--agent', 'original', file],
      { CODEX_THREAD_ID: 'closing', CLAUDE_CODE_SESSION_ID: '' }
    );
    assert.equal(original.status, 0, original.stderr);
    fireSessionHook(subWt, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'closing',
      reason: 'other'
    });
    const competitor = locksAt(subWt, ['claim', '--branch', branch, '--agent', 'competitor', file]);
    assert.equal(competitor.status, 0, competitor.stderr);
  });

  test('release from ANY worktree frees a sibling claim, and the conflict names the command', () => {
    // A claim lives in the lock file of the worktree that made it. release used
    // to read only the caller's file, so taking a lock over from your own
    // worktree printed "Released 0" and the claim kept blocking.
    const repoDir = makeRepo();
    writeFile(repoDir, 'handover.txt');
    const wt2 = path.join(repoDir, '..', 'wt2-release');
    assert.equal(
      runHumanCmd('git', ['worktree', 'add', '-q', '-b', 'agent/two/lane', wt2], repoDir).status,
      0
    );
    assert.equal(locksAt(wt2, ['claim', '--branch', 'agent/two/lane', 'handover.txt']).status, 0);

    const gh = path.join(repoDir, 'mock-gh');
    fs.writeFileSync(
      gh,
      '#!/bin/sh\n' +
        `echo '[{"headRefName":"agent/two/lane","url":"https://github.com/test/repo/pull/1577","isCrossRepository":false}]'\n`,
      { mode: 0o755 }
    );
    assert.equal(
      runHumanCmd('git', ['remote', 'add', 'origin', 'https://github.com/test/repo.git'], repoDir)
        .status,
      0
    );
    const blocked = locksAt(repoDir, ['claim', '--branch', 'agent/one/lane', 'handover.txt'], {
      GUARDEX_GH_BIN: gh
    });
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /gx locks handoff-request -- handover\.txt/);
    assert.match(blocked.stderr, /PR https:\/\/github\.com\/test\/repo\/pull\/1577/);

    const released = locksAt(repoDir, ['release', '--branch', 'agent/two/lane', 'handover.txt']);
    assert.equal(released.status, 0, released.stderr);
    assert.match(released.stdout, /Released 1 file\(s\) for agent\/two\/lane/);
    assert.match(released.stdout, /from worktree .*wt2-release/);

    assert.equal(
      locksAt(repoDir, ['claim', '--branch', 'agent/one/lane', 'handover.txt']).status,
      0,
      'the file is claimable once its owner lock is released'
    );
    // Releasing a branch that owns nothing anywhere stays a harmless no-op.
    const none = locksAt(repoDir, ['release', '--branch', 'agent/none/lane', 'handover.txt']);
    assert.equal(none.status, 0);
    assert.match(none.stdout, /Released 0 file\(s\)/);
  });

  test('only the owner can approve a handoff to an updated sibling lane', () => {
    const repo = makeRepo();
    const owner = path.join(repo, 'owner-worktree');
    const next = path.join(repo, 'next-worktree');
    const file = 'handover.txt';
    const a = { GUARDEX_AGENT_ID: 'alice', CODEX_THREAD_ID: 'owner-session' };
    const b = { GUARDEX_AGENT_ID: 'bob' };
    const git = (cwd, ...args) => {
      const result = runHumanCmd('git', args, cwd);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git(repo, 'worktree', 'add', '-q', '-b', 'agent/a', owner);
    git(repo, 'worktree', 'add', '-q', '-b', 'agent/b', next);
    assert.equal(locksAt(owner, ['claim', '--branch', 'agent/a', file], a).status, 0);
    assert.equal(locksAt(owner, ['allow-delete', '--branch', 'agent/a', file], a).status, 0);
    const pending = runLockTool(['handoff-request', '--', file], next, b);
    assert.equal(pending.status, 0, pending.stderr);
    const id = pending.stdout.match(/\b[0-9a-f]{32}\b/)[0];
    assert.match(pending.stdout, /GUARDEX_AGENT_ID=alice gx locks handoff-approve/);
    const receipt = path.join(repo, '.git', 'agent-file-lock-handoffs', `${id}.json`);
    const pendingReceipt = fs.readFileSync(receipt, 'utf8');
    assert.match(
      locksAt(next, ['handoff-request', file], b).stdout,
      new RegExp(`${id} is already pending`)
    );
    assert.equal(locksAt(owner, ['claim', '--branch', 'agent/a', 'unused.txt'], a).status, 0);
    fireSessionHook(repo, 'codex', {
      hook_event_name: 'SessionEnd',
      session_id: 'owner-session',
      reason: 'other'
    });
    const surviving = JSON.parse(
      fs.readFileSync(path.join(owner, '.omx/state/agent-file-locks.json'), 'utf8')
    );
    assert.deepEqual(listedLocks(owner), [file]);
    assert.equal(
      surviving.locks[file].session_release,
      undefined,
      'pending handoff must not become reclaimable'
    );
    assert.equal(fs.readFileSync(receipt, 'utf8'), pendingReceipt);
    const mine = (cwd, env) =>
      JSON.parse(locksAt(cwd, ['handoffs', '--mine', '--json'], env).stdout);
    const expected = { id, file, requester: 'agent/b as bob', acknowledged: false };
    const inbox = (sessionId) => {
      const result = cp.spawnSync(
        process.execPath,
        [
          '-e',
          `
        const { runInboxCommand } = require(${JSON.stringify(require.resolve('../package/gitguardex/src/agents/message'))});
        const id = process.argv[1];
        const worktree = process.cwd();
        process.stdout.write(runInboxCommand(worktree, { sessionId: id, json: true }, {
          listAgentSessions: () => [{ id, worktreePath: worktree, status: 'active' }],
          verifySourceCaller: () => ({ ok: true })
        }).stdout);
      `,
          sessionId
        ],
        { cwd: owner, encoding: 'utf8', env: { ...process.env, ...a } }
      );
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout).lockHandoffs;
    };
    assert.deepEqual(mine(owner, a), [expected]);
    assert.deepEqual(inbox('before-restart'), [expected]);
    assert.deepEqual(mine(next, b), []);
    assert.deepEqual(mine(owner, b), []);
    assert.notEqual(
      runLockTool(['handoffs', '--min', '--json', '--target', owner], next, a).status,
      0
    );
    const unreadable = path.join(path.dirname(receipt), `${'0'.repeat(32)}.json`);
    fs.writeFileSync(unreadable, '{');
    assert.deepEqual(inbox('one-unreadable-record'), [expected]);
    fs.unlinkSync(unreadable);
    assert.equal(locksAt(next, ['handoff-ack', id], b).status, 2);
    assert.notEqual(runLockTool(['handoff-ack', id, '--target', owner], next, a).status, 0);
    assert.equal(locksAt(owner, ['handoff-ack', id], a).status, 0);
    assert.equal(locksAt(owner, ['handoff-ack', id], a).status, 0);
    assert.deepEqual(mine(owner, a), [{ ...expected, acknowledged: true }]);
    assert.deepEqual(inbox('after-restart'), [{ ...expected, acknowledged: true }]);
    assert.match(locksAt(owner, ['handoffs'], a).stdout, /agent\/b.*bob/);
    assert.equal(locksAt(next, ['handoff-approve', id], b).status, 2);
    assert.equal(locksAt(owner, ['handoff-approve', id], b).status, 2);
    assert.notEqual(runLockTool(['handoff-approve', id, '--target', owner], next, a).status, 0);
    assert.match(
      runLockTool(['handoffs'], next, { GUARDEX_SHARED_STATE: 'git' }).stderr,
      /only supported for local worktrees/
    );
    assert.equal(locksAt(next, ['claim', '--branch', 'agent/b', file], b).status, 1);

    fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), `\n${file}\n`);
    writeFile(owner, file, "the owner's changes\n");
    assert.match(locksAt(owner, ['handoff-approve', id], a).stderr, /uncommitted/);
    git(owner, 'add', '-f', file);
    git(owner, 'commit', '--no-verify', '-m', 'Owner edits');
    const commit = git(owner, 'rev-parse', 'HEAD');
    assert.match(locksAt(owner, ['handoff-approve', id], a).stderr, /does not contain/);
    git(next, 'merge', '--ff-only', 'agent/a');
    git(owner, 'update-index', '--assume-unchanged', file);
    fs.appendFileSync(path.join(owner, file), 'hidden owner changes\n');
    assert.match(locksAt(owner, ['handoff-approve', id], a).stderr, /assume-unchanged/);
    git(owner, 'update-index', '--no-assume-unchanged', file);
    writeFile(owner, file, "the owner's changes\n");
    const sourceRegistry = path.join(owner, '.omx', 'state', 'agent-file-locks.json');
    const originalClaim = fs.readFileSync(sourceRegistry, 'utf8');
    const approved = locksAt(owner, ['handoff-approve', id, '--check', 'npm test'], a);
    assert.equal(approved.status, 0, approved.stderr);
    // Interrupt after writing the recipient lock, but before releasing the source.
    fs.writeFileSync(sourceRegistry, originalClaim);
    fs.writeFileSync(receipt, pendingReceipt);
    const recipientRegistry = path.join(next, '.omx', 'state', 'agent-file-locks.json');
    const preparedClaim = fs.readFileSync(recipientRegistry, 'utf8');
    const amendedClaim = JSON.parse(originalClaim);
    amendedClaim.locks[file].allow_delete = false;
    fs.writeFileSync(sourceRegistry, JSON.stringify(amendedClaim));
    assert.match(locksAt(next, ['handoffs'], b).stdout, /stale \(owner lock changed\)/);
    assert.equal(locksAt(next, ['release', '--branch', 'agent/b', file], b).status, 0);
    assert.equal(fs.readFileSync(receipt, 'utf8'), pendingReceipt);
    fs.writeFileSync(sourceRegistry, originalClaim);
    fs.writeFileSync(recipientRegistry, preparedClaim);
    git(
      owner,
      'commit',
      '--no-verify',
      '--allow-empty',
      '-m',
      'Unrelated commit after interruption'
    );
    const resumed = locksAt(owner, ['handoff-approve', id], a);
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.match(locksAt(next, ['handoffs'], b).stdout, new RegExp(commit));
    assert.deepEqual(mine(owner, a), []);
    assert.match(locksAt(next, ['handoffs'], b).stdout, /npm test/);
    assert.equal(locksAt(owner, ['claim', '--branch', 'agent/a', file], a).status, 1);
    assert.equal(locksAt(next, ['validate', '--branch', 'agent/b', file], b).status, 0);
    assert.match(locksAt(owner, ['handoff-approve', id], a).stdout, /was already approved/);
    fs.unlinkSync(path.join(next, file));
    git(next, 'add', '-u', '--', file);
    assert.match(
      locksAt(next, ['validate', '--branch', 'agent/b', '--staged'], b).stderr,
      /allow-delete/
    );
    // Simulate interruption after the lock moved but before recording the receipt.
    fs.writeFileSync(receipt, pendingReceipt);
    assert.equal(locksAt(next, ['release', '--branch', 'agent/b', file], b).status, 0);
    assert.match(locksAt(next, ['handoffs'], b).stdout, new RegExp(`approved at ${commit}`));
    assert.match(locksAt(next, ['handoffs'], b).stdout, /npm test/);

    const obsolete = 'obsolete.txt';
    assert.equal(locksAt(owner, ['claim', '--branch', 'agent/a', obsolete], a).status, 0);
    assert.equal(locksAt(next, ['handoff-request', obsolete], b).status, 0);
    assert.equal(locksAt(owner, ['release', '--branch', 'agent/a', obsolete], a).status, 0);
    assert.match(
      locksAt(next, ['handoffs'], b).stdout,
      /stale \(owner lock changed\): obsolete\.txt/
    );
  });

  test('a lane can still claim + commit a file no other worktree owns', () => {
    const repoDir = makeRepo();
    writeFile(repoDir, 'mine.txt');
    const wt2 = path.join(repoDir, '..', 'wt2b');
    assert.equal(
      runHumanCmd('git', ['worktree', 'add', '-q', '-b', 'agent/two/lane', wt2], repoDir).status,
      0
    );

    // wt2 claims a DIFFERENT file; wt1's own file stays free.
    writeFile(wt2, 'theirs.txt');
    assert.equal(locksAt(wt2, ['claim', '--branch', 'agent/two/lane', 'theirs.txt']).status, 0);

    assert.equal(
      locksAt(repoDir, ['claim', '--branch', 'agent/one/lane', 'mine.txt']).status,
      0,
      'own claim succeeds'
    );
    assert.equal(runHumanCmd('git', ['add', 'mine.txt'], repoDir).status, 0);
    const v = locksAt(repoDir, ['validate', '--branch', 'agent/one/lane', '--staged']);
    assert.equal(v.status, 0, `committing one's own claim must pass: ${v.stderr}`);
  });

  test('a corrupt sibling lock registry fails closed instead of ignoring claims', () => {
    const repoDir = makeRepo();
    writeFile(repoDir, 'shared.txt');
    const wt2 = path.join(repoDir, '..', 'wt-corrupt-locks');
    assert.equal(
      runHumanCmd('git', ['worktree', 'add', '-q', '-b', 'agent/corrupt/lane', wt2], repoDir)
        .status,
      0
    );

    const siblingRegistry = path.join(wt2, '.omx', 'state', 'agent-file-locks.json');
    fs.mkdirSync(path.dirname(siblingRegistry), { recursive: true });
    fs.writeFileSync(siblingRegistry, '{not valid json\n', 'utf8');

    const result = locksAt(repoDir, ['claim', '--branch', 'agent/one/lane', 'shared.txt']);

    assert.equal(result.status, 2, result.stderr || result.stdout);
    assert.match(result.stderr, /cannot safely inspect sibling lock registry/i);
    assert.equal(
      fs.existsSync(path.join(repoDir, '.omx', 'state', 'agent-file-locks.json')),
      false,
      'a degraded claim must not write a local ownership record'
    );
  });
});

function claimAsync(cwd, branch, file, agent, env = {}) {
  const args = ['claim', '--branch', branch];
  if (agent) args.push('--agent', agent);
  args.push(file);
  return new Promise((resolve) => {
    const child = cp.spawn('python3', [LOCK_PY, ...args], {
      cwd,
      env: { ...process.env, ...env }
    });
    let err = '';
    child.stderr.on('data', (d) => {
      err += d;
    });
    child.on('close', (code) => resolve({ code, err }));
  });
}

function readLocks(repoDir) {
  const lockPath = path.join(repoDir, '.omx', 'state', 'agent-file-locks.json');
  return JSON.parse(fs.readFileSync(lockPath, 'utf8')).locks || {};
}

// --- Bug-fix regression tests (bugs 1, 3) ---

defineSpawnSuite('agent-file-locks fenced-recovery regressions', () => {
  // Helpers shared by the tests below.
  function fencedJournal({ transferId, file, destReg, sourceEntry, destAfterEntry, extra = {} }) {
    return {
      barrier_id: transferId,
      paths: [file],
      fences: [
        // destination fence: before={} (held nothing before transfer)
        [destReg, {}, [file], { [file]: destAfterEntry }],
        // anchor/source fence: before={file: original claim}
        [null, { [file]: sourceEntry }, [file], {}]
      ],
      destination: destReg,
      ...extra
    };
  }

  function destRegistration(repo, name) {
    const gitDir = path.join(repo, '.git');
    const destGitDir = path.join(gitDir, 'worktrees', name);
    const { dev, ino } = fs.statSync(destGitDir);
    return { git_dir: `worktrees/${name}`, id: [dev, ino] };
  }

  function writeBarrierToRegistry(registry, file, barrier) {
    const state = JSON.parse(fs.readFileSync(registry, 'utf8'));
    state.locks[file] = barrier;
    fs.writeFileSync(registry, JSON.stringify(state));
  }

  // Bug 1a: removed-destination with EMPTY before-state must NOT block recovery.
  test(
    'removed destination with empty before-state does not block fenced transfer recovery',
    { skip: process.platform === 'win32' },
    () => {
      const branch = 'agent/a';
      const repo = initRepo({ branch });
      const file = writeFile(repo, 'tracked.txt');
      seedCommit(repo);
      const dest = path.join(repo, 'dest-wt');
      assert.equal(runHumanCmd('git', ['worktree', 'add', '-b', 'agent/b', dest], repo).status, 0);

      // Claim the file so the registry has a real entry.
      assert.equal(
        locksAt(repo, ['claim', '--branch', branch, file], {
          CODEX_THREAD_ID: 'tid-b1a',
          CLAUDE_CODE_SESSION_ID: ''
        }).status,
        0
      );
      const registry = path.join(repo, '.omx/state/agent-file-locks.json');
      const sourceSnapshot = JSON.parse(fs.readFileSync(registry, 'utf8'));
      const sourceEntry = sourceSnapshot.locks[file];
      assert.ok(sourceEntry, 'claim was recorded');

      const destReg = destRegistration(repo, 'dest-wt');
      const transferId = 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1';
      const barrier = {
        branch: '', claimed_at: '', allow_delete: false,
        agent: `guardex-transfer-${transferId}`, pane: ''
      };
      const destAfterEntry = { ...sourceEntry, branch: 'agent/b' };

      // Simulate mid-transfer: source registry has barrier.
      writeBarrierToRegistry(registry, file, barrier);

      // Destination registry shows the barrier installed there too.
      const destRegistryPath = path.join(dest, '.omx/state/agent-file-locks.json');
      fs.mkdirSync(path.dirname(destRegistryPath), { recursive: true });
      fs.writeFileSync(destRegistryPath, JSON.stringify({ locks: { [file]: barrier } }));

      // Write a non-committed fenced journal (no .cleanup → committed=False).
      const journal = path.join(repo, '.git/agent-file-locks.pending.json');
      fs.writeFileSync(journal, JSON.stringify(fencedJournal({
        transferId, file, destReg, sourceEntry, destAfterEntry
      })));

      // Remove the destination CHECKOUT but leave the git registration in place
      // so that claim_recovery_root raises ClaimWorktreeUnavailable.
      fs.rmSync(dest, { recursive: true, force: true });
      assert.ok(
        fs.existsSync(path.join(repo, '.git/worktrees/dest-wt')),
        'git registration still present after checkout removal'
      );

      // Recovery must succeed: destination before-state is empty, skip it, rollback source.
      const recovered = locksAt(repo, ['validate', '--branch', branch, file]);
      assert.equal(recovered.status, 0, `recovery failed: ${recovered.stderr}`);
      assert.equal(fs.existsSync(journal), false, 'journal cleaned up after recovery');
      const afterLocks = JSON.parse(fs.readFileSync(registry, 'utf8')).locks;
      assert.ok(afterLocks[file], 'source claim was restored by rollback');
      assert.equal(afterLocks[file].branch, branch, 'claim is on the source branch');
    }
  );

  // Bug 1b: removed-destination with NON-EMPTY before-state must fail with a prune hint.
  test(
    'removed destination with non-empty before-state fails with git worktree prune hint',
    { skip: process.platform === 'win32' },
    () => {
      const branch = 'agent/a';
      const repo = initRepo({ branch });
      const file = writeFile(repo, 'tracked.txt');
      seedCommit(repo);
      const dest = path.join(repo, 'dest-wt2');
      assert.equal(runHumanCmd('git', ['worktree', 'add', '-b', 'agent/b', dest], repo).status, 0);

      // Claim on source.
      assert.equal(
        locksAt(repo, ['claim', '--branch', branch, file], {
          CODEX_THREAD_ID: 'tid-b1b',
          CLAUDE_CODE_SESSION_ID: ''
        }).status,
        0
      );
      const registry = path.join(repo, '.omx/state/agent-file-locks.json');
      const sourceSnapshot = JSON.parse(fs.readFileSync(registry, 'utf8'));
      const sourceEntry = sourceSnapshot.locks[file];

      const destReg = destRegistration(repo, 'dest-wt2');
      const transferId = 'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2';
      const barrier = {
        branch: '', claimed_at: '', allow_delete: false,
        agent: `guardex-transfer-${transferId}`, pane: ''
      };
      const destAfterEntry = { ...sourceEntry, branch: 'agent/b' };

      // A prior claim on the destination for the same file (non-empty before-state).
      const priorDestEntry = {
        branch: 'agent/b', claimed_at: '2026-01-01T00:00:00+00:00',
        allow_delete: false, agent: '', pane: ''
      };

      writeBarrierToRegistry(registry, file, barrier);
      const destRegistryPath = path.join(dest, '.omx/state/agent-file-locks.json');
      fs.mkdirSync(path.dirname(destRegistryPath), { recursive: true });
      fs.writeFileSync(destRegistryPath, JSON.stringify({ locks: { [file]: barrier } }));

      // Journal with NON-EMPTY before-state for destination (it held a prior claim).
      const journal = path.join(repo, '.git/agent-file-locks.pending.json');
      const journalData = {
        barrier_id: transferId,
        paths: [file],
        fences: [
          // destination before-state has a prior entry — non-empty
          [destReg, { [file]: priorDestEntry }, [file], { [file]: destAfterEntry }],
          [null, { [file]: sourceEntry }, [file], {}]
        ],
        destination: destReg
      };
      fs.writeFileSync(journal, JSON.stringify(journalData));

      // Remove destination checkout, leave git registration.
      fs.rmSync(dest, { recursive: true, force: true });

      // Recovery must fail closed and mention 'git worktree prune'.
      const result = locksAt(repo, ['validate', '--branch', branch, file]);
      assert.notEqual(result.status, 0, 'must not succeed when destination had prior claims');
      assert.match(
        result.stderr,
        /git worktree prune/i,
        'error must mention git worktree prune to unblock'
      );
      assert.equal(fs.existsSync(journal), true, 'journal must remain when recovery is blocked');
    }
  );

  // Bug 3: source file edited after validate_sources (or on the publication_completed recovery
  // path) must keep its claim rather than silently releasing it.
  test(
    'a source edit after a committed publication stays blocked by the destination claim',
    { skip: process.platform === 'win32' },
    () => {
      const branch = 'agent/a';
      const repo = initRepo({ branch });
      const file = writeFile(repo, 'source.txt');
      seedCommit(repo);
      const dest = path.join(repo, 'dest-wt3');
      assert.equal(runHumanCmd('git', ['worktree', 'add', '-b', 'agent/b', dest], repo).status, 0);

      // Claim with a session ID so the entry carries a session_release proof.
      assert.equal(
        locksAt(repo, ['claim', '--branch', branch, file], {
          CODEX_THREAD_ID: 'tid-b3',
          CLAUDE_CODE_SESSION_ID: ''
        }).status,
        0
      );
      // A clean claim gets its session_release proof when the session ends.
      fireSessionHook(repo, 'codex', {
        hook_event_name: 'SessionEnd',
        session_id: 'tid-b3',
        reason: 'other'
      });
      const registry = path.join(repo, '.omx/state/agent-file-locks.json');
      const sourceSnapshot = JSON.parse(fs.readFileSync(registry, 'utf8'));
      const sourceEntry = sourceSnapshot.locks[file];
      assert.ok(
        sourceEntry && typeof sourceEntry.session_release === 'object',
        'claim must carry a session_release proof'
      );

      const destReg = destRegistration(repo, 'dest-wt3');
      const transferId = 'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3';
      const barrier = {
        branch: '', claimed_at: '', allow_delete: false,
        agent: `guardex-transfer-${transferId}`, pane: ''
      };
      const destAfterEntry = { ...sourceEntry, branch: 'agent/b' };

      // Simulate: destination was written (publication_completed = true).
      // Source registry still has the barrier (crash before source cleanup).
      writeBarrierToRegistry(registry, file, barrier);
      const destRegistryPath = path.join(dest, '.omx/state/agent-file-locks.json');
      fs.mkdirSync(path.dirname(destRegistryPath), { recursive: true });
      fs.writeFileSync(destRegistryPath, JSON.stringify({ locks: { [file]: destAfterEntry } }));

      // .cleanup journal (committed=True) with publication_completed=True.
      const cleanup = path.join(repo, '.git/agent-file-locks.pending.cleanup');
      fs.writeFileSync(cleanup, JSON.stringify(fencedJournal({
        transferId, file, destReg, sourceEntry, destAfterEntry,
        extra: { publication_completed: true }
      })));

      // Edit the source file so its content no longer matches the session_release proof.
      writeFile(repo, file, 'modified after publication\n');

      // The committed transfer completes: the claim is not lost, it belongs to the
      // destination, so the source edit cannot be committed under the old owner.
      const recovered = locksAt(repo, ['validate', '--branch', branch, file]);
      assert.notEqual(recovered.status, 0);
      assert.match(recovered.stderr, /claimed by another owner[\s\S]*owner: agent\/b/);
      assert.equal(fs.existsSync(cleanup), false, 'cleanup journal removed after recovery');
      const destLocks = JSON.parse(fs.readFileSync(destRegistryPath, 'utf8')).locks;
      assert.equal(destLocks[file].branch, 'agent/b');
      assert.equal(JSON.parse(fs.readFileSync(registry, 'utf8')).locks[file], undefined);
    }
  );
});

defineSpawnSuite('agent-file-locks atomic claims (G3)', () => {
  test('concurrent claims of DISTINCT files are all recorded (no lost updates)', async () => {
    const repoDir = makeRepo();
    const N = 12;
    const files = Array.from({ length: N }, (_, i) => `f${i}.txt`);
    files.forEach((f) => writeFile(repoDir, f));

    const results = await Promise.all(files.map((f) => claimAsync(repoDir, 'agent/x/lane', f)));
    for (const r of results) assert.equal(r.code, 0, r.err);

    const locks = readLocks(repoDir);
    assert.equal(
      Object.keys(locks).length,
      N,
      `all ${N} concurrent claims must survive the shared lock, got ${Object.keys(locks).length}`
    );
  });

  test('orphan reconciliation cannot erase a concurrent claim', async () => {
    const repoDir = makeRepo();
    writeFile(repoDir, 'first.txt');
    writeFile(repoDir, 'second.txt');
    const stateDir = path.join(repoDir, '.omx', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'agent-file-locks.json'),
      `${JSON.stringify(
        {
          locks: {
            'first.txt': {
              branch: 'agent/codex/deleted-lane',
              claimed_at: '2026-06-05T12:00:00+00:00',
              allow_delete: false,
              agent: 'codex',
              pane: '%22'
            }
          }
        },
        null,
        2
      )}\n`
    );
    const fakeBin = path.join(repoDir, 'fake-bin');
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(
      path.join(fakeBin, 'tmux'),
      `#!/bin/sh\nsleep 0.1\nprintf '%s\\n' '${repoDir}'\n`,
      { mode: 0o755 }
    );
    const branch = runHumanCmd('git', ['branch', '--show-current'], repoDir).stdout.trim();
    const env = { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` };

    const results = await Promise.all([
      claimAsync(repoDir, branch, 'first.txt', undefined, env),
      claimAsync(repoDir, branch, 'second.txt', undefined, env)
    ]);
    for (const result of results) assert.equal(result.code, 0, result.err);

    const locks = readLocks(repoDir);
    assert.ok(locks['first.txt'], 'the first concurrent claim survives');
    assert.ok(locks['second.txt'], 'the second concurrent claim survives');
  });

  test('concurrent claims of the SAME file by different agents: exactly one wins', async () => {
    const repoDir = makeRepo();
    writeFile(repoDir, 'contested.txt');
    const agents = ['a', 'b', 'c', 'd', 'e'];

    const results = await Promise.all(
      agents.map((a) => claimAsync(repoDir, 'agent/x/lane', 'contested.txt', a))
    );
    const winners = results.filter((r) => r.code === 0).length;
    assert.equal(winners, 1, `exactly one claimant must win the contested file, got ${winners}`);

    const entry = readLocks(repoDir)['contested.txt'];
    assert.ok(entry && entry.agent, 'a single owner is recorded for the contested file');
  });
});
