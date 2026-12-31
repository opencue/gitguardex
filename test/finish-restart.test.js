const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('two PRs can retry finish after a worker is killed at different gates', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-finish-restart-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worker = path.join(__dirname, '../scripts/fixtures/finish-restart-worker.js');
  const file = (number) => path.join(root, `pr-${number}.json`);
  const read = (number) => JSON.parse(fs.readFileSync(file(number), 'utf8'));
  const write = (number, state) => fs.writeFileSync(file(number), JSON.stringify(state));
  const update = (number, patch) => write(number, { ...read(number), ...patch });
  const run = (number, interrupt = '') => {
    const result = spawnSync(process.execPath, [worker, root, String(number), interrupt], {
      encoding: 'utf8',
      timeout: 10_000
    });
    assert.ifError(result.error);
    return result;
  };
  const succeeds = (number) => {
    const result = run(number);
    assert.equal(result.status, 0, result.stderr);
  };
  const blocks = (number, message) => {
    const result = run(number);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.ok(read(number).events.every((event) => !event.startsWith('merge:')));
  };
  const initial = { head: 'head-1', base: 'base-1', draft: true, events: [] };
  write(41, { ...initial, visibleHead: 'head-0', ci: 'green' });
  write(42, { ...initial, ci: 'pending' });

  // PR 41 is killed after its push, before GitHub shows the new head.
  const first = run(41, 'after-push');
  assert.equal(first.signal, 'SIGKILL', first.stderr);
  assert.deepEqual(read(41).events, []);
  succeeds(41);
  assert.deepEqual(read(41).events, [
    'seen:head-1',
    'ready',
    'test:head-1',
    'ci:green',
    'merge:head-1:base-1'
  ]);

  // PR 42 is killed while its checks run. A retry does not promote it again.
  assert.equal(run(42, 'during-ci').signal, 'SIGKILL');
  assert.deepEqual(read(42).events, ['ready', 'test:head-1', 'ci:pending']);

  // Green checks cannot override a manual approval requirement.
  update(42, { ci: 'approval-required' });
  blocks(42, /required reviews or conversations are unresolved/);

  // A new head and base need their own checks, not another round of anything.
  update(42, { head: 'head-2', base: 'base-2', ci: 'green' });
  succeeds(42);
  assert.deepEqual(read(42).events.slice(-3), ['test:head-2', 'ci:green', 'merge:head-2:base-2']);
  assert.equal(read(42).events.filter((event) => event.startsWith('merge:')).length, 1);
});
