const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const { createFinishStatusReader, renderFinishStatus } = require('../src/finish/status-watch');

function fixture(t, pid = process.pid) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-status-watch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, '.omx', 'state', 'finish-runs');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const runId = `finish-${now.toString(36)}-${pid}-aabb1122`;
  const file = path.join(dir, `${runId}.jsonl`);
  const emit = (fields) =>
    fs.appendFileSync(
      file,
      JSON.stringify({
        schemaVersion: 1,
        runId,
        index: 4,
        total: 8,
        label: 'AI review',
        stage: 'review',
        state: 'running',
        timestamp: new Date(now).toISOString(),
        ...fields
      }) + '\n',
      { mode: 0o600 }
    );
  return { root, file, now, emit };
}

test('watch keeps a short preflight failure after the finish process exits', (t) => {
  const { root, now, emit } = fixture(t, 2147483647);
  const preflight = { stage: 'preflight', state: 'failed', index: 2, label: 'Local preflight' };
  const detail = 'Failed tests: missing host package; fetches pinned Abide';
  emit({ ...preflight, kind: 'preflight-test-summary', detail });
  emit({ ...preflight, detail: 'preflight exited with status 1' });
  const read = createFinishStatusReader(root);
  const failure = read(now + 100);
  assert.equal(failure.state, 'failed');
  assert.equal(failure.failureDetail, detail);
  assert.match(
    renderFinishStatus(failure),
    /Failed tests: missing host package; fetches pinned Abide/
  );
  assert.equal(read(now + 60_001), null);
});

test('watch reports elapsed time, last heartbeat, and exact wait reason from the journal', (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({ detail: 'round 1 via Codex' });
  emit({
    detail: 'round 1 via Codex',
    kind: 'heartbeat',
    elapsedMs: 15_000,
    timestamp: new Date(now + 15_000).toISOString()
  });
  fs.appendFileSync(file, '{"partial":');
  const read = createFinishStatusReader(root);
  const active = read(now + 17_000);
  assert.equal(active.stageElapsedMs, 17_000);
  assert.equal(active.lastHeartbeatAgeMs, 2000);
  assert.equal(active.waitingFor, 'round 1 via Codex');
  assert.match(
    renderFinishStatus(active),
    /elapsed 00:17 · heartbeat 00:02 ago · round 1 via Codex/
  );
  fs.appendFileSync(file, 'true}\n');
  emit({ detail: 'round 2 via Codex', timestamp: new Date(now + 16_000).toISOString() });
  emit({ state: '\x1b[2J', timestamp: new Date(now + 16_500).toISOString() });
  const updated = read(now + 17_000);
  assert.equal(updated.stageElapsedMs, 17_000);
  assert.equal(updated.waitingFor, 'round 2 via Codex');
  emit({ state: 'complete', timestamp: new Date(now + 17_000).toISOString() });
  emit({
    stage: 'ci',
    index: 6,
    label: 'CI checks',
    detail: 'waiting for required GitHub checks',
    timestamp: new Date(now + 18_000).toISOString()
  });
  emit({
    stage: 'preflight',
    index: 2,
    label: 'Local preflight',
    state: 'complete',
    timestamp: new Date(now + 19_000).toISOString()
  });
  assert.equal(read(now + 20_000).stage, 'ci');
  emit({ stage: 'cleanup', state: 'finished' });
  assert.equal(read(), null);
});

test(
  'gx status --watch --json streams without the normal service scan and stops on Ctrl-C',
  { timeout: 5000 },
  async (t) => {
    const { root, emit } = fixture(t);
    execFileSync('git', ['init', '-q', root]);
    emit({ detail: '' });
    const child = spawn(
      process.execPath,
      [
        path.join(__dirname, '../bin/multiagent-safety.js'),
        'status',
        '--watch',
        '--json',
        '--target',
        root
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    t.after(() => child.kill());
    const reader = createInterface({ input: child.stdout });
    const closed = once(child, 'close');
    const snapshot = () =>
      Promise.race([
        once(reader, 'line').then(([line]) => JSON.parse(line)),
        closed.then(([code]) => {
          throw new Error(`watch exited early (${code})`);
        })
      ]);
    const position = await snapshot();
    assert.equal(position.finish.stage, 'review');
    assert.equal(position.finish.lastHeartbeatAt, null);
    assert.equal(position.finish.waitingFor, null);
    emit({ detail: 'waiting for Codex', kind: 'heartbeat', elapsedMs: 200 });
    const refreshed = await snapshot();
    assert.equal(refreshed.finish.waitingFor, 'waiting for Codex');
    assert.ok(refreshed.finish.lastHeartbeatAt);
    child.kill('SIGINT');
    assert.deepEqual(await closed, [130, null]);
  }
);
