const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const {
  clipWatchLine,
  createFinishStatusReader,
  renderFinishStatus
} = require('../package/gitguardex/src/finish/status-watch');

function fixture(t, pid = process.pid, startedAt = Date.now()) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-status-watch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, '.omx', 'state', 'finish-runs');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const runId = `finish-${startedAt.toString(36)}-${pid}-aabb1122`;
  const file = path.join(dir, `${runId}.jsonl`);
  let descriptor;
  t.after(() => {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  });
  const open = () => {
    descriptor ??= fs.openSync(file, 'a', 0o600);
    return descriptor;
  };
  const emit = (fields, keepOpen = pid === process.pid) =>
    fs.appendFileSync(
      keepOpen ? open() : file,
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

test('watch keeps a short preflight failure behind newer successful runs', async (t) => {
  const { root, file, now, emit } = fixture(t, 2147483647);
  const preflight = { stage: 'preflight', state: 'failed', index: 2, label: 'Local preflight' };
  const detail = 'Failed tests: missing host package; fetches pinned Abide';
  emit({ kind: 'heartbeat' });
  emit({ ...preflight, kind: 'preflight-test-summary', detail });
  emit({ ...preflight, detail: 'preflight exited with status 1' });
  for (let offset = 1; offset <= 40; offset += 1) {
    const finished = fixture(t, 2147483647, now + offset);
    finished.emit({ state: 'finished' });
    fs.renameSync(finished.file, path.join(path.dirname(file), path.basename(finished.file)));
  }
  const read = createFinishStatusReader(root);
  const failure = await read(now + 2_000);
  assert.equal(failure.state, 'failed');
  assert.equal(failure.failureDetail, detail);
  assert.equal(failure.lastHeartbeatAgeMs, 2_000);
  assert.match(
    renderFinishStatus(failure),
    /heartbeat 00:02 ago · Failed tests: missing host package; fetches pinned Abide/
  );
  assert.match(
    renderFinishStatus(failure, '\n  '),
    /heartbeat 00:02 ago\n  Failed tests: missing host package; fetches pinned Abide/
  );
  assert.notEqual((await read(now + 60_001))?.state, 'failed');
});

test('watch ignores a replaced journal even when its writer PID is still alive', async (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({});
  // Replace the file so the live process no longer owns its writable descriptor.
  fs.renameSync(file, file + '.old');
  fs.copyFileSync(file + '.old', file);
  assert.equal(await createFinishStatusReader(root)(now), null);
});

test(
  'Linux watch ignores a replacement opened for append after reading',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const { root, file, now, emit } = fixture(t);
    emit({});
    const readdirSync = fs.readdirSync;
    t.mock.method(fs, 'readdirSync', (directory, ...args) => {
      if (directory === `/proc/${process.pid}/fd`) {
        fs.renameSync(file, file + '.old');
        fs.copyFileSync(file + '.old', file);
        const replacement = fs.openSync(file, 'a');
        t.after(() => fs.closeSync(replacement));
      }
      return readdirSync(directory, ...args);
    });
    assert.equal(await createFinishStatusReader(root)(now), null);
  }
);

test('watch stops showing a cached failure when its journal changes outside the current scan', async (t) => {
  const { root, file, now, emit } = fixture(t, 2147483647);
  emit({
    stage: 'preflight',
    state: 'failed',
    kind: 'preflight-test-summary',
    detail: 'Failed tests'
  });
  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.state, 'failed');

  emit({ state: 'finished' });
  const old = new Date(now - 30_000);
  fs.utimesSync(file, old, old);
  for (let offset = 1; offset <= 90; offset++) {
    const finished = fixture(t, 2147483647, now + offset);
    finished.emit({ state: 'finished' });
    fs.renameSync(finished.file, path.join(path.dirname(file), path.basename(finished.file)));
  }
  assert.deepEqual(await read(now + 1000), { state: 'scanning', scanLimited: true });
});

test('watch replays a changed failure after rotation skips its journal', async (t) => {
  const { root, file, now, emit } = fixture(t, 2147483647);
  emit({
    stage: 'preflight',
    state: 'failed',
    kind: 'preflight-test-summary',
    detail: 'Failed tests'
  });
  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.failureDetail, 'Failed tests');

  fs.appendFileSync(file, ' '.repeat(2100 * 1024) + '\n');
  const old = new Date(now - 30_000);
  fs.utimesSync(file, old, old);
  const competitors = [];
  for (let offset = 1; offset <= 90; offset++) {
    const finished = fixture(t, 2147483647, now + offset);
    finished.emit({ state: 'finished' });
    const destination = path.join(path.dirname(file), path.basename(finished.file));
    fs.renameSync(finished.file, destination);
    competitors.push(destination);
  }
  assert.deepEqual(await read(now + 1000), { state: 'scanning', scanLimited: true });
  for (const competitor of competitors) fs.unlinkSync(competitor);
  assert.equal((await read(now + 2000))?.failureDetail, 'Failed tests');
});

test('watch resumes when a failed preflight is retried or skipped', async (t) => {
  const { root, now, emit: append } = fixture(t);
  let time = now;
  const emit = (event) => append({ timestamp: new Date(time).toISOString(), ...event });
  const preflight = { stage: 'preflight', index: 2, label: 'Local preflight' };
  const read = createFinishStatusReader(root);
  for (const state of ['running', 'complete', 'skipped']) {
    time += 1_000;
    emit({ ...preflight, state: 'failed', kind: 'preflight-test-summary', detail: 'Failed tests' });
    emit({ ...preflight, state: 'running', kind: 'heartbeat' });
    assert.equal((await read(time))?.failureDetail, 'Failed tests');
    emit({ ...preflight, state: 'failed' });
    assert.equal((await read(time))?.state, 'failed');
    emit({ ...preflight, state: 'running', kind: 'heartbeat' });
    assert.equal((await read(time))?.state, 'failed');
    time += 100;
    emit({});
    const heartbeat = new Date(time).toISOString();
    emit({ kind: 'heartbeat', timestamp: heartbeat });
    assert.equal((await read(time))?.lastHeartbeatAt, heartbeat);
    emit({ state: 'complete' });
    emit({ ...preflight, state });
    assert.equal((await read(time))?.state, state);
  }
  emit({ detail: 'waiting for review' });
  assert.equal((await read(time))?.waitingFor, 'waiting for review');
  assert.equal((await read(time + 60_001))?.waitingFor, 'waiting for review');
});

test('watch rejects stale plain and summarized preflight failures after a retry', async (t) => {
  const { root, now, emit } = fixture(t);
  const preflight = { stage: 'preflight', index: 2, label: 'Local preflight' };
  emit({ ...preflight, detail: 'new attempt', timestamp: new Date(now + 10).toISOString() });
  emit({ ...preflight, state: 'failed' });
  emit({ ...preflight, state: 'failed', kind: 'preflight-test-summary', detail: 'old attempt' });
  const run = await createFinishStatusReader(root)(now + 10);
  assert.equal(run.state, 'running');
  assert.equal(run.waitingFor, 'new attempt');
});

test('watch requires write access and append mode on the same descriptor', async (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({}, false);
  const writable = fs.openSync(file, 'r+');
  const readOnlyAppend = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_APPEND);
  t.after(() => fs.closeSync(writable));
  t.after(() => fs.closeSync(readOnlyAppend));
  const read = createFinishStatusReader(root);
  assert.equal(await read(now), null);
  const append = fs.openSync(file, 'a');
  t.after(() => fs.closeSync(append));
  assert.equal((await read(now))?.runId, path.basename(file, '.jsonl'));
});

test(
  'watch reports an incomplete scan when Linux descriptor access is denied',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const { root, now, emit } = fixture(t);
    emit({});
    const readdirSync = fs.readdirSync;
    t.mock.method(fs, 'readdirSync', (directory, ...args) => {
      if (directory === `/proc/${process.pid}/fd`) {
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      }
      return readdirSync(directory, ...args);
    });
    assert.deepEqual(await createFinishStatusReader(root)(now), {
      state: 'scanning',
      scanLimited: true
    });
  }
);

test(
  'Linux watch marks journal inactive when EPERM from kill and EACCES from /proc/<pid>/fd',
  { skip: process.platform !== 'linux' },
  async (t) => {
    // PID 1 (init/systemd) is owned by root; kill(1, 0) throws EPERM for non-root users.
    // The readdirSync mock simulates /proc/1/fd returning EACCES (expected for root-owned PIDs).
    // The journal must be treated as inactive (not our writer), not as scanLimited.
    const { root, now, emit } = fixture(t, 1);
    emit({}, false); // keepOpen=false: write without holding an fd (PID 1 won't hold one)
    const readdirSync = fs.readdirSync;
    t.mock.method(fs, 'readdirSync', (directory, ...args) => {
      if (directory === '/proc/1/fd') {
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      }
      return readdirSync(directory, ...args);
    });
    // No active writer found (journal inactive) => null, not scanLimited.
    assert.equal(await createFinishStatusReader(root)(now), null);
  }
);

test('watch reports an incomplete scan when the event directory cannot be listed', async (t) => {
  const { root, file, now } = fixture(t);
  const readdirSync = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (directory, ...args) => {
    if (directory === path.dirname(file)) {
      throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    }
    return readdirSync(directory, ...args);
  });
  assert.deepEqual(await createFinishStatusReader(root)(now), {
    state: 'scanning',
    scanLimited: true
  });
});

test('watch reports an incomplete scan when a listed journal becomes unreadable', async (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({
    stage: 'preflight',
    kind: 'preflight-test-summary',
    state: 'failed',
    detail: 'Failed tests'
  });
  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.state, 'failed');

  const openSync = fs.openSync;
  t.mock.method(fs, 'openSync', (target, ...args) => {
    if (target === file) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    return openSync(target, ...args);
  });
  assert.deepEqual(await read(now), { state: 'scanning', scanLimited: true });
});

test(
  'watch reports missing Linux descriptor directories for live PIDs as incomplete',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const { root, now, emit } = fixture(t);
    emit({});
    const readdirSync = fs.readdirSync;
    t.mock.method(fs, 'readdirSync', (directory, ...args) => {
      if (directory === `/proc/${process.pid}/fd`) {
        throw Object.assign(new Error('No procfs'), { code: 'ENOENT' });
      }
      return readdirSync(directory, ...args);
    });
    assert.deepEqual(await createFinishStatusReader(root)(now), {
      state: 'scanning',
      scanLimited: true
    });
  }
);

test(
  'watch reports denied descriptor details as incomplete',
  {
    skip: process.platform !== 'linux'
  },
  async (t) => {
    const { root, file, now, emit } = fixture(t);
    emit({});
    const descriptors = `/proc/${process.pid}/fd`;
    const readlinkSync = fs.readlinkSync;
    const readFileSync = fs.readFileSync;
    const denied = Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    let fd;
    let denyLink = true;
    t.mock.method(fs, 'readlinkSync', (target, ...args) => {
      const link = readlinkSync(target, ...args);
      if (path.dirname(target) === descriptors && link === file) {
        fd = path.basename(target);
        if (denyLink) throw denied;
      }
      return link;
    });
    t.mock.method(fs, 'readFileSync', (target, ...args) => {
      if (target === `/proc/${process.pid}/fdinfo/${fd}`) throw denied;
      return readFileSync(target, ...args);
    });
    const read = createFinishStatusReader(root);
    const incomplete = { state: 'scanning', scanLimited: true };
    assert.deepEqual(await read(now), incomplete);
    denyLink = false;
    assert.deepEqual(await read(now), incomplete);
  }
);

test('watch shows another live stage when a preflight failure has no visible summary', async (t) => {
  const { root, now, emit } = fixture(t);
  const preflight = { stage: 'preflight', index: 2, label: 'Local preflight', state: 'failed' };
  const completedAt = new Date(now - 100).toISOString();
  emit({ timestamp: new Date(now - 200).toISOString() });
  emit({ stage: 'prepare', state: 'complete', timestamp: completedAt });
  emit({ ...preflight, state: 'running' });
  emit(preflight);
  const read = createFinishStatusReader(root);
  const run = await read(now);
  assert.equal(run?.stage, 'review');
  assert.equal(run.updatedAt, completedAt);
  emit({ ...preflight, kind: 'preflight-test-summary', detail: 'Failed tests' });
  assert.equal((await read(now))?.state, 'failed');
  assert.equal((await read(now + 60_001))?.stage, 'review');
  emit({ kind: 'heartbeat', timestamp: new Date(now + 60_001).toISOString() });
  assert.equal((await read(now + 60_001))?.stage, 'review');
});

test('watch shows the previous completed stage when preflight fails without a summary', async (t) => {
  const { root, now, emit } = fixture(t);
  const preflight = { stage: 'preflight', index: 2, label: 'Local preflight' };
  emit({ stage: 'prepare', index: 1, label: 'Prepare', state: 'complete' });
  emit(preflight);
  emit({ ...preflight, state: 'failed' });

  const run = await createFinishStatusReader(root)(now);
  assert.equal(run?.stage, 'prepare');
  assert.equal(run.state, 'complete');
});

test('watch keeps preflight stopped after a summary-only failure expires', async (t) => {
  const { root, file, now, emit } = fixture(t);
  const preflight = { stage: 'preflight', index: 2, label: 'Local preflight' };
  emit(preflight);
  fs.appendFileSync(file, ' '.repeat(256 * 1024) + '\n');
  emit({ ...preflight, kind: 'preflight-test-summary', state: 'failed', detail: 'Failed tests' });
  emit({ ...preflight, kind: 'heartbeat' });

  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.state, 'failed');
  assert.equal(await read(now + 60_001), null);
  emit({ ...preflight, state: 'skipped' });
  assert.equal((await read(now + 60_001))?.state, 'skipped');
});

test('watch finishes scanning unchanged journals with expired preflight failures', async (t) => {
  const { root, file, now } = fixture(t);
  for (let offset = 0; offset < 100; offset++) {
    const stopped = fixture(t, 2147483647, now + offset);
    stopped.emit({
      stage: 'preflight',
      kind: 'preflight-test-summary',
      state: 'failed',
      detail: 'expired test summary',
      timestamp: new Date(now - 60_001).toISOString()
    });
    fs.renameSync(stopped.file, path.join(path.dirname(file), path.basename(stopped.file)));
  }
  const read = createFinishStatusReader(root);
  assert.deepEqual(await read(now), { state: 'scanning', scanLimited: true });
  for (let scan = 0; scan < 5; scan++) await read(now);
  assert.equal(await read(now), null);
});

test('watch needs a new preflight start to accept heartbeats in a bounded history', async (t) => {
  const { root, file, now, emit } = fixture(t);
  const preflight = { stage: 'preflight', index: 2, label: 'Local preflight' };
  emit({ ...preflight, state: 'failed' });
  fs.appendFileSync(file, ' '.repeat(3 * 1024 * 1024) + '\n');
  emit({ ...preflight, kind: 'heartbeat' });

  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.state, 'unknown');
  emit(preflight);
  emit({ ...preflight, kind: 'heartbeat' });
  assert.equal((await read(now))?.stage, 'preflight');
});

test('watch stops preflight after a failed summary with blank detail', async (t) => {
  const { root, now, emit } = fixture(t);
  const preflight = { stage: 'preflight', index: 2, label: 'Local preflight' };
  const read = createFinishStatusReader(root);
  for (const [i, detail] of ['', ' \t '].entries()) {
    const time = now + i * 2;
    const at = (delta) => new Date(time + delta).toISOString();
    emit({ ...preflight, timestamp: at(0) });
    assert.equal((await read(time))?.stage, 'preflight');
    const summary = { ...preflight, kind: 'preflight-test-summary', state: 'failed' };
    emit({ ...summary, detail: 'Failed tests', timestamp: at(0) });
    assert.equal((await read(time))?.failureDetail, 'Failed tests');
    emit({ ...summary, detail, timestamp: at(1) });
    assert.equal(await read(time + 1), null);
    emit({ ...preflight, kind: 'heartbeat', timestamp: at(1) });
    assert.equal(await read(time + 1), null);
  }
});

test('watch favors the last appended running stage when timestamps tie', async (t) => {
  const { root, now, emit } = fixture(t);
  emit({ detail: 'earlier review' });
  emit({ stage: 'ci', detail: 'earlier checks' });
  emit({ detail: 'waiting for Codex' });
  emit({ stage: 'ci', detail: 'latest checks' });
  assert.equal((await createFinishStatusReader(root)(now)).waitingFor, 'latest checks');
});

test('a late heartbeat does not displace or overwrite the newest running stage', async (t) => {
  const { root, now, emit } = fixture(t);
  const at = (offset) => new Date(now + offset).toISOString();
  emit({ stage: 'ci', detail: 'checks', timestamp: at(20) });
  emit({ kind: 'heartbeat', detail: 'current review', timestamp: at(30) });
  emit({ kind: 'heartbeat', detail: 'stale review', timestamp: at(10) });
  const run = await createFinishStatusReader(root)(now + 50);
  assert.equal(run.stage, 'review');
  assert.equal(run.waitingFor, 'current review');
});

test('a late completion does not overwrite a newer running update for the same stage', async (t) => {
  const { root, now, emit } = fixture(t);
  emit({ detail: 'current review' });
  emit({ state: 'complete', timestamp: new Date(now - 1).toISOString() });
  const run = await createFinishStatusReader(root)(now);
  assert.equal(run.state, 'running');
  assert.equal(run.waitingFor, 'current review');
});

test('a late guard failure still stops a run with an open writer', async (t) => {
  const { root, now, emit } = fixture(t);
  const stale = {
    kind: 'guard-failure',
    state: 'failed',
    timestamp: new Date(now - 1).toISOString()
  };
  const read = createFinishStatusReader(root);
  emit({});
  emit({ ...stale, index: 0 });
  assert.equal((await read(now))?.state, 'running');
  emit(stale);
  assert.equal(await read(now), null);
});

test('a late completion does not displace a newer completed stage', async (t) => {
  const { root, now, emit } = fixture(t);
  const at = (offset) => new Date(now + offset).toISOString();
  emit({});
  emit({ stage: 'ci', state: 'complete', timestamp: at(20) });
  emit({ state: 'complete', timestamp: at(10) });
  const run = await createFinishStatusReader(root)(now + 20);
  assert.equal(run.stage, 'ci');
  assert.equal(run.updatedAt, at(20));
});

test('watch completes its scan when all recent journals are terminal', async (t) => {
  const { root, file, now } = fixture(t);
  for (let offset = 0; offset < 41; offset++) {
    const finished = fixture(t, 2147483647, now + offset);
    finished.emit({ state: 'finished' });
    fs.renameSync(finished.file, path.join(path.dirname(file), path.basename(finished.file)));
  }
  const kill = t.mock.method(process, 'kill', () => false);
  assert.equal(await createFinishStatusReader(root)(now), null);
  const readOld = createFinishStatusReader(root);
  assert.equal((await readOld(now + 120_000)).state, 'scanning');
  assert.equal(await readOld(now + 120_000), null);
  assert.equal(kill.mock.callCount(), 0);
});

test('watch rotates through thousands of exited journals within its PID probe budget', async (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({ detail: 'older live run' });
  const dir = path.dirname(file);
  const exitedAt = (now - 90_000) / 1000;
  fs.utimesSync(file, exitedAt - 1, exitedAt - 1);
  for (let offset = 0; offset < 2048; offset += 1) {
    const runId = `finish-${(now + offset + 1).toString(36)}-2147483647-aabb1122`;
    const deadFile = path.join(dir, `${runId}.jsonl`);
    const event = {
      schemaVersion: 1,
      runId,
      stage: 'review',
      index: 4,
      total: 8,
      label: 'AI review',
      state: 'running',
      timestamp: new Date(exitedAt * 1000).toISOString()
    };
    fs.writeFileSync(deadFile, JSON.stringify(event) + '\n', { mode: 0o600 });
    fs.utimesSync(deadFile, exitedAt, exitedAt);
  }
  const kill = process.kill;
  let probes = 0;
  t.mock.method(process, 'kill', (...args) => {
    probes += 1;
    return kill(...args);
  });
  const read = createFinishStatusReader(root);
  const refreshAt = now + 90_000;
  let run;
  for (let refresh = 0; refresh < 64; refresh += 1) {
    probes = 0;
    run = await read(refreshAt);
    assert.ok(probes <= 40, `refresh ${refresh} made ${probes} PID probes`);
    if (refresh === 0) assert.deepEqual(run, { state: 'scanning', scanLimited: true });
    if (run?.waitingFor === 'older live run') break;
  }
  assert.equal(run?.waitingFor, 'older live run');
  assert.equal((await read(refreshAt)).waitingFor, 'older live run');

  const newer = fixture(t, process.pid, now + 2049);
  newer.emit({ detail: 'newer live run', timestamp: new Date(now + 100).toISOString() });
  fs.renameSync(newer.file, path.join(dir, path.basename(newer.file)));
  assert.equal((await read(refreshAt))?.waitingFor, 'newer live run');
  fs.unlinkSync(path.join(dir, path.basename(newer.file)));
  probes = 0;
  assert.equal((await read(refreshAt))?.waitingFor, 'older live run');
  assert.ok(probes <= 40);

  fs.unlinkSync(file);
  assert.equal(await read(refreshAt), null);
  assert.equal(await read(refreshAt), null);
});

test(
  'watch stays within the PID probe budget when Linux writers exit during a probe',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const { root, file, now } = fixture(t);
    for (let offset = 0; offset < 40; offset++) {
      const exited = fixture(t, 2147483647, now + offset);
      exited.emit({});
      fs.renameSync(exited.file, path.join(path.dirname(file), path.basename(exited.file)));
    }
    // The PID responds, but its descriptors disappear before the ownership check.
    const kill = t.mock.method(process, 'kill', () => true);
    assert.equal((await createFinishStatusReader(root)(now))?.state, 'scanning');
    assert.ok(kill.mock.callCount() <= 40);
  }
);

test('watch reads a changed cached journal tail when the remaining budget cannot fit its history', async (t) => {
  const { root, file, now, emit } = fixture(t);
  const longRecord = ' '.repeat(2 * 1024 * 1024) + '\n';
  fs.writeFileSync(file, longRecord, { mode: 0o600 });
  emit({});
  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.stage, 'review');

  emit({ stage: 'ci', index: 6, label: 'CI checks' });
  emit({
    stage: 'ci',
    index: 6,
    label: 'CI checks',
    kind: 'heartbeat',
    detail: 'waiting for checks'
  });
  const exited = fixture(t, 2147483647, now + 1);
  exited.emit({});
  fs.appendFileSync(exited.file, longRecord);
  fs.utimesSync(exited.file, (now + 10_000) / 1000, (now + 10_000) / 1000);
  fs.renameSync(exited.file, path.join(path.dirname(file), path.basename(exited.file)));

  const run = await read(now);
  assert.equal(run?.waitingFor, 'waiting for checks');
  assert.equal(run.lastHeartbeatAgeMs, 0);
  assert.equal(run.historyLimited, true);
  assert.equal(run.scanLimited, true);
});

test('watch revalidates terminal markers outside truncated reads of a growing journal', async (t) => {
  for (const terminal of [{ state: 'finished' }, { kind: 'guard-failure', state: 'failed' }]) {
    const { root, file, now, emit } = fixture(t);
    if (terminal.kind === 'guard-failure') emit({ state: 'failed' });
    const markerOffset = fs.existsSync(file) ? fs.statSync(file).size : 0;
    emit(terminal);
    const read = createFinishStatusReader(root);
    assert.equal(await read(now), null);

    fs.appendFileSync(file, ' '.repeat(1920 * 1024) + '\n');
    emit({});
    const exited = fixture(t, 2147483647, now + 1);
    exited.emit({});
    fs.appendFileSync(exited.file, ' '.repeat(2 * 1024 * 1024) + '\n');
    fs.utimesSync(exited.file, (now + 10_000) / 1000, (now + 10_000) / 1000);
    fs.renameSync(exited.file, path.join(path.dirname(file), path.basename(exited.file)));

    assert.deepEqual(await read(now), { state: 'scanning', scanLimited: true });
    assert.equal(await read(now), null);

    fs.appendFileSync(file, ' '.repeat(2 * 1024 * 1024) + '\n');
    emit({ detail: 'current review' });
    assert.equal(await read(now), null);

    const editor = fs.openSync(file, 'r+');
    try {
      fs.writeSync(editor, '!', markerOffset);
    } finally {
      fs.closeSync(editor);
    }
    assert.equal((await read(now))?.waitingFor, 'current review');
  }
});

test('watch retries a deferred tail with a potentially stale terminal failure', async (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({ detail: 'current review' });
  fs.appendFileSync(file, ' '.repeat(1900 * 1024) + '\n');
  emit({ state: 'failed', timestamp: new Date(now - 1).toISOString() });

  const exited = fixture(t, 2147483647, now + 1);
  exited.emit({});
  fs.appendFileSync(exited.file, ' '.repeat(2 * 1024 * 1024) + '\n');
  const newest = path.join(path.dirname(file), path.basename(exited.file));
  fs.renameSync(exited.file, newest);
  fs.utimesSync(newest, (now + 10_000) / 1000, (now + 10_000) / 1000);

  const read = createFinishStatusReader(root);
  assert.deepEqual(await read(now), {
    runId: path.basename(file, '.jsonl'),
    state: 'unknown',
    historyLimited: true,
    scanLimited: true
  });
  assert.equal((await read(now))?.waitingFor, 'current review');
  emit({ state: 'failed' });
  assert.equal(await read(now), null);
});

test('watch does not accept a failure from a suffix that omits its ordering context', async (t) => {
  for (const stage of ['review', 'preflight']) {
    const { root, file, now, emit } = fixture(t);
    emit({ stage });
    fs.appendFileSync(file, ' '.repeat(2 * 1024 * 1024) + '\n');
    emit({
      stage,
      state: 'failed',
      timestamp: new Date(now - 1).toISOString(),
      ...(stage === 'preflight' && { kind: 'preflight-test-summary', detail: 'stale failure' })
    });
    const run = await createFinishStatusReader(root)(now);
    assert.equal(run?.state, 'unknown', stage);
    assert.equal(run.historyLimited, true);
  }
});

test('watch does not reuse an ordinary terminal record after its ordering context changes', async (t) => {
  const { root, file, now, emit } = fixture(t);
  const start = new Date(now - 1).toISOString();
  emit({ timestamp: start });
  emit({ state: 'failed' });
  const read = createFinishStatusReader(root);
  assert.equal(await read(now), null);

  const editor = fs.openSync(file, 'r+');
  try {
    const timestampOffset = fs.readFileSync(file).indexOf(start);
    fs.writeSync(editor, new Date(now + 1).toISOString(), timestampOffset);
  } finally {
    fs.closeSync(editor);
  }
  fs.appendFileSync(file, ' '.repeat(2 * 1024 * 1024) + '\n');
  emit({ detail: 'live review', timestamp: new Date(now + 2).toISOString() });
  assert.equal((await read(now + 2))?.waitingFor, 'live review');
});

test('watch reuses verified terminal markers until their journal changes', async (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({ state: 'finished' });
  let reads = 0;
  const readSync = fs.readSync;
  t.mock.method(fs, 'readSync', (...args) => {
    reads += 1;
    return readSync(...args);
  });
  const read = createFinishStatusReader(root);
  assert.equal(await read(now), null);
  assert.ok(reads > 0);
  reads = 0;
  assert.equal(await read(now + 500), null);
  assert.equal(await read(now + 1000), null);
  assert.equal(reads, 0);

  fs.appendFileSync(file, ' '.repeat(2 * 1024 * 1024) + '\n');
  emit({ detail: 'ignored after terminal' });
  assert.equal(await read(now + 1500), null);
  reads = 0;
  assert.equal(await read(now + 1600), null);
  assert.equal(reads, 0);

  const editor = fs.openSync(file, 'r+');
  try {
    fs.writeSync(editor, '!', 0);
  } finally {
    fs.closeSync(editor);
  }
  assert.equal((await read(now + 2000))?.waitingFor, 'ignored after terminal');
  assert.ok(reads > 0);
});

test('watch rechecks a terminal marker inside the reread window', async (t) => {
  for (const terminal of [{ state: 'finished' }, { kind: 'guard-failure', state: 'failed' }]) {
    const { root, file, now, emit } = fixture(t);
    fs.writeFileSync(file, ' '.repeat(2 * 1024 * 1024) + '\n', { mode: 0o600 });
    const offset = fs.statSync(file).size;
    emit(terminal);
    const size = fs.statSync(file).size;
    const read = createFinishStatusReader(root);
    assert.equal(await read(now), null);

    fs.truncateSync(file, offset);
    emit({ detail: 'running after terminal rewrite' });
    assert.ok(fs.statSync(file).size >= size);
    assert.equal((await read(now))?.waitingFor, 'running after terminal rewrite');
  }
});

test('watch keeps a terminal marker outside the tail after a suffix trim', async (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({ state: 'finished' });
  fs.appendFileSync(file, ' '.repeat(2040 * 1024) + '\n');
  const trimTo = fs.statSync(file).size;
  fs.appendFileSync(file, ' '.repeat(1024));
  const read = createFinishStatusReader(root);
  assert.equal(await read(now), null);

  fs.truncateSync(file, trimTo);
  emit({});
  const exited = fixture(t, 2147483647, now + 1);
  exited.emit({});
  fs.appendFileSync(exited.file, ' '.repeat(2 * 1024 * 1024) + '\n');
  fs.utimesSync(exited.file, (now + 10_000) / 1000, (now + 10_000) / 1000);
  fs.renameSync(exited.file, path.join(path.dirname(file), path.basename(exited.file)));

  assert.deepEqual(await read(now), { state: 'scanning', scanLimited: true });
  assert.equal(await read(now), null);
});

test('watch reports an unknown stage when a changed failure is outside the available history', async (t) => {
  const { root, file, now, emit } = fixture(t);
  const preflight = { stage: 'preflight', index: 2, label: 'Local preflight' };
  emit({ ...preflight, kind: 'preflight-test-summary', state: 'failed', detail: 'Failed tests' });
  fs.appendFileSync(file, ' '.repeat(1920 * 1024) + '\n');
  const read = createFinishStatusReader(root);
  const readAfterRewrite = createFinishStatusReader(root);
  assert.equal((await read(now))?.state, 'failed');
  assert.equal((await readAfterRewrite(now))?.state, 'failed');

  emit({ ...preflight, kind: 'heartbeat' });
  const exited = fixture(t, 2147483647, now + 1);
  exited.emit({});
  fs.appendFileSync(exited.file, ' '.repeat(2 * 1024 * 1024) + '\n');
  fs.utimesSync(exited.file, (now + 10_000) / 1000, (now + 10_000) / 1000);
  fs.renameSync(exited.file, path.join(path.dirname(file), path.basename(exited.file)));

  const incomplete = {
    state: 'unknown',
    runId: path.basename(file, '.jsonl'),
    historyLimited: true,
    scanLimited: true
  };
  assert.deepEqual(await read(now), incomplete);

  const journal = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, journal.replace('Failed tests', ' '.repeat('Failed tests'.length)));
  emit({ ...preflight, kind: 'heartbeat' });
  assert.deepEqual(await readAfterRewrite(now), incomplete);

  emit({ ...preflight, state: 'skipped' });
  assert.equal((await read(now))?.state, 'skipped');
});

test('watch extends bounded history to replay an observed failure when it fits', async (t) => {
  const { root, file, now, emit } = fixture(t, 2147483647);
  emit({ stage: 'prepare', state: 'complete' });
  emit({});
  emit({ kind: 'heartbeat' });
  emit({
    stage: 'preflight',
    kind: 'preflight-test-summary',
    state: 'failed',
    detail: 'Failed tests'
  });
  fs.appendFileSync(file, ' '.repeat(1920 * 1024) + '\n');
  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.failureDetail, 'Failed tests');
  fs.appendFileSync(file, ' '.repeat(256 * 1024) + '\n');
  emit({ stage: 'preflight', kind: 'heartbeat' });
  const rolledOver = await read(now + 1000);
  assert.equal(rolledOver?.failureDetail, 'Failed tests');
  assert.equal(rolledOver?.lastHeartbeatAgeMs, 1000);
  assert.equal(rolledOver.historyLimited, true);
  const trimTo = fs.statSync(file).size;
  fs.appendFileSync(file, '{"partial":');
  assert.equal((await read(now + 1100))?.failureDetail, 'Failed tests');
  fs.truncateSync(file, trimTo);
  assert.equal((await read(now + 1200))?.failureDetail, 'Failed tests');
  fs.appendFileSync(file, ' '.repeat(2 * 1024 * 1024) + '\n');
  assert.equal(await read(now + 2000), null);
  assert.equal(await read(now + 60_001), null);
});

test('watch replays heartbeat-only stage context after a journal grows', async (t) => {
  const { root, file, now, emit } = fixture(t, 2147483647);
  emit({ stage: 'prepare', state: 'complete' });
  emit({ kind: 'heartbeat', timestamp: new Date(now - 1).toISOString() });
  emit({ kind: 'heartbeat' });
  emit({
    stage: 'preflight',
    kind: 'preflight-test-summary',
    state: 'failed',
    detail: 'Failed tests'
  });
  fs.appendFileSync(file, ' '.repeat(1900 * 1024) + '\n');
  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.lastHeartbeatAgeMs, 0);

  fs.appendFileSync(file, ' '.repeat(256 * 1024) + '\n');
  const replayed = await read(now + 1000);
  assert.equal(replayed?.failureDetail, 'Failed tests');
  assert.equal(replayed.lastHeartbeatAgeMs, 1000);
});

test('watch replays the prior preflight update for a failure without a heartbeat', async (t) => {
  const { root, file, now, emit } = fixture(t);
  const preflight = { stage: 'preflight', index: 2, label: 'Local preflight' };
  const start = new Date(now - 1).toISOString();
  emit({ stage: 'prepare', state: 'complete' });
  emit({ ...preflight, timestamp: start });
  fs.appendFileSync(file, ' '.repeat(300 * 1024) + '\n');
  emit({ ...preflight, state: 'failed', kind: 'preflight-test-summary', detail: 'Failed tests' });
  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.failureDetail, 'Failed tests');

  fs.appendFileSync(file, (' '.repeat(900 * 1024) + '\n').repeat(2));
  assert.equal((await read(now + 1000))?.failureDetail, 'Failed tests');
  const journal = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, journal.replace(start, new Date(now + 1).toISOString()));
  const run = await read(now + 2000);
  assert.equal(run?.state, 'running');
  assert.equal(run.stage, 'preflight');
});

test('watch retries an observed failure replay after a transient read error', async (t) => {
  const { root, file, now, emit } = fixture(t, 2147483647);
  emit({
    stage: 'preflight',
    kind: 'preflight-test-summary',
    state: 'failed',
    detail: 'Failed tests'
  });
  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.failureDetail, 'Failed tests');
  fs.appendFileSync(file, ' '.repeat(2200 * 1024) + '\n');
  const openSync = fs.openSync;
  const open = t.mock.method(fs, 'openSync', (target, ...args) => {
    if (target === file) throw Object.assign(new Error('Transient read error'), { code: 'EIO' });
    return openSync(target, ...args);
  });
  assert.deepEqual(await read(now + 1000), { state: 'scanning', scanLimited: true });
  open.mock.restore();
  assert.equal((await read(now + 2000))?.failureDetail, 'Failed tests');
});

test('truncated history cannot revive a completed stage from a heartbeat alone', async (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({ state: 'complete' });
  fs.appendFileSync(file, ' '.repeat(2 * 1024 * 1024) + '\n');
  emit({ kind: 'heartbeat' });
  assert.equal((await createFinishStatusReader(root)(now))?.state, 'unknown');
});

test('watch retries a failure replay that fits only in a fresh read budget', async (t) => {
  const { root, file, now, emit } = fixture(t, 2147483647);
  emit({
    stage: 'preflight',
    kind: 'preflight-test-summary',
    state: 'failed',
    detail: 'Failed tests'
  });
  fs.appendFileSync(file, ' '.repeat(1900 * 1024) + '\n');
  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.failureDetail, 'Failed tests');
  fs.appendFileSync(file, ' '.repeat(2100 * 1024) + '\n');
  emit({ stage: 'preflight', kind: 'heartbeat' });

  const competing = fixture(t, 2147483647, now + 1);
  competing.emit({});
  fs.appendFileSync(competing.file, ' '.repeat(1450 * 1024) + '\n');
  const newest = path.join(path.dirname(file), path.basename(competing.file));
  fs.renameSync(competing.file, newest);
  fs.utimesSync(newest, (now + 1000) / 1000, (now + 1000) / 1000);
  assert.equal((await read(now + 1000))?.scanLimited, true);
  assert.equal((await read(now + 2000))?.failureDetail, 'Failed tests');
});

test('watch defers a repeated failure until its heartbeat context can be replayed', async (t) => {
  const { root, file, now, emit } = fixture(t, 2147483647);
  const failure = {
    stage: 'preflight',
    kind: 'preflight-test-summary',
    state: 'failed',
    detail: 'Failed tests'
  };
  emit({});
  emit({ kind: 'heartbeat' });
  emit(failure);
  fs.appendFileSync(file, ' '.repeat(1900 * 1024) + '\n');
  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.lastHeartbeatAgeMs, 0);

  fs.appendFileSync(file, ' '.repeat(1200 * 1024) + '\n');
  emit(failure);
  const competing = fixture(t, 2147483647, now + 1);
  competing.emit({});
  fs.appendFileSync(competing.file, ' '.repeat(1450 * 1024) + '\n');
  const newest = path.join(path.dirname(file), path.basename(competing.file));
  fs.renameSync(competing.file, newest);
  fs.utimesSync(newest, (now + 1000) / 1000, (now + 1000) / 1000);

  const deferred = await read(now + 1000);
  // The repeated record alone cannot prove the changed journal still failed.
  assert.deepEqual(deferred, { state: 'scanning', scanLimited: true });
  const replayed = await read(now + 2000);
  assert.equal(replayed?.failureDetail, failure.detail);
  assert.equal(replayed.lastHeartbeatAgeMs, 2000);
});

test('watch replays a rewritten preflight retry beyond the normal history window', async (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({
    stage: 'preflight',
    kind: 'preflight-test-summary',
    state: 'failed',
    detail: 'Failed tests'
  });
  emit({ stage: 'notflight' });
  fs.appendFileSync(file, (' '.repeat(960 * 1024) + '\n').repeat(2));
  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.state, 'failed');

  const journal = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, journal.replace('"stage":"notflight"', '"stage":"preflight"'));
  fs.appendFileSync(file, ' '.repeat(256 * 1024) + '\n');
  emit({ stage: 'preflight', kind: 'heartbeat' });
  const run = await read(now);
  assert.equal(run?.state, 'running');
  assert.equal(run.stage, 'preflight');
});

test('watch keeps an observed preflight failure through rotation until expiry', async (t) => {
  const { root, file, now, emit } = fixture(t, 2147483647);
  emit({
    stage: 'preflight',
    kind: 'preflight-test-summary',
    state: 'failed',
    detail: 'Failed tests'
  });
  fs.appendFileSync(file, ' '.repeat(1920 * 1024) + '\n');
  fs.utimesSync(file, (now - 1000) / 1000, (now - 1000) / 1000);
  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.state, 'failed');

  const finishedFiles = [];
  for (let offset = 1; offset <= 90; offset += 1) {
    const runId = `finish-${(now + offset).toString(36)}-2147483647-aabb1122`;
    const finishedFile = path.join(path.dirname(file), `${runId}.jsonl`);
    finishedFiles.push(finishedFile);
    fs.writeFileSync(
      finishedFile,
      JSON.stringify({
        runId,
        schemaVersion: 1,
        state: 'finished',
        timestamp: new Date(now).toISOString()
      }) + '\n',
      { mode: 0o600 }
    );
  }
  assert.equal((await read(now + 1000))?.failureDetail, 'Failed tests');

  // Let a newer journal consume enough of the budget to allow only the failure's tail.
  const competing = fixture(t, 2147483647, now + 91);
  competing.emit({});
  fs.appendFileSync(competing.file, ' '.repeat(2 * 1024 * 1024) + '\n');
  const newest = path.join(path.dirname(file), path.basename(competing.file));
  fs.renameSync(competing.file, newest);
  fs.utimesSync(newest, (now + 2000) / 1000, (now + 2000) / 1000);
  for (const finishedFile of finishedFiles) fs.unlinkSync(finishedFile);
  const limited = await read(now + 2000);
  assert.equal(limited?.scanLimited, true);
  assert.equal(limited.failureDetail, 'Failed tests');
  assert.equal((await read(now + 60_001))?.failureDetail, undefined);
});

test('watch retries a budget-limited history ahead of a continuously changing journal', async (t) => {
  const { root, file, now, emit } = fixture(t);
  const longRecord = ' '.repeat(2 * 1024 * 1024 - 1024) + '\n';
  emit({ detail: 'live stage outside the tail' });
  fs.appendFileSync(file, longRecord);
  const exited = fixture(t, 2147483647, now + 1);
  exited.emit({});
  fs.appendFileSync(exited.file, longRecord);
  const newest = path.join(path.dirname(file), path.basename(exited.file));
  fs.renameSync(exited.file, newest);
  const refresh = (at) => {
    fs.appendFileSync(newest, '\n');
    fs.utimesSync(newest, at / 1000, at / 1000);
    return read(at);
  };
  const read = createFinishStatusReader(root);

  assert.equal((await refresh(now + 1000)).scanLimited, true);
  assert.equal((await refresh(now + 2000)).waitingFor, 'live stage outside the tail');
  assert.equal((await refresh(now + 3000)).waitingFor, 'live stage outside the tail');
});

test('watch gives the oldest deferred read a turn despite newer writes', async (t) => {
  const { root, file, now, emit } = fixture(t);
  const longRecord = ' '.repeat(2 * 1024 * 1024 - 1024) + '\n';
  emit({ detail: 'oldest live stage' });
  fs.appendFileSync(file, longRecord);
  const competing = [1, 2].map((offset) => {
    const exited = fixture(t, 2147483647, now + offset);
    exited.emit({});
    fs.appendFileSync(exited.file, longRecord);
    const moved = path.join(path.dirname(file), path.basename(exited.file));
    fs.renameSync(exited.file, moved);
    return moved;
  });
  const read = createFinishStatusReader(root);
  for (let tick = 1; tick <= 3; tick++) {
    competing.forEach((journal, index) => {
      fs.appendFileSync(journal, '\n');
      const mtime = (now + tick * 1000 + index * 100) / 1000;
      fs.utimesSync(journal, mtime, mtime);
    });
    const run = await read(now + tick * 1000 + 100);
    assert.equal(run?.waitingFor, tick === 3 ? 'oldest live stage' : undefined);
  }
});

test('watch keeps a deferred history retry when rotation skips its journal', async (t) => {
  const startedAt = Date.now();
  const { root, file, now, emit } = fixture(t, process.pid, startedAt);
  const longRecord = ' '.repeat(2 * 1024 * 1024 - 1024) + '\n';
  emit({ detail: 'older live stage' });
  fs.appendFileSync(file, longRecord);
  const dir = path.dirname(file);
  const competing = fixture(t, 2147483647, startedAt + 39);
  competing.emit({});
  fs.appendFileSync(competing.file, longRecord);
  const newest = path.join(dir, path.basename(competing.file));
  fs.renameSync(competing.file, newest);
  // The competing history and seven filler tails leave too little budget for the live tail.
  // Three fillers stay among the newest writes, and four rotate alongside the live journal.
  const filler = Buffer.alloc(256 * 1024);
  for (let offset = -60; offset <= 38; offset++) {
    if (offset === 0) continue;
    const journal = path.join(
      dir,
      `finish-${(startedAt + offset).toString(36)}-2147483647-aabb1122.jsonl`
    );
    const recent = offset >= 36;
    fs.writeFileSync(journal, recent || (offset >= 1 && offset <= 4) ? filler : '', {
      mode: 0o600
    });
    const mtime = (now - (recent ? 1000 : 2000)) / 1000;
    fs.utimesSync(journal, mtime, mtime);
  }
  fs.utimesSync(file, (now - 3000) / 1000, (now - 3000) / 1000);
  const read = createFinishStatusReader(root);
  // The live journal is selected on refreshes one and four.
  for (let tick = 1; tick <= 4; tick++) {
    fs.appendFileSync(newest, '\n');
    const at = now + tick * 1000;
    fs.utimesSync(newest, at / 1000, at / 1000);
    const run = await read(at + 90_000);
    assert.equal(run?.waitingFor, tick === 4 ? 'older live stage' : undefined);
  }
});

test('one refresh bounds the aggregate journal bytes even if many journals are recent', async (t) => {
  const { root, file, now, emit } = fixture(t);
  const longRecord = ' '.repeat(2 * 1024 * 1024) + '\n';
  for (let offset = 1; offset <= 64; offset += 1) {
    const writer = fixture(t, 2147483647, now + offset);
    writer.emit({});
    fs.appendFileSync(writer.file, longRecord);
    fs.renameSync(writer.file, path.join(path.dirname(file), path.basename(writer.file)));
  }
  emit({ detail: 'keep rendering the live run' });
  let bytes = 0;
  const readSync = fs.readSync;
  t.mock.method(fs, 'readSync', (...args) => {
    bytes += args[3];
    return readSync(...args);
  });
  const run = await createFinishStatusReader(root)(now);
  assert.ok(bytes <= 4 * 1024 * 1024, `refresh read ${bytes} journal bytes`);
  assert.equal(run?.waitingFor, 'keep rendering the live run');
  assert.equal(run.scanLimited, true);
});

test('a live finish with a fresh heartbeat outranks a recent failure even after a day', async (t) => {
  const { root, file, now, emit } = fixture(t);
  const later = now + 25 * 60 * 60 * 1000;
  emit({
    kind: 'heartbeat',
    detail: 'waiting for Codex',
    timestamp: new Date(later).toISOString()
  });
  const exited = fixture(t, 2147483647);
  exited.emit({
    kind: 'preflight-test-summary',
    stage: 'preflight',
    state: 'failed',
    detail: 'Failed tests: fixture',
    timestamp: new Date(later + 10).toISOString()
  });
  fs.renameSync(exited.file, path.join(path.dirname(file), path.basename(exited.file)));
  assert.equal((await createFinishStatusReader(root)(later + 20)).waitingFor, 'waiting for Codex');
});

test('watch retains the freshest verified writer when discovery rotates past it', async (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({ detail: 'freshest writer', timestamp: new Date(now + 100).toISOString() });
  for (let offset = -45; offset <= 19; offset += 1) {
    if (offset === 0) continue;
    const writer = fixture(t, offset > 0 ? process.pid : 2147483647, now + offset);
    writer.emit({});
    fs.renameSync(writer.file, path.join(path.dirname(file), path.basename(writer.file)));
  }
  const read = createFinishStatusReader(root);
  assert.equal((await read(now + 100))?.waitingFor, 'freshest writer');
  assert.equal((await read(now + 101))?.waitingFor, 'freshest writer');
});

test('watch keeps the newest heartbeat timestamp when an older heartbeat arrives', async (t) => {
  const { root, now, emit } = fixture(t);
  const heartbeat = new Date(now + 100).toISOString();
  const read = createFinishStatusReader(root);
  emit({ kind: 'heartbeat', timestamp: heartbeat });
  assert.equal((await read(now + 100))?.lastHeartbeatAt, heartbeat);
  emit({ kind: 'heartbeat' });
  const run = await read(now + 200);
  assert.equal(run?.lastHeartbeatAt, heartbeat);
  assert.equal(run.lastHeartbeatAgeMs, 100);
});

test('watch keeps a stale heartbeat while the writer still owns the journal', async (t) => {
  const { root, now, emit } = fixture(t);
  emit({ kind: 'heartbeat' });
  const age = 25 * 60 * 60 * 1000;
  assert.equal((await createFinishStatusReader(root)(now + age))?.lastHeartbeatAgeMs, age);
});

test('keeps a finish entry that starts on the journal tail boundary', async (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({
    kind: 'heartbeat',
    detail: 'heartbeat at the tail boundary',
    payload: 'x'.repeat(70 * 1024)
  });
  const event = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(
    file,
    '{}\n' + event + ' '.repeat(256 * 1024 - Buffer.byteLength(event) - 1) + '\n'
  );
  const run = await createFinishStatusReader(root)(now);
  assert.equal(run.lastHeartbeatAt, new Date(now).toISOString());
});

test('watch keeps stage timing when older events fall outside the journal tail', async (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({});
  emit({
    kind: 'heartbeat',
    elapsedMs: 15_000,
    timestamp: new Date(now + 15_000).toISOString()
  });
  fs.appendFileSync(file, ' '.repeat(256 * 1024) + '\n');
  emit({ detail: 'round 2 via Codex', timestamp: new Date(now + 16_000).toISOString() });

  const read = createFinishStatusReader(root);
  const run = await read(now + 17_000);
  assert.equal(run.stageElapsedMs, 17_000);
  assert.equal(run.lastHeartbeatAgeMs, 2000);
  assert.equal(run.waitingFor, 'round 2 via Codex');
  const readSync = fs.readSync;
  const positions = [];
  t.mock.method(fs, 'readSync', (...args) => {
    positions.push(args[4]);
    return readSync(...args);
  });
  const refreshed = await read(now + 18_000);
  assert.equal(refreshed.stageElapsedMs, 18_000);
  assert.equal(refreshed.lastHeartbeatAgeMs, 3000);
  assert.deepEqual(positions, []);
  emit({
    kind: 'heartbeat',
    detail: 'round 3 via Codex',
    timestamp: new Date(now + 18_000).toISOString()
  });
  fs.truncateSync(file, fs.statSync(file).size - 1);
  assert.equal((await read(now + 18_000))?.waitingFor, 'round 2 via Codex');
  fs.appendFileSync(file, '\n');
  const appended = await read(now + 19_000);
  assert.equal(appended?.waitingFor, 'round 3 via Codex');
  assert.equal(appended?.stageElapsedMs, 19_000);
});

test('watch replays a growing journal after an earlier record is rewritten', async (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({ stage: 'prepare', detail: 'stale prepare state' });
  fs.appendFileSync(file, ' '.repeat(256 * 1024) + '\n');
  emit({ state: 'complete' });

  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.stage, 'prepare');
  const journal = fs.readFileSync(file, 'utf8').replace('"stage":"prepare"', '"stage":"cleanup"');
  fs.writeFileSync(file, journal);
  emit({ stage: 'merge', state: 'complete' });
  assert.equal((await read(now))?.stage, 'cleanup');
});

test('watch reads a fixed window on each append and marks older history unchecked', async (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({ stage: 'prepare', detail: 'outside the watch window' });
  fs.appendFileSync(file, ' '.repeat(5 * 1024 * 1024) + '\n');
  emit({ detail: 'waiting for Codex' });

  const readSync = fs.readSync;
  let bytes = 0;
  t.mock.method(fs, 'readSync', (...args) => {
    const count = readSync(...args);
    if (args[1]?.length > 1) bytes += count;
    return count;
  });
  const read = createFinishStatusReader(root);
  for (const stage of ['review', 'ci', 'merge']) {
    emit({ stage, detail: 'progress' });
    bytes = 0;
    const run = await read(now);
    assert.ok(bytes <= 3 * 1024 * 1024, `read ${bytes} bytes in one refresh`);
    assert.equal(run?.stage, stage);
    assert.equal(run.historyLimited, true);
    assert.match(renderFinishStatus(run), /older history unchecked/);
  }
});

test('watch recovers a live update behind an oversized incomplete append', async (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({ detail: 'waiting for Codex' });
  fs.appendFileSync(file, '{"partial":"' + 'x'.repeat(3 * 256 * 1024));
  const from = Buffer.from;
  let copiedBytes = 0;
  t.mock.method(Buffer, 'from', (...args) => {
    if (Buffer.isBuffer(args[0])) copiedBytes += args[0].length;
    return from(...args);
  });
  assert.equal((await createFinishStatusReader(root)(now))?.waitingFor, 'waiting for Codex');
  assert.ok(copiedBytes <= 256 * 1024, `copied ${copiedBytes} bytes of unfinished data`);
});

test('watch marks history limited when it skips an oversized complete record', async (t) => {
  const { root, now, emit } = fixture(t);
  emit({});
  emit({ state: 'finished', detail: 'x'.repeat(1024 * 1024) });

  const run = await createFinishStatusReader(root)(now);
  assert.equal(run?.stage, 'review');
  assert.equal(run.historyLimited, true);
  assert.match(renderFinishStatus(run), /older history unchecked/);
});

test('watch requires a new preflight start after an oversized failure record', async (t) => {
  const { root, now, emit } = fixture(t);
  const preflight = { stage: 'preflight', index: 2, label: 'Local preflight' };
  emit(preflight);
  emit({ ...preflight, state: 'failed', detail: 'x'.repeat(1024 * 1024) });
  emit({ ...preflight, kind: 'heartbeat' });

  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.state, 'unknown');
  emit(preflight);
  emit({ ...preflight, kind: 'heartbeat' });
  assert.equal((await read(now))?.stage, 'preflight');
});

test('watch requires a new review update after an oversized completion record', async (t) => {
  const { root, now, emit } = fixture(t);
  emit({ detail: 'last known update' });
  emit({ state: 'complete', detail: 'x'.repeat(1024 * 1024) });
  emit({ kind: 'heartbeat', detail: 'delayed heartbeat' });
  const read = createFinishStatusReader(root);
  const limited = await read(now);
  assert.equal(limited?.waitingFor, 'last known update');
  assert.equal(limited.lastHeartbeatAgeMs, null);
  assert.equal(limited.historyLimited, true);

  const restart = new Date(now + 1000).toISOString();
  emit({ timestamp: restart });
  emit({ kind: 'heartbeat', timestamp: restart, detail: 'new heartbeat' });
  const restarted = await read(now + 1500);
  assert.equal(restarted?.waitingFor, 'new heartbeat');
  assert.equal(restarted.stageElapsedMs, 500);
});

test('watch suppresses a guard failure even with limited history and an open writer', async (t) => {
  const { root, now, emit } = fixture(t);
  emit({ detail: 'x'.repeat(1024 * 1024) });
  emit({
    kind: 'preflight-test-summary',
    state: 'failed',
    stage: 'preflight',
    detail: 'Failed tests'
  });
  emit({ kind: 'guard-failure', state: 'failed' });

  assert.equal(await createFinishStatusReader(root)(now), null);
});

test('watch marks the stage unknown when no complete event fits in the history window', async (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({});
  fs.appendFileSync(file, ' '.repeat(3 * 1024 * 1024));
  const run = await createFinishStatusReader(root)(now);
  assert.equal(run?.state, 'unknown');
  assert.equal(run.historyLimited, true);
  assert.match(renderFinishStatus(run), /unknown stage.*older history unchecked/);
  assert.match(
    renderFinishStatus({ ...run, scanLimited: true }),
    /unknown stage.*older history unchecked.*more runs unchecked/
  );
});

test('watch verifies ownership of an empty journal', async (t) => {
  const { root, file, now } = fixture(t);
  fs.writeFileSync(file, '', { mode: 0o600 });
  const read = createFinishStatusReader(root);
  assert.equal(await read(now), null);

  const writer = fs.openSync(file, 'a');
  t.after(() => fs.closeSync(writer));
  assert.deepEqual(await read(now), { runId: path.basename(file, '.jsonl'), state: 'unknown' });
});

test('watch verifies ownership of a journal containing only malformed lines', async (t) => {
  const { root, file, now } = fixture(t);
  fs.writeFileSync(file, '{malformed}\n', { mode: 0o600 });
  const read = createFinishStatusReader(root);
  assert.equal(await read(now), null);

  const writer = fs.openSync(file, 'a');
  t.after(() => fs.closeSync(writer));
  assert.deepEqual(await read(now), { runId: path.basename(file, '.jsonl'), state: 'unknown' });
});

test('watch verifies ownership before the first valid event is complete', async (t) => {
  const { root, file, now, emit } = fixture(t);
  fs.writeFileSync(file, '{malformed}\n', { mode: 0o600 });
  emit({}, false);
  fs.truncateSync(file, fs.statSync(file).size - 1);
  const read = createFinishStatusReader(root);
  assert.equal(await read(now), null);

  const writer = fs.openSync(file, 'a');
  t.after(() => fs.closeSync(writer));
  const run = await read(now);
  assert.deepEqual(run, { runId: path.basename(file, '.jsonl'), state: 'unknown' });
  assert.match(renderFinishStatus(run), /unknown stage$/);

  fs.appendFileSync(writer, '\n');
  assert.equal((await read(now))?.stage, 'review');
});

test('watch keeps a valid running label after a malformed update', async (t) => {
  const { root, now, emit } = fixture(t);
  emit({});
  emit({ label: { text: 'invalid' } });
  assert.equal((await createFinishStatusReader(root)(now))?.label, 'AI review');
});

test('watch ignores failed records with invalid stage or progress', async (t) => {
  const { root, now, emit } = fixture(t);
  emit({});
  emit({ state: 'failed', stage: undefined });
  emit({ state: 'failed', index: 0 });
  emit({ kind: 'heartbeat', detail: 'still waiting for Codex' });
  assert.equal((await createFinishStatusReader(root)(now))?.waitingFor, 'still waiting for Codex');
});

test('preflight failure keeps another stage visible while the finish writer is active', async (t) => {
  const { root, now, emit } = fixture(t);
  emit({ stage: 'prepare', state: 'complete' });
  emit({ stage: 'preflight', state: 'failed' });
  const status = await createFinishStatusReader(root)(now);
  assert.equal(status?.stage, 'prepare');
  assert.equal(status?.state, 'complete');
});

test('watch keeps a live run after a record with an invalid timestamp object', async (t) => {
  const { root, now, emit } = fixture(t);
  emit({ detail: 'waiting for Codex' });
  emit({ timestamp: { toString: null } });
  assert.equal((await createFinishStatusReader(root)(now))?.waitingFor, 'waiting for Codex');
});

test('watch honors an oversized complete finish record while the writer still owns the journal', async (t) => {
  const { root, now, emit } = fixture(t);
  emit({});
  emit({ state: 'finished', detail: '界'.repeat(200 * 1024) });
  assert.equal(await createFinishStatusReader(root)(now), null);
});

test('watch skips records over its memory limit and resumes at the next newline', async (t) => {
  const { root, now, emit } = fixture(t);
  emit({ detail: 'waiting for review' });
  emit({ state: 'finished', detail: '界'.repeat(1024 * 1024) });
  emit({ detail: 'waiting for CI' });
  assert.equal((await createFinishStatusReader(root)(now))?.waitingFor, 'waiting for CI');
});

test('watch keeps a live update after a complete record that cannot be decoded', async (t) => {
  const { root, file, now, emit } = fixture(t);
  const recordSize = 512 * 1024;
  emit({ detail: 'waiting for review' });
  fs.appendFileSync(file, ' '.repeat(recordSize) + '\n');
  emit({ detail: 'waiting for CI' });

  const bufferToString = Buffer.prototype.toString;
  t.mock.method(Buffer.prototype, 'toString', function (...args) {
    if (this.length === recordSize) throw new RangeError('Cannot create a string this long');
    return bufferToString.apply(this, args);
  });
  assert.equal((await createFinishStatusReader(root)(now))?.waitingFor, 'waiting for CI');
});

test('watch reads only the tail of a successful finish and reuses the result', async (t) => {
  const { root, now, emit } = fixture(t);
  emit({ detail: 'x'.repeat(256 * 1024) });
  emit({ state: 'finished' });
  const readSync = fs.readSync;
  const positions = [];
  t.mock.method(fs, 'readSync', (...args) => {
    positions.push(args[4]);
    return readSync(...args);
  });
  const read = createFinishStatusReader(root);
  assert.equal(await read(now), null);
  assert.equal(await read(now + 1000), null);
  assert.equal(positions.length, 1);
  assert.ok(positions[0] > 0);
});

test('watch keeps a recent failure outside the tail after its writer exits', async (t) => {
  const { root, file, now, emit } = fixture(t, 2147483647);
  const failure = { stage: 'preflight', state: 'failed', index: 2, label: 'Local preflight' };
  const detail = 'Failed tests: detects the failing test';
  emit({ ...failure, kind: 'preflight-test-summary', detail });
  fs.appendFileSync(file, ' '.repeat(256 * 1024) + '\n');
  emit({ ...failure, detail: 'local preflight failed' });
  const staleMtime = new Date(now - 66_000);
  fs.utimesSync(file, staleMtime, staleMtime);

  const readSync = fs.readSync;
  const positions = [];
  t.mock.method(fs, 'readSync', (...args) => {
    positions.push(args[4]);
    return readSync(...args);
  });
  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.failureDetail, detail);
  assert.ok(positions.includes(0));
  positions.length = 0;
  assert.equal((await read(now + 1000))?.failureDetail, detail);
  assert.ok(positions.every((position) => position > 0));
  assert.equal(await read(now + 60_001), null);
});

test('watch displays a fresh failure with a preserved old mtime outside the PID probe batch', async (t) => {
  const { root, file, now, emit } = fixture(t, 2147483647);
  for (let offset = 1; offset <= 40; offset += 1) {
    const other = fixture(t, 2147483647, now + offset);
    other.emit({ state: 'finished' });
    fs.renameSync(other.file, path.join(path.dirname(file), path.basename(other.file)));
  }
  emit({
    stage: 'preflight',
    state: 'failed',
    kind: 'preflight-test-summary',
    detail: 'Failed tests'
  });
  const staleMtime = new Date(now - 66_000);
  fs.utimesSync(file, staleMtime, staleMtime);
  assert.equal((await createFinishStatusReader(root)(now))?.failureDetail, 'Failed tests');
});

test('a later finish closes a failed run in both short and truncated journals', async (t) => {
  const { root, file, now, emit } = fixture(t, 2147483647);
  const failure = { stage: 'preflight', state: 'failed' };
  emit({ ...failure, kind: 'preflight-test-summary', detail: 'Failed tests: fixture' });
  emit(failure);
  const read = createFinishStatusReader(root);
  assert.equal((await read(now))?.state, 'failed');
  const prior = fs.readFileSync(file, 'utf8');
  emit({ state: 'finished' });
  const short = await read(now);
  fs.writeFileSync(file, prior + ' '.repeat(256 * 1024) + '\n');
  emit({ state: 'finished' });
  assert.equal(await read(now), null);
  assert.equal(short, null);
});

test('watch recovers a failed run heartbeat outside the journal tail', async (t) => {
  const { root, file, now, emit } = fixture(t, 2147483647);
  const failure = { stage: 'preflight', state: 'failed', index: 2, label: 'Local preflight' };
  emit({ kind: 'heartbeat' });
  emit({ state: 'complete' });
  fs.appendFileSync(file, ' '.repeat(256 * 1024) + '\n');
  emit({ kind: 'heartbeat', timestamp: new Date(now + 50).toISOString() });
  emit({ ...failure, kind: 'preflight-test-summary', detail: 'Failed tests: fixture' });
  emit(failure);

  const run = await createFinishStatusReader(root)(now + 100);
  assert.equal(run.state, 'failed');
  assert.equal(run.lastHeartbeatAt, new Date(now).toISOString());
  assert.equal(run.lastHeartbeatAgeMs, 100);
});

test('native Windows watch explains the WSL requirement instead of waiting forever', () => {
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      `
    require(${JSON.stringify(require.resolve('../package/gitguardex/src/git'))}).resolveRepoRoot = () => {
      throw new Error('repository access attempted');
    };
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const { watchFinishStatus } = require(${JSON.stringify(require.resolve('../package/gitguardex/src/finish/status-watch'))});
    watchFinishStatus({ json: true }).catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
  `
    ],
    { encoding: 'utf8', timeout: 1000 }
  );
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /use WSL on Windows/);
});

test('interactive watch clips wide characters before they can wrap', () => {
  assert.equal(clipWatchLine('abc漢字', 6), 'abc漢…');
  assert.equal(clipWatchLine('漢字', 4), '漢字');
});

test('interactive watch keeps idle, scanning, and unknown distinct in narrow summaries', () => {
  const statuses = [null, { state: 'scanning' }, { state: 'unknown', historyLimited: true }];
  for (const width of [1, 8, 24]) {
    const summaries = statuses.map((run) => renderFinishStatus(run, '\n  ', width));
    assert.deepEqual(
      summaries.map((summary) => clipWatchLine(summary, width)),
      summaries
    );
    assert.equal(new Set(summaries).size, statuses.length);
    if (width === 24) assert.deepEqual(summaries, ['idle', 'scanning', 'unknown']);
  }
  assert.match(renderFinishStatus(statuses[2]), /unknown stage.*older history unchecked/);
});

test('interactive watch keeps heartbeat age and failure visible in narrow summaries', () => {
  const run = {
    index: 4,
    total: 8,
    label: 'AI review',
    state: 'running',
    stageElapsedMs: 17_000,
    lastHeartbeatAgeMs: 2_000
  };
  for (const [status, width] of [
    [run, 24],
    [{ ...run, state: 'failed', failureDetail: 'See test log' }, 12]
  ]) {
    const [summary] = renderFinishStatus(status, '\n  ', width).split('\n');
    assert.equal(clipWatchLine(summary, width), summary);
    assert.match(summary, /00:02/);
    if (status.state === 'failed') assert.match(summary, /failed/);
  }
  const [failure] = renderFinishStatus(
    { ...run, state: 'failed', failureDetail: 'See test log' },
    '\n  ',
    6
  ).split('\n');
  assert.equal(failure, 'failed');
});

test('interactive watch prioritizes the wait reason and failure detail on narrow terminals', () => {
  const run = {
    index: 4,
    total: 8,
    label: 'AI review',
    state: 'running',
    stageElapsedMs: 17_000,
    lastHeartbeatAgeMs: 2_000,
    historyLimited: true,
    scanLimited: true
  };
  for (const status of [
    { ...run, waitingFor: 'Waiting for CI' },
    { ...run, failureDetail: 'Failed tests' }
  ]) {
    const expected = `  ${status.waitingFor ?? status.failureDetail}`;
    const width = expected.length;
    const [, detail] = renderFinishStatus(status, '\n  ', width).split('\n');
    assert.equal(clipWatchLine(detail, width), expected);
  }
});

test('macOS watch distinguishes failed probes and cancels in-flight probes together', async (t) => {
  const { root, file, now, emit } = fixture(t);
  emit({});
  const other = fixture(t, process.pid, now + 1);
  other.emit({});
  fs.renameSync(other.file, path.join(path.dirname(file), path.basename(other.file)));
  const modulePath = require.resolve('../package/gitguardex/src/finish/status-watch');
  const originalModule = require.cache[modulePath];
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => {
    require.cache[modulePath] = originalModule;
    Object.defineProperty(process, 'platform', platform);
  });
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const controller = new AbortController();
  let cancelled = 0;
  let probeError;
  let probedDevice;
  const journal = fs.statSync(file);
  const execFile = t.mock.method(
    require('node:child_process'),
    'execFile',
    (_file, _args, { signal }, callback) => {
      if (probeError) {
        callback(probeError, '', '');
        return;
      }
      if (probedDevice !== undefined) {
        const flags = fs.constants.O_APPEND.toString(16);
        const device = probedDevice.toString(16);
        callback(null, `f18\naw\nG0x${flags}\nD0x${device}\ni${journal.ino}\n`, '');
        return;
      }
      signal.addEventListener(
        'abort',
        () => {
          cancelled++;
          callback(new Error('aborted'));
        },
        { once: true }
      );
    }
  );
  delete require.cache[modulePath];
  const read = require(modulePath).createFinishStatusReader(root, controller.signal);
  const refresh = read(now);
  assert.equal(execFile.mock.callCount(), 2);
  controller.abort();
  assert.equal(await refresh, null);
  assert.equal(cancelled, 2);

  const readWithoutAbort = require(modulePath).createFinishStatusReader(root);
  probedDevice = journal.dev;
  assert.equal((await readWithoutAbort(now))?.stage, 'review');
  probedDevice = journal.dev + 1;
  assert.equal(await readWithoutAbort(now), null);
  probeError = Object.assign(new Error('no matching descriptor'), { code: 1 });
  assert.equal(await readWithoutAbort(now), null);
  for (const fields of [{ code: 'ENOENT' }, { killed: true, signal: 'SIGKILL' }]) {
    probeError = Object.assign(new Error('could not check ownership'), fields);
    assert.deepEqual(await readWithoutAbort(now), { state: 'scanning', scanLimited: true });
  }
});

test('watch rejects combinations with strict and verbose scan options', () => {
  for (const flag of ['--strict', '--verbose']) {
    const result = spawnSync(
      process.execPath,
      [
        path.join(__dirname, '../package/gitguardex/bin/multiagent-safety.js'),
        'status',
        '--watch',
        flag
      ],
      { encoding: 'utf8', timeout: 5000 }
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /--watch cannot be combined with --(strict|verbose)/);
  }
});

test('watch keeps exit status 130 when a pending stdout write fails after Ctrl-C', () => {
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      `
    const { Writable } = require('node:stream');
    require(${JSON.stringify(require.resolve('../package/gitguardex/src/git'))}).resolveRepoRoot = () => process.cwd();
    const { watchFinishStatus } = require(${JSON.stringify(require.resolve('../package/gitguardex/src/finish/status-watch'))});
    const stdout = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        setImmediate(() => {
          process.emit('SIGINT');
          setImmediate(() => callback(Object.assign(new Error('broken pipe'), { code: 'EPIPE' })));
        });
      }
    });
    Object.defineProperty(process, 'stdout', { value: stdout });
    watchFinishStatus({ json: true });
  `
    ],
    { stdio: 'inherit', timeout: 5000 }
  );
  assert.ifError(result.error);
  assert.equal(result.status, 130);
});

test('interactive watch keeps details after reflow to one row and restores the terminal', (t) => {
  const { root, file, emit } = fixture(t);
  emit({ stage: 'preflight', index: 2, label: 'Local preflight', detail: 'waiting for tests' });
  const outputPath = path.join(root, 'stdout');
  const outputFd = fs.openSync(outputPath, 'w');
  t.after(() => fs.closeSync(outputFd));
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      `
    const { Writable } = require('node:stream');
    const fs = require('node:fs');
    const file = ${JSON.stringify(file)};
    const output = process.stdout;
    require(${JSON.stringify(require.resolve('../package/gitguardex/src/git'))}).resolveRepoRoot = () => ${JSON.stringify(root)};
    const { watchFinishStatus } = require(${JSON.stringify(require.resolve('../package/gitguardex/src/finish/status-watch'))});
    let frames = 0;
    const stdout = new Writable({
      write(chunk, _encoding, callback) {
        setImmediate(() => {
          if (++frames === 1) {
            stdout.columns = 160;
            stdout.rows = 1;
          }
          if (frames === 2) {
            const event = JSON.parse(fs.readFileSync(file, 'utf8'));
            Object.assign(event, {
              kind: 'preflight-test-summary', state: 'failed', detail: 'Failed tests',
              timestamp: new Date().toISOString()
            });
            fs.appendFileSync(file, JSON.stringify(event) + '\\n');
          }
          if (frames === 3) process.emit('SIGINT');
          output.write(chunk, callback);
        });
      }
    });
    stdout.isTTY = true;
    Object.defineProperty(process, 'stdout', { value: stdout });
    watchFinishStatus({ json: false });
  `
    ],
    { stdio: ['ignore', outputFd, 'inherit'], timeout: 5000 }
  );
  assert.ifError(result.error);
  assert.equal(result.status, 130);
  const [enter, twoRows, running, failed] = fs
    .readFileSync(outputPath, 'utf8')
    .split('\x1b[2J\x1b[H');
  assert.equal(enter, '\x1b[?1049h');
  assert.match(twoRows, /\n\r  waiting for tests$/);
  assert.match(running, /^GITGUARDEX FINISH[^\n]*waiting for tests$/);
  assert.match(failed, /^GITGUARDEX FINISH[^\n]* failed[^\n]*Failed tests\x1b\[\?1049l$/);
});

test('interactive watch exits on signals even if stdout stops accepting writes', (t) => {
  const { root } = fixture(t);
  for (const [signal, status] of [
    ['SIGINT', 130],
    ['SIGTERM', 143]
  ]) {
    const result = spawnSync(
      process.execPath,
      [
        '-e',
        `
      const { Writable } = require('node:stream');
      require(${JSON.stringify(require.resolve('../package/gitguardex/src/git'))}).resolveRepoRoot = () => ${JSON.stringify(root)};
      const { watchFinishStatus } = require(${JSON.stringify(require.resolve('../package/gitguardex/src/finish/status-watch'))});
      const stdout = new Writable({
        write() { setImmediate(() => process.emit(${JSON.stringify(signal)})); }
      });
      stdout.isTTY = true;
      Object.defineProperty(process, 'stdout', { value: stdout });
      setInterval(() => {}, 1000); // Keep the child alive while the write is pending.
      watchFinishStatus({ json: false });
    `
      ],
      { timeout: 2000, killSignal: 'SIGKILL' }
    );
    assert.ifError(result.error);
    assert.equal(result.status, status);
  }
});

test('interactive watch restores stdout before a repeated signal can terminate it', (t) => {
  const { root } = fixture(t);
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      `
    const { Writable } = require('node:stream');
    require(${JSON.stringify(require.resolve('../package/gitguardex/src/git'))}).resolveRepoRoot = () => ${JSON.stringify(root)};
    const { watchFinishStatus } = require(${JSON.stringify(require.resolve('../package/gitguardex/src/finish/status-watch'))});
    const output = process.stdout;
    const stdout = new Writable({
      write(chunk, encoding, callback) {
        if (String(chunk) === '\\x1b[?1049l') {
          process.kill(process.pid, 'SIGTERM');
          setTimeout(() => output.write(chunk, callback), 50);
        } else {
          process.emit('SIGTERM');
          callback();
        }
      }
    });
    stdout.isTTY = true;
    Object.defineProperty(process, 'stdout', { value: stdout });
    watchFinishStatus({ json: false });
  `
    ],
    { encoding: 'utf8', timeout: 5000 }
  );
  assert.ifError(result.error);
  assert.equal(result.status, 143);
  assert.equal(result.stdout, '\x1b[?1049l');
});

test('watch reports elapsed time, last heartbeat, and exact wait reason from the journal', async (t) => {
  const { root, file, now, emit } = fixture(t);
  const waitReason = 'round 1 via  Codex';
  emit({ detail: waitReason });
  emit({
    kind: 'heartbeat',
    elapsedMs: 15_000,
    timestamp: new Date(now + 15_000).toISOString()
  });
  fs.appendFileSync(file, '{"partial":');
  const read = createFinishStatusReader(root);
  const active = await read(now + 17_000);
  assert.equal(active.stageElapsedMs, 17_000);
  assert.equal(active.lastHeartbeatAgeMs, 2000);
  assert.equal(JSON.parse(JSON.stringify({ finish: active })).finish.waitingFor, waitReason);
  assert.match(
    renderFinishStatus(active),
    /elapsed 00:17 · heartbeat 00:02 ago · round 1 via Codex/
  );
  const [summary, detail] = renderFinishStatus(
    { ...active, label: 'Long stage label '.repeat(5) },
    '\n  ',
    79
  ).split('\n');
  assert.equal(clipWatchLine(summary, 79), summary);
  assert.match(summary, /elapsed 00:17 · heartbeat 00:02 ago$/);
  assert.equal(detail.trim(), 'round 1 via Codex');
  fs.appendFileSync(file, 'true}\n');
  emit({ detail: 'round 2 via Codex', timestamp: new Date(now + 16_000).toISOString() });
  emit({ state: '\x1b[2J', timestamp: new Date(now + 16_500).toISOString() });
  const updated = await read(now + 17_000);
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
  assert.equal((await read(now + 20_000)).stage, 'ci');
  emit({ stage: 'cleanup', state: 'finished' });
  assert.equal(await read(), null);
});

test(
  'gx status --watch --json finds the primary journal from a linked worktree and stops on Ctrl-C',
  { timeout: 5000, skip: process.platform === 'win32' },
  async (t) => {
    const { root, emit } = fixture(t);
    execFileSync('git', ['init', '-q', root], { stdio: 'inherit' });
    const linked = path.join(root, 'linked');
    execFileSync('git', ['-C', root, 'worktree', 'add', '-q', '--orphan', '-b', 'linked', linked], {
      stdio: 'inherit'
    });
    emit({ detail: '' });
    const child = spawn(
      process.execPath,
      [
        path.join(__dirname, '../package/gitguardex/bin/multiagent-safety.js'),
        'status',
        '--watch',
        '--json'
      ],
      { cwd: linked, stdio: ['ignore', 'pipe', 'pipe'] }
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
    const detail = 'waiting for Codex and '.repeat(10) + 'GitHub checks';
    emit({ detail, kind: 'heartbeat', elapsedMs: 200 });
    const refreshed = await snapshot();
    assert.equal(refreshed.finish.waitingFor, detail);
    assert.ok(renderFinishStatus(refreshed.finish).endsWith(detail.slice(0, 180)));
    assert.ok(refreshed.finish.lastHeartbeatAt);
    child.kill('SIGINT');
    assert.deepEqual(await closed, [130, null]);
  }
);
