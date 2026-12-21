const { test, assert } = require('./helpers/install-test-helpers');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HUD = path.join(__dirname, '..', 'scripts', 'gx-finish-hud');
const PROGRESS = require.resolve('../package/gitguardex/src/finish/progress');
const TMUX = '/tmp/socket,with-comma,42,1';
const stdio = ['ignore', 'pipe', 'pipe'];
const hasPython = spawnSync('python3', ['--version'], { stdio }).status === 0;

function repo(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gx-hud-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'init', '-q'], { cwd: root, stdio });
  return root;
}

// Starts a real finish run from the given pane, the way `gx finish` names and writes it.
function startRun(root, branch, env) {
  const script = `
    const { createFinishProgress } = require(process.argv[1]);
    const progress = createFinishProgress({ repoRoot: process.argv[2], branch: process.argv[3], quiet: true, write: () => {} });
    progress.start('review', 'AI review running');
  `;
  execFileSync(process.execPath, ['-e', script, PROGRESS, root, branch], {
    stdio,
    env: { ...process.env, TMUX: '', TMUX_PANE: '', ...env }
  });
}

function hud(root, env) {
  const out = execFileSync('python3', [HUD, root], {
    encoding: 'utf8',
    stdio,
    timeout: 5000,
    env: { ...process.env, TMUX: '', TMUX_PANE: '', ...env }
  });
  return out
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split('\n')
    .filter(Boolean);
}

test(
  'each tmux pane sees only the finish runs it started',
  { skip: !hasPython && 'python3 missing' },
  (t) => {
    const root = repo(t);
    startRun(root, 'feature-one', { TMUX, TMUX_PANE: '%6' });
    startRun(root, 'feature-two', { TMUX, TMUX_PANE: '%8' });

    const six = hud(root, { TMUX, TMUX_PANE: '%6' });
    const eight = hud(root, { TMUX, TMUX_PANE: '%8' });
    const other = hud(root, { TMUX, TMUX_PANE: '%1' });
    const outside = hud(root, {});

    const runIds = fs
      .readdirSync(path.join(root, '.omx', 'state', 'finish-runs'))
      .filter((f) => f.endsWith('.jsonl'));
    assert.equal(runIds.length, 2, 'both runs were written');
    assert.ok(
      runIds.every((f) => /-tmux-42-p[68]\.jsonl$/.test(f)),
      `pane-tagged run ids: ${runIds}`
    );

    assert.equal(six.length, 1);
    // startRun's child has exited, but the last event is still within the grace period.
    assert.match(six[0], /^GX 0\/8 .*Review · AI review running .*feature-one$/);
    assert.equal(eight.length, 1);
    assert.match(eight[0], /feature-two$/);
    assert.deepEqual(other, [], 'a pane without its own run shows no GX row');
    assert.equal(outside.length, 2, 'outside tmux every recent run is listed');
  }
);

test(
  'a run started outside tmux is not shown in a tmux pane',
  { skip: !hasPython && 'python3 missing' },
  (t) => {
    const root = repo(t);
    startRun(root, 'no-tmux', {});
    assert.deepEqual(hud(root, { TMUX, TMUX_PANE: '%6' }), []);
    assert.equal(hud(root, {}).length, 1);
  }
);

function journal(root, branch, events, id = 'finish-a-1-deadbeef') {
  const dir = path.join(root, '.omx', 'state', 'finish-runs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const lines = events.map((e) => JSON.stringify({ branch, timestamp: new Date(), ...e }));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

const python = { skip: !hasPython && 'python3 missing' };
const heartbeat = { stage: 'review', kind: 'heartbeat', state: 'running' };

test('a dead finish process between stages lingers like a failure', python, (t) => {
  const root = repo(t);
  const { pid } = spawnSync(process.execPath, ['-e', ''], { stdio });
  const file = journal(
    root,
    'aborted',
    [
      { stage: 'prepare', state: 'complete' },
      { stage: 'review', state: 'skipped' },
      { stage: 'autofix', state: 'skipped' },
      { stage: 'ci', state: 'skipped' }
    ],
    `finish-a-${pid}-deadbeef`
  );
  const now = Date.now() / 1000;
  fs.utimesSync(file, now, now - 20);
  assert.match(hud(root)[0], /^GX 4\/8 .*vár ·/);
  fs.utimesSync(file, now, now - 600);
  assert.match(hud(root)[0], /^GX megszakadt .*Előtesztek · folyamat már nem fut ·/);
  fs.utimesSync(file, now, now - 901);
  assert.deepEqual(hud(root), []);
});

test('a live finish process still waits between stages', python, (t) => {
  const root = repo(t);
  const file = journal(
    root,
    'live',
    [{ stage: 'prepare', state: 'complete' }],
    `finish-a-${process.pid}-deadbeef`
  );
  fs.utimesSync(file, 0, Date.now() / 1000 - 60);
  assert.match(hud(root)[0], /^GX 1\/8 .*vár · .* óta nincs esemény/);
});

test('an unreaped finish process is gone after the grace period', python, (t) => {
  if (!fs.existsSync('/proc/self/stat')) return t.skip('requires Linux procfs');
  const root = repo(t);
  // Keep the event loop synchronous so Node cannot reap the child before the HUD runs.
  const child = spawn('true', [], { stdio: 'ignore' });
  const file = journal(
    root,
    'zombie',
    [{ stage: 'review', state: 'running' }],
    `finish-a-${child.pid}-deadbeef`
  );
  fs.utimesSync(file, 0, Date.now() / 1000 - 60);
  const deadline = Date.now() + 1000;
  while (!fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8').includes(') Z ')) {
    assert.ok(Date.now() < deadline, 'child did not become a zombie');
  }
  assert.match(hud(root)[0], /^GX megszakadt .*Review · folyamat már nem fut ·/);
});

test('late heartbeats cannot reopen settled stages', python, (t) => {
  const root = repo(t);
  for (const [state, mark] of [
    ['complete', '●'],
    ['failed', '×'],
    ['skipped', '–']
  ]) {
    journal(root, 'late', [{ stage: 'review', state }, heartbeat]);
    const [row] = hud(root);
    assert.ok(row.includes(`[○○○${mark}○○○○]`), row);
  }
});

test('heartbeats preserve the review start time', python, (t) => {
  const root = repo(t);
  journal(root, 'elapsed', [
    { stage: 'review', state: 'running', timestamp: new Date(Date.now() - 80000) },
    heartbeat
  ]);
  assert.match(hud(root)[0], /Review · 1m2\ds/);
});

test('an expired successful retry still supersedes a prior failure', python, (t) => {
  const root = repo(t);
  const old = journal(root, 'retry', [{ stage: 'ci', state: 'failed' }]);
  const retry = journal(
    root,
    'retry',
    [{ stage: 'cleanup', state: 'finished' }],
    'finish-b-2-deadbeef'
  );
  const now = Date.now() / 1000;
  fs.utimesSync(old, now, now - 600);
  fs.utimesSync(retry, now, now - 240);
  assert.deepEqual(hud(root), []);
});

test('guard failures report the recovery reason over prior success and log text', python, (t) => {
  const root = repo(t);
  const file = journal(root, 'guard', [
    {
      stage: 'ci',
      state: 'complete',
      kind: 'guard-failure',
      detail: 'green',
      recovery: { reason: 'base moved' }
    }
  ]);
  fs.writeFileSync(file + '.output.log', 'FAIL: stale failure\n');
  const [row] = hud(root);
  assert.match(row, /^GX megállt .*CI · base moved ·/);
});

test(
  'held and pending merges end without cleanup and expire like other closed runs',
  python,
  (t) => {
    const root = repo(t);
    for (const detail of ['merge hold active', 'PR left pending']) {
      const file = journal(root, 'held', [{ stage: 'merge', state: 'skipped', detail }]);
      const [row] = hud(root);
      assert.match(row, /^GX lezárva /);
      assert.ok(row.includes(detail), row);
      fs.utimesSync(file, 0, Date.now() / 1000 - 240);
      assert.deepEqual(hud(root), []);
    }
  }
);

test('invalid run names, symlinks and FIFOs are ignored for journals and logs', python, (t) => {
  const root = repo(t);
  const failed = [{ stage: 'ci', state: 'failed', detail: 'real cause' }];
  const target = journal(root, 'invalid', failed, 'finish-bad');
  const dir = path.dirname(target);
  const file = journal(root, 'valid', failed);
  const log = file + '.output.log';
  fs.writeFileSync(target + '.output.log', 'FAIL: unsafe\n');
  fs.symlinkSync(target, path.join(dir, 'finish-c-3-deadbeef.jsonl'));
  fs.symlinkSync(target + '.output.log', log);
  const rows = hud(root);
  assert.equal(rows.length, 1);
  assert.match(rows[0], /real cause .*valid$/);
  fs.unlinkSync(log);
  execFileSync(
    'python3',
    [
      '-c',
      'import os, sys; os.mkfifo(sys.argv[1]); os.mkfifo(sys.argv[2])',
      path.join(dir, 'finish-d-4-deadbeef.jsonl'),
      log
    ],
    { stdio }
  );
  const fifoRows = hud(root);
  assert.equal(fifoRows.length, 1);
  assert.match(fifoRows[0], /real cause .*valid$/);
});

test(
  'terminal escapes and controls are removed from journal fields and log causes',
  python,
  (t) => {
    const root = repo(t);
    const dirty = '\x1b]0;title\x07\x1b[2J\x9b2K\u202e\u2066\x00\r';
    journal(root, dirty + 'branch', [{ stage: 'ci', state: 'running', detail: dirty + 'busy' }]);
    assert.match(hud(root)[0], /CI · busy · \d+s  branch$/);
    const file = journal(root, dirty + 'branch', [
      {
        stage: 'ci',
        state: 'failed',
        detail: dirty + 'failed',
        recovery: { nextAction: dirty + 'retry' }
      }
    ]);
    const [row, hint] = hud(root);
    assert.match(row, /CI · failed · \d+s ezelőtt  branch$/);
    assert.equal(hint, '  ↳ retry');
    fs.writeFileSync(file + '.output.log', 'FAIL: ' + dirty + 'command\n');
    assert.match(hud(root)[0], /CI · command ·/);
  }
);

test('the displayed log path opens from a linked worktree', python, (t) => {
  const root = repo(t);
  const linked = path.join(root, 'linked checkout');
  execFileSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--orphan', '-b', 'linked', linked],
    { cwd: root, stdio }
  );
  const log = journal(root, 'linked', [{ stage: 'ci', state: 'failed' }]) + '.output.log';
  fs.writeFileSync(log, 'FAIL: command\n');
  const [, hint] = hud(linked);
  assert.match(hint, /^  ↳ log: /);
  assert.equal(path.resolve(linked, hint.slice('  ↳ log: '.length)), log);
});

test('merged runs show PR numbers from review-gate details and URLs', python, (t) => {
  const root = repo(t);
  for (const detail of ['PR #123', 'https://github.com/org/repo/pull/123']) {
    journal(root, 'merged', [
      { stage: 'pr', state: 'complete', detail },
      { stage: 'merge', state: 'complete' },
      { stage: 'cleanup', state: 'finished' }
    ]);
    assert.match(hud(root)[0], /^GX merge kész .*PR #123 ·/);
  }
});

test('a newer attempt wins even if an older one wrote last', python, (t) => {
  const root = repo(t);
  const older = journal(root, 'overlap', [{ stage: 'cleanup', state: 'finished' }]);
  const newer = journal(root, 'overlap', [{ stage: 'ci', state: 'failed' }], 'finish-b-2-deadbeef');
  const now = Date.now() / 1000;
  fs.utimesSync(older, now, now - 240);
  fs.utimesSync(newer, now, now - 300);
  const rows = hud(root);
  assert.ok(!rows.some((row) => row.includes('merge kész')), rows.join('\n'));
  assert.match(rows[0], /GX megállt .*CI/);
});

test('a malformed newer journal does not hide an older failure', python, (t) => {
  const root = repo(t);
  journal(root, 'broken', [{ stage: 'ci', state: 'failed' }]);
  journal(root, 'broken', [{ stage: 'review', state: [] }], 'finish-b-2-deadbeef');
  assert.match(hud(root)[0], /GX megállt .*CI/);
});
