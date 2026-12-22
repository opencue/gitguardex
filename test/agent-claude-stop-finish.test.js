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
    timeout: 5000,
    input:
      typeof payload === 'string'
        ? payload
        : JSON.stringify({
            hook_event_name: 'Stop',
            cwd: worktree,
            session_id: 'test-claude-stop-finish',
            ...payload
          }),
    encoding: 'utf8',
    env: {
      ...stripAgentSessionEnv(process.env),
      CLAUDE_CODE_ENTRYPOINT: undefined,
      GUARDEX_CLAUDE_STOP_FINISH: 'commit',
      ...extraEnv
    }
  });
}

function startSession(options, prepare = () => {}) {
  const repoDir = initRepo({ branch: 'main' });
  seedCommit(repoDir);
  const wt = makeLane(repoDir, 'agent/test/session', options);
  const marker = path.join(repoDir, 'finish-called');
  const env = { PATH: `${fakeGx(marker).fakeBin}:${process.env.PATH}` };
  prepare(wt);
  const start = invokeHook(wt, env, { hook_event_name: 'SessionStart' });
  assert.equal(start.status, 0, start.stderr || start.stdout);
  assert.equal(fs.existsSync(marker), false);
  const dir = path.join(repoDir, '.git', 'guardex-stop-finish');
  const baseline = path.join(dir, fs.readdirSync(dir)[0]);
  return { repoDir, wt, env, marker, dir, baseline };
}

function codexMeta(source) {
  return JSON.stringify({ type: 'session_meta', payload: { source } });
}

function expectStop({ wt, env, marker }, payload, finish) {
  const stop = invokeHook(wt, env, payload);
  assert.equal(stop.status, 0, stop.error?.message || stop.stderr);
  assert.equal(fs.existsSync(marker), finish, stop.stderr || JSON.stringify(payload));
  if (finish) fs.unlinkSync(marker);
  return stop;
}

defineSpawnSuite('agent-claude-stop-finish', () => {
  test('missing Python cannot turn startup or an unidentified event into Stop', () => {
    const lane = startSession({ commitAhead: true });
    const { fakeBin } = createFakeBin('python3', 'exit 127');
    lane.env.PATH = `${fakeBin}:${lane.env.PATH}`;
    expectStop(lane, '{ "hook_event_name" : "SessionStart" }', false);
    expectStop(lane, '{}', false);
    expectStop(lane, { hook_event_name: 'Stop' }, true);
    expectStop(lane, '', true);
  });

  test('nonempty payloads with missing or unknown events never finish', () => {
    const lane = startSession({ commitAhead: true });
    for (const payload of ['{}', 'broken', { hook_event_name: 'Other' }]) {
      expectStop(lane, payload, false);
    }
  });

  test('Stop restrictions work with neither Node nor Python on PATH', () => {
    const lane = startSession({ commitAhead: true });
    const { fakeBin } = fakeGx(lane.marker);
    for (const name of ['bash', 'cat', 'dirname', 'git', 'grep', 'tr']) {
      const binary = cp.execFileSync('which', [name], { encoding: 'utf8' }).trim();
      fs.symlinkSync(binary, path.join(fakeBin, name));
    }
    lane.env.PATH = fakeBin;
    for (const restriction of [
      { stop_hook_active: true },
      { permission_mode: 'plan' },
      { sandbox_mode: 'read-only' },
      { sandbox_policy: { type: 'read-only' } },
      { sandboxPolicy: { mode: 'readOnly' } }
    ]) {
      expectStop(lane, restriction, false);
    }
    // Prove the same PATH can finish from the payload cwd outside the lane.
    expectStop({ ...lane, wt: lane.repoDir }, { cwd: lane.wt, stop_hook_active: false }, true);
  });

  test('without Node or Python an escaped payload cwd is decoded, not truncated', () => {
    const lane = startSession({ commitAhead: true });
    const { fakeBin } = fakeGx(lane.marker);
    for (const name of ['bash', 'cat', 'dirname', 'git', 'grep', 'tr']) {
      const binary = cp.execFileSync('which', [name], { encoding: 'utf8' }).trim();
      fs.symlinkSync(binary, path.join(fakeBin, name));
    }
    lane.env.PATH = fakeBin;
    lane.env.LC_ALL = 'C';
    const odd = path.join(lane.repoDir, 'lane "q" \\b \u00e9 \u{1f600} \\u0041');
    fs.symlinkSync(lane.wt, odd);
    expectStop({ ...lane, wt: lane.repoDir }, { cwd: odd }, true);
    // Hand-written escapes, as other JSON writers emit them: \u00e9 and a surrogate pair.
    const escaped = JSON.stringify(odd)
      .replace('\u00e9', '\\u00e9')
      .replace('\u{1f600}', '\\ud83d\\ude00');
    expectStop({ ...lane, wt: lane.repoDir }, `{"hook_event_name":"Stop","cwd":${escaped}}`, true);
  });

  test('Claude -p leaves finish to the launcher while CLI edits finish', () => {
    const lane = startSession();
    lane.env.CLAUDE_CODE_ENTRYPOINT = 'sdk-cli';
    assert.equal(expectStop(lane, { permission_mode: 'plan' }, false).stderr, '');
    assert.match(expectStop(lane, {}, false).stderr, /headless or delegated session/);
    fs.writeFileSync(path.join(lane.wt, 'work.txt'), 'new work');
    const stop = expectStop(lane, {}, false);
    assert.equal(
      stop.stderr,
      '[agent-claude-stop-finish] agent/test/session: headless or delegated session; leaving the finish to its launcher\n'
    );
    lane.env.CLAUDE_CODE_ENTRYPOINT = 'claude-vscode';
    expectStop(lane, {}, true);
    lane.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
    expectStop(lane, {}, true);
  });

  test('only the first Codex rollout record determines whether the launcher finishes', () => {
    const lane = startSession();
    const transcript = path.join(lane.repoDir, 'rollout.jsonl');
    const payload = { transcript_path: transcript };
    fs.writeFileSync(path.join(lane.wt, 'work.txt'), 'new work');
    for (const source of ['exec', { subagent: { thread_spawn: {} } }]) {
      fs.writeFileSync(transcript, codexMeta(source));
      assert.match(expectStop(lane, payload, false).stderr, /headless or delegated session/);
    }
    fs.writeFileSync(transcript, [codexMeta('cli'), codexMeta('exec')].join('\n'));
    expectStop(lane, payload, true);
  });

  test('unreadable, malformed or oversized rollout headers fall back to the snapshot', () => {
    const lane = startSession({ dirty: true });
    const transcript = path.join(lane.repoDir, 'missing.jsonl');
    const payload = { transcript_path: transcript };
    expectStop(lane, payload, false);
    seedCommit(lane.wt);
    expectStop(lane, payload, true);
    fs.writeFileSync(transcript, 'incomplete {');
    expectStop(lane, payload, true);
    fs.writeFileSync(transcript, ' '.repeat(256 * 1024) + codexMeta('exec'));
    expectStop(lane, payload, true);
    fs.unlinkSync(transcript);
    assert.equal(cp.spawnSync('mkfifo', [transcript]).status, 0);
    expectStop(lane, payload, true);
  });

  test('a resumed week-old baseline survives pruning of other sessions', () => {
    const lane = startSession({ commitAhead: true });
    const other = path.join(lane.dir, 'other.json');
    fs.copyFileSync(lane.baseline, other);
    for (const file of [lane.baseline, other]) fs.utimesSync(file, 1, 1);
    expectStop(lane, { hook_event_name: 'SessionStart', source: 'resume' }, false);
    assert.ok(fs.statSync(lane.baseline).mtimeMs > 1000);
    assert.equal(fs.existsSync(other), false);
    expectStop(lane, {}, false);
  });

  test('another edit to an already modified tracked file changes the fingerprint', () => {
    const lane = startSession({ commitAhead: true }, (wt) => {
      fs.writeFileSync(path.join(wt, 'work.txt'), 'first');
    });
    fs.writeFileSync(path.join(lane.wt, 'work.txt'), 'again');
    expectStop(lane, {}, true);
  });

  test('editing an untracked file inside an untracked directory changes the fingerprint', () => {
    const lane = startSession({}, (wt) => {
      fs.mkdirSync(path.join(wt, 'new'));
      fs.writeFileSync(path.join(wt, 'new', 'file.txt'), 'first');
    });
    fs.writeFileSync(path.join(lane.wt, 'new', 'file.txt'), 'again');
    expectStop(lane, {}, true);
  });

  test('unsafe or linked state directories fall back to legacy finish', () => {
    const lane = startSession({ commitAhead: true });
    for (const mode of [0o720, 0o702]) {
      fs.chmodSync(lane.dir, mode);
      expectStop(lane, {}, true);
    }
    fs.chmodSync(lane.dir, 0o700);
    fs.renameSync(lane.dir, lane.dir + '-target');
    fs.symlinkSync(lane.dir + '-target', lane.dir);
    expectStop(lane, {}, true);
  });

  test('baseline reads reject writable, linked and non-regular files', () => {
    const lane = startSession({ commitAhead: true });
    fs.chmodSync(lane.baseline, 0o622);
    expectStop(lane, {}, true);
    fs.chmodSync(lane.baseline, 0o600);
    const target = lane.baseline + '-target';
    fs.renameSync(lane.baseline, target);
    fs.symlinkSync(target, lane.baseline);
    expectStop(lane, {}, true);
    fs.unlinkSync(lane.baseline);
    assert.equal(cp.spawnSync('mkfifo', [lane.baseline]).status, 0);
    expectStop(lane, {}, true);
  });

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
