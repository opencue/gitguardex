const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { spawnSync } = require('node:child_process');
const { sweepSnapshots } = require('../package/gitguardex/src/land');

test('removes the checkouts of landings that were killed, and no others', (t) => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'gx-sweep-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  const names = [
    `gx-remote-${gone}-abc`,
    `gx-remote-${process.pid}-abc`,
    'gx-remote-AbC123',
    'other'
  ];
  for (const name of names) fs.mkdirSync(path.join(dir, name, 'checkout'), { recursive: true });
  sweepSnapshots(dir);
  assert.deepEqual(fs.readdirSync(dir).sort(), names.slice(1).sort());
});
