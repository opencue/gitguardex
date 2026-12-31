'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert');
const { waitForMainHealth, mainBlocked } = require('../package/gitguardex/src/land/main-health');

const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-health-cache-'));
const previousCache = process.env.XDG_CACHE_HOME;
process.env.XDG_CACHE_HOME = cache;
test.after(() => {
  if (previousCache === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = previousCache;
  cleanup(cache);
});

const BASE = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const MOVED = 'c'.repeat(40);

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gx-main-health-'));
}

function writeIncident(dir, overrides = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const incident = {
    base: BASE,
    status: 'MAIN_BLOCKED',
    kind: 'rebase',
    owner: 'ci',
    updatedAt: Date.now(),
    ...overrides
  };
  fs.writeFileSync(path.join(dir, BASE + '.json'), JSON.stringify(incident));
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

test('proceeds when there is no incident file', async () => {
  const dir = makeDir();
  try {
    const result = await waitForMainHealth({
      base: BASE,
      dir,
      readTip: () => BASE,
      sleep: 0,
      attempts: 1
    });
    assert.strictEqual(result, 'proceed');
  } finally {
    cleanup(dir);
  }
});

test('blocks a mismatched record at the requested base', async () => {
  const dir = makeDir();
  try {
    writeIncident(dir, { base: OTHER });
    const result = await waitForMainHealth({
      base: BASE,
      dir,
      readTip: () => BASE,
      sleep: 0,
      attempts: 1
    });
    assert.strictEqual(result, 'blocked');
  } finally {
    cleanup(dir);
  }
});

test('proceeds when the incident is older than 2 hours', async () => {
  const dir = makeDir();
  try {
    writeIncident(dir, { updatedAt: Date.now() - 3 * 60 * 60 * 1000 });
    const result = await waitForMainHealth({
      base: BASE,
      dir,
      readTip: () => BASE,
      sleep: 0,
      attempts: 1
    });
    assert.strictEqual(result, 'proceed');
  } finally {
    cleanup(dir);
  }
});

test('proceeds when the incident status is not active', async () => {
  const dir = makeDir();
  try {
    writeIncident(dir, { status: 'READY' });
    const result = await waitForMainHealth({
      base: BASE,
      dir,
      readTip: () => BASE,
      sleep: 0,
      attempts: 1
    });
    assert.strictEqual(result, 'proceed');
  } finally {
    cleanup(dir);
  }
});

test('proceeds when the incident resolves while waiting', async () => {
  const dir = makeDir();
  try {
    writeIncident(dir, { status: 'MAIN_BLOCKED', updatedAt: Date.now() - 1000 });
    let calls = 0;
    const result = await waitForMainHealth({
      base: BASE,
      dir,
      sleep: 0,
      attempts: 5,
      readTip: () => {
        calls += 1;
        if (calls === 2) {
          fs.writeFileSync(
            path.join(dir, BASE + '.json'),
            JSON.stringify({
              base: BASE,
              status: 'READY',
              kind: 'rebase',
              owner: 'ci',
              updatedAt: Date.now()
            })
          );
        }
        return BASE;
      }
    });
    assert.strictEqual(result, 'proceed');
    assert.ok(calls >= 2, 'readTip should be called at least twice');
  } finally {
    cleanup(dir);
  }
});

test('moved when the tip changes while waiting', async () => {
  const dir = makeDir();
  try {
    writeIncident(dir);
    let calls = 0;
    const result = await waitForMainHealth({
      base: BASE,
      dir,
      sleep: 0,
      attempts: 5,
      readTip: () => (calls++ === 0 ? BASE : MOVED)
    });
    assert.strictEqual(result, 'moved');
  } finally {
    cleanup(dir);
  }
});

test('blocked when attempts run out', async () => {
  const dir = makeDir();
  try {
    writeIncident(dir);
    const result = await waitForMainHealth({
      base: BASE,
      dir,
      sleep: 0,
      attempts: 3,
      readTip: () => BASE
    });
    assert.strictEqual(result, 'blocked');
  } finally {
    cleanup(dir);
  }
});

test('throws when base is not a lowercase 40 hex OID', async () => {
  const dir = makeDir();
  try {
    await assert.rejects(
      waitForMainHealth({ base: 'not-an-oid', dir, readTip: () => BASE, sleep: 0, attempts: 1 }),
      /base must be a full lowercase 40 hex OID/
    );
  } finally {
    cleanup(dir);
  }
});

test('defaults the state dir to XDG_STATE_HOME/gitguardex/main-health', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-main-health-root-'));
  const dir = path.join(root, 'gitguardex', 'main-health');
  const prev = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = root;
  try {
    writeIncident(dir, { status: 'AUTO_FIXING' });
    let readTipCalled = false;
    const result = await waitForMainHealth({
      base: BASE,
      readTip: () => {
        readTipCalled = true;
        return BASE;
      },
      sleep: 0,
      attempts: 1
    });
    assert.strictEqual(result, 'blocked');
    assert.strictEqual(readTipCalled, true);
  } finally {
    if (prev === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prev;
    cleanup(root);
  }
});

test('sanitizes output said on the terminal', async () => {
  const dir = makeDir();
  const said = [];
  try {
    writeIncident(dir, {
      owner: '\u001b[31mroot\u001b[0m\nevil',
      kind: 'rebase\u0007bell'
    });
    const result = await waitForMainHealth({
      base: BASE,
      dir,
      sleep: 0,
      attempts: 2,
      readTip: () => MOVED,
      say: (text) => said.push(text)
    });
    assert.strictEqual(result, 'moved');
    assert.ok(said.length > 0, 'say must be called at least once');
    for (const s of said) {
      assert.ok(!s.includes('\u001b['), 'ANSI escape must be stripped');
      assert.ok(!s.includes('\u0007'), 'BEL must be stripped');
      assert.ok(!s.includes('\n'), 'newline must be trimmed or sanitized');
    }
  } finally {
    cleanup(dir);
  }
});

test('a failed fetch must not look like a changed base', async () => {
  const dir = makeDir();
  try {
    writeIncident(dir);
    await assert.rejects(
      waitForMainHealth({
        base: BASE,
        dir,
        sleep: 0,
        attempts: 2,
        readTip: () => {
          throw new Error('fetch failed');
        }
      }),
      /fetch failed/
    );
  } finally {
    cleanup(dir);
  }
});
test('a second blocked tip, broken record or invalid tip does not release a waiter', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir);
  const opts = { dir, base: BASE, attempts: 1 };
  fs.writeFileSync(
    path.join(dir, MOVED + '.json'),
    JSON.stringify({
      base: MOVED,
      status: 'MAIN_BLOCKED',
      updatedAt: Date.now()
    })
  );
  assert.strictEqual(await waitForMainHealth({ ...opts, readTip: () => MOVED }), 'blocked');
  await assert.rejects(waitForMainHealth({ ...opts, readTip: () => '' }), /resolve base/);
  assert.strictEqual(
    await waitForMainHealth({
      ...opts,
      readTip() {
        fs.writeFileSync(path.join(dir, BASE + '.json'), '{');
        return BASE;
      }
    }),
    'blocked'
  );
});

test('only a valid resolution releases a known incident on the same tip', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  for (const update of [
    { status: 'READY', updatedAt: Date.now() - 60_000 },
    { status: 'READY', updatedAt: String(Date.now()) },
    { status: 'READY', updatedAt: Date.now() + 60_000 },
    { status: 'RECHECK' },
    { status: 'NO_RESULT' },
    { status: 'DISABLED' }
  ]) {
    writeIncident(dir);
    const result = await waitForMainHealth({
      base: BASE,
      dir,
      attempts: 1,
      readTip() {
        writeIncident(dir, update);
        return BASE;
      }
    });
    assert.strictEqual(result, 'blocked');
  }
});

test('a malformed or rechecking replacement tip cannot release a waiter', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir);
  for (const record of [
    null,
    {},
    { base: BASE, status: 'READY' },
    { status: 'RECHECK' },
    { status: 'UNKNOWN' },
    { status: 'MAIN_BLOCKED', updatedAt: 'bad' }
  ]) {
    const next = record && { base: MOVED, updatedAt: Date.now(), ...record };
    fs.writeFileSync(path.join(dir, MOVED + '.json'), JSON.stringify(next));
    assert.strictEqual(
      await waitForMainHealth({
        base: BASE,
        dir,
        attempts: 1,
        readTip: () => MOVED
      }),
      'blocked'
    );
  }
});

test('a retry cannot treat a fresh unresolved check as ready', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  for (const status of ['NO_RESULT', 'DISABLED', 'RECHECK']) {
    writeIncident(dir, { status });
    assert.strictEqual(
      await waitForMainHealth({
        dir,
        base: BASE,
        attempts: 1,
        readTip: () => BASE
      }),
      'blocked'
    );
  }
});

test('returning to an earlier blocked tip retains its evidence', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir);
  fs.writeFileSync(
    path.join(dir, MOVED + '.json'),
    JSON.stringify({
      base: MOVED,
      status: 'AUTO_FIXING',
      updatedAt: Date.now()
    })
  );
  const tips = [MOVED, BASE];
  assert.strictEqual(
    await waitForMainHealth({
      dir,
      base: BASE,
      attempts: 2,
      sleep: 0,
      readTip() {
        writeIncident(dir, { status: 'READY', updatedAt: Date.now() - 60_000 });
        return tips.shift();
      }
    }),
    'blocked'
  );
});

test('only the named repair may pass a queued blocker; retries retain evidence', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const owner = 'agent/me/main-health-repair-abcd';
  writeIncident(dir, { owner, updatedAt: Date.now() - 1000 });
  assert.strictEqual(mainBlocked(BASE, owner, dir), false);
  assert.strictEqual(mainBlocked(BASE, owner + '-other', dir), true);
  const retry = () => waitForMainHealth({ dir, base: BASE, attempts: 1, readTip: () => BASE });
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(await retry(), 'blocked');
  writeIncident(dir, { status: 'READY', updatedAt: Date.now() - 60_000 });
  assert.strictEqual(await retry(), 'blocked');
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(await retry(), 'proceed');
});

test('resolution retires the observed blocker even after state cleanup', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const base = 'a'.repeat(64);
  const file = path.join(dir, base + '.json');
  const update = (status, updatedAt = Date.now()) =>
    fs.writeFileSync(file, JSON.stringify({ base, status, updatedAt }));
  update('MAIN_BLOCKED', Date.now() - 10);
  assert.strictEqual(mainBlocked(base, 'ordinary', dir), true);
  update('READY');
  assert.strictEqual(mainBlocked(base, 'ordinary', dir), false);
  fs.unlinkSync(file);
  assert.strictEqual(mainBlocked(base, 'ordinary', dir), false);
});

test('a late observer cannot resurrect an incident after READY cleanup', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  writeIncident(dir, { status: 'READY', updatedAt: now });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  const markers = path.join(dir, 'observed');
  fs.mkdirSync(path.join(markers, BASE + '.' + String(now - 500)), { recursive: true });
  fs.mkdirSync(path.join(markers, BASE + '.' + String(now + 60000)), { recursive: true });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a same-millisecond blocker survives state removal; expired other tips are pruned', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const updatedAt = Date.now();
  writeIncident(dir, { status: 'READY', updatedAt });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  writeIncident(dir, { status: 'MAIN_BLOCKED', updatedAt });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  writeIncident(dir, { status: 'READY', updatedAt });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  const expired = path.join(dir, 'observed', OTHER + '.' + (updatedAt - 86400000));
  fs.mkdirSync(expired);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  assert.strictEqual(fs.existsSync(expired), false);
});

test('an unrelated nonempty expired marker does not break health checks', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  fs.mkdirSync(path.join(dir, 'observed', OTHER + '.1', 'unrelated'), { recursive: true });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a live waiter remembers its blocker across complete state removal', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir);
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    attempts: 1,
    readTip() {
      cleanup(dir);
      return BASE;
    }
  });
  assert.strictEqual(result, 'blocked');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('future marker files are removed before their timestamps become valid', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  for (const suffix of ['', '.ready']) {
    const marker = path.join(dir, 'observed', BASE + '.' + (Date.now() + 60000) + suffix);
    fs.mkdirSync(marker, { recursive: true });
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
    assert.strictEqual(fs.existsSync(marker), false);
  }
});

test('unexpected future entries are quarantined without deleting their contents', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const folder = path.join(dir, 'observed');
  const name = BASE + '.' + (Date.now() + 60000);
  fs.mkdirSync(path.join(folder, name, 'child'), { recursive: true });
  fs.writeFileSync(path.join(folder, name + '.ready'), 'other');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  const names = fs.readdirSync(folder);
  assert.strictEqual(names.length, 2);
  assert.ok(names.every((entry) => entry.includes('.invalid-')));
});

test('ordinary files and symlinks are not resolution evidence', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  writeIncident(dir, { updatedAt: now - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  const folder = path.join(dir, 'observed');
  fs.writeFileSync(path.join(folder, BASE + '.' + now + '.ready'), '');
  fs.symlinkSync(dir, path.join(folder, BASE + '.' + (now - 1) + '.ready'), 'junction');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a symlink cannot suppress a blocker and malformed updates restore evidence', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  const folder = path.join(dir, 'observed');
  fs.mkdirSync(folder);
  fs.symlinkSync(dir, path.join(folder, BASE + '.' + now), 'junction');
  writeIncident(dir, { updatedAt: now });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    attempts: 1,
    readTip() {
      cleanup(dir);
      writeIncident(dir, { base: OTHER });
      return BASE;
    }
  });
  assert.strictEqual(result, 'blocked');
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a rejected resolution remains invalid after its date arrives', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  writeIncident(dir, { updatedAt: now - 1000 });
  const marker = path.join(dir, 'observed', BASE + '.' + now + '.ready');
  fs.mkdirSync(marker, { recursive: true });
  fs.mkdirSync(marker + '.rejected');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('cross-tip scans retire future resolutions but preserve rejection and blocker evidence', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const folder = path.join(dir, 'observed');
  const now = Date.now();
  const future = path.join(folder, OTHER + '.' + (now + 60000) + '.ready');
  fs.mkdirSync(future, { recursive: true });
  fs.mkdirSync(future + '.rejected');
  fs.writeFileSync(path.join(folder, BASE + '.' + now + '.rejected'), '');
  writeIncident(dir, { updatedAt: now });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  assert.strictEqual(fs.existsSync(future), false);
  assert.strictEqual(fs.existsSync(future + '.rejected'), true);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a future READY report cannot mature into a valid resolution', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { status: 'READY', updatedAt: now + 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 2000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a mismatched future report cannot poison the requested tip', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const updatedAt = now + 1000;
  writeIncident(dir, { base: OTHER, status: 'READY', updatedAt });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => updatedAt + 1);
  writeIncident(dir, { status: 'READY', updatedAt });
  // The fake publication clock also applies to the new inode's metadata.
  const published = new Date(Date.now());
  fs.utimesSync(path.join(dir, BASE + '.json'), published, published);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a rejected report survives a read-only observation folder but expires', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const updatedAt = now + 1000;
  writeIncident(dir, { status: 'READY', updatedAt });
  const mkdir = fs.mkdirSync;
  const mock = t.mock.method(fs, 'mkdirSync', (file, options) => {
    if (file.startsWith(path.join(dir, 'observed')))
      throw Object.assign(new Error('read-only'), { code: 'EROFS' });
    return mkdir(file, options);
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  Date.now.mock.mockImplementation(() => updatedAt + 1);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => updatedAt + 7200001);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('all blocked tips survive a state reset while polling a different tip', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir);
  fs.writeFileSync(
    path.join(dir, MOVED + '.json'),
    JSON.stringify({
      base: MOVED,
      status: 'MAIN_BLOCKED',
      updatedAt: Date.now()
    })
  );
  let poll = 0;
  assert.strictEqual(
    await waitForMainHealth({
      dir,
      base: BASE,
      attempts: 2,
      sleep: 0,
      readTip() {
        if (++poll === 2) cleanup(dir);
        return MOVED;
      }
    }),
    'blocked'
  );
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  assert.strictEqual(mainBlocked(MOVED, 'ordinary', dir), true);
});

test('a failed refresh after cleanup still leaves evidence for the next run', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir);
  await assert.rejects(
    waitForMainHealth({
      dir,
      base: BASE,
      readTip() {
        cleanup(dir);
        throw new Error('offline');
      }
    }),
    /offline/
  );
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a symlinked observation folder cannot redirect marker cleanup', (t) => {
  const dir = makeDir();
  const outside = makeDir();
  t.after(() => {
    cleanup(dir);
    cleanup(outside);
  });
  fs.symlinkSync(outside, path.join(dir, 'observed'), 'junction');
  const unrelated = path.join(outside, BASE + '.1');
  fs.mkdirSync(unrelated);
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  assert.deepEqual(fs.readdirSync(outside), [BASE + '.1']);
});

test('a malformed report does not hide a future READY marker from inspection', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { updatedAt: now - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  const file = path.join(dir, BASE + '.json');
  fs.writeFileSync(file, '{');
  fs.mkdirSync(path.join(dir, 'observed', BASE + '.' + (now + 1000) + '.ready'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.unlinkSync(file);
  Date.now.mock.mockImplementation(() => now + 2000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('read-only monitor storage permits READY and the named repair using independent cache', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const owner = 'agent/me/main-health-repair-123';
  writeIncident(dir, { owner, updatedAt: Date.now() - 1000 });
  const mkdir = fs.mkdirSync;
  const mock = t.mock.method(fs, 'mkdirSync', (file, options) => {
    if (file.startsWith(dir + path.sep))
      throw Object.assign(new Error('read-only'), { code: 'EROFS' });
    return mkdir(file, options);
  });
  assert.strictEqual(mainBlocked(BASE, owner, dir), false);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  mock.mock.restore();
});

test('a report cannot outlive rejection when both evidence stores fail', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { updatedAt: now - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY', updatedAt: now + 60000 });
  const mock = t.mock.method(fs, 'mkdirSync', () => {
    throw new Error('read-only');
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  Date.now.mock.mockImplementation(() => now + 61000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('clock rollback and loss of primary storage retain a validated blocker', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { status: 'READY', updatedAt: now - 5000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  writeIncident(dir, { updatedAt: now });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  cleanup(dir);
  Date.now.mock.mockImplementation(() => now - 2000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 1000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a validated resolution survives coarse file times, cleanup, and clock rollback', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { updatedAt: now - 10000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY', updatedAt: now });
  const file = path.join(dir, BASE + '.json');
  const coarse = new Date(now - 2000);
  fs.utimesSync(file, coarse, coarse);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  fs.unlinkSync(file);
  Date.now.mock.mockImplementation(() => now - 1000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 1000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a redirected observation folder cannot hide a blocker after cleanup', (t) => {
  const dir = makeDir();
  const outside = makeDir();
  t.after(() => {
    cleanup(dir);
    cleanup(outside);
  });
  fs.symlinkSync(outside, path.join(dir, 'observed'), 'junction');
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  cleanup(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('a fresh process respects emergency holds after both stores recover', (t) => {
  const { execFileSync } = require('node:child_process');
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  const nextProcess = (base) =>
    execFileSync(
      process.execPath,
      [
        '-e',
        "Date.now = () => Number(process.argv[1]); const { mainBlocked } = require(process.argv[2]); process.stdout.write(String(mainBlocked(process.argv[3], 'ordinary', process.argv[4])))",
        String(now + 60000),
        require.resolve('../package/gitguardex/src/land/main-health'),
        base,
        dir
      ],
      { encoding: 'utf8' }
    );
  writeIncident(dir, { status: 'READY', updatedAt: now + 30000 });
  const mock = t.mock.method(fs, 'mkdirSync', () => {
    throw new Error('unavailable');
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  assert.strictEqual(nextProcess(BASE), 'true');
  assert.strictEqual(nextProcess(OTHER), 'false');
  writeIncident(dir, { updatedAt: now });
  const offline = t.mock.method(fs, 'mkdirSync', () => {
    throw new Error('unavailable');
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  offline.mock.restore();
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(nextProcess(BASE), 'true');
});

test('a damaged blocker receipt cannot authorize a retry', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const folder = path.join(dir, 'observed');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, BASE + '.' + Date.now() + '.blocked'), '');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a validated READY file is not permanently rejected on clock rollback', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { status: 'READY', updatedAt: now });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  Date.now.mock.mockImplementation(() => now - 1000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 1);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a redirected folder cannot prevent rejecting a future READY update', (t) => {
  const dir = makeDir();
  const outside = makeDir();
  t.after(() => {
    cleanup(dir);
    cleanup(outside);
  });
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  fs.symlinkSync(outside, path.join(dir, 'observed'), 'junction');
  writeIncident(dir, { status: 'READY', updatedAt: now + 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.unlinkSync(path.join(dir, 'observed'));
  Date.now.mock.mockImplementation(() => now + 2000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY', updatedAt: now + 2000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  writeIncident(dir, { status: 'READY', updatedAt: now + 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a future blocker leaves a bounded hold even after the report is removed', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { updatedAt: now + 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 7200001);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('repeated observations cannot extend a future blocker', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { updatedAt: now + 86400000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 3600000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  Date.now.mock.mockImplementation(() => now + 7200001);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a later resolution supersedes a damaged blocker receipt', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const folder = path.join(dir, 'observed');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, BASE + '.' + (Date.now() - 1000) + '.blocked'), '');
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('clock recovery cannot resolve a blocker published during rollback', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  Date.now.mock.mockImplementation(() => now - 1000);
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 1000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('rollback evidence survives removal of the report before recovery', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  Date.now.mock.mockImplementation(() => now - 1000);
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  Date.now.mock.mockImplementation(() => now + 1000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('far-future READY and damaged future markers do not hold forever', (t) => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const report of [true, false]) {
    const dir = makeDir();
    t.after(() => cleanup(dir));
    const updatedAt = now + 86400000;
    if (report) writeIncident(dir, { status: 'READY', updatedAt });
    else {
      const folder = path.join(dir, 'observed');
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, BASE + '.' + updatedAt + '.blocked'), '');
    }
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    Date.now.mock.mockImplementation(() => now + 7200001);
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
    Date.now.mock.mockImplementation(() => now);
  }
});

test('a future blocker falls back to the inbox when both stores fail', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir, { updatedAt: Date.now() + 86400000 });
  const mock = t.mock.method(fs, 'mkdirSync', () => {
    throw new Error('read-only');
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a future READY cannot age out an unrelated new blocker', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { status: 'READY', updatedAt: now + 86400000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 86400000);
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('only the current repair owner may pass a pre-rollback hold', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now - 1000);
  const owner = 'agent/me/main-health-repair-123';
  writeIncident(dir, { status: 'AUTO_FIXING', owner });
  assert.strictEqual(mainBlocked(BASE, owner, dir), false);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('one inaccessible store does not restore an obsolete READY on clock recovery', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  Date.now.mock.mockImplementation(() => now - 1000);
  writeIncident(dir);
  const read = fs.readdirSync;
  const mock = t.mock.method(fs, 'readdirSync', (folder, ...args) => {
    if (folder === path.join(dir, 'observed')) throw new Error('inaccessible');
    return read(folder, ...args);
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  Date.now.mock.mockImplementation(() => now + 1000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a different owner starts a new blocker lifetime at the same timestamp', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { updatedAt: now + 86400000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 86400000);
  writeIncident(dir, { owner: 'new owner' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a waiting repair can be assigned during rollback', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir);
  const branch = 'agent/me/main-health-repair-123';
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    branch,
    attempts: 1,
    readTip: () => {
      Date.now.mock.mockImplementation(() => now - 1000);
      writeIncident(dir, { status: 'AUTO_FIXING', owner: branch });
      return BASE;
    }
  });
  assert.strictEqual(result, 'proceed');
});

test('an isolated old READY cannot release a blocker in the other store', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  const primary = path.join(dir, 'observed');
  const hidden = path.join(dir, 'hidden');
  fs.renameSync(primary, hidden);
  fs.writeFileSync(primary, 'inaccessible');
  const id = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex');
  fs.unlinkSync(path.join(cache, 'gitguardex', 'health-' + id, BASE + '.' + now + '.resolved'));
  Date.now.mock.mockImplementation(() => now - 1000);
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.unlinkSync(primary);
  fs.renameSync(hidden, primary);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  Date.now.mock.mockImplementation(() => now + 1000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('hidden approvals do not cover a later blocker even if both stores fail', (t) => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const operation of ['readdirSync', 'renameSync']) {
    const dir = makeDir();
    t.after(() => cleanup(dir));
    writeIncident(dir, { status: 'READY' });
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
    Date.now.mock.mockImplementation(() => now - 1000);
    writeIncident(dir);
    const original = fs[operation];
    const mock = t.mock.method(fs, operation, (folder, ...args) => {
      if (folder !== dir) throw new Error('inaccessible');
      return original(folder, ...args);
    });
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    mock.mock.restore();
    fs.unlinkSync(path.join(dir, BASE + '.json'));
    Date.now.mock.mockImplementation(() => now + 1000);
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    writeIncident(dir, { status: 'READY' });
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
    fs.unlinkSync(path.join(dir, BASE + '.json'));
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
    Date.now.mock.mockImplementation(() => now);
  }
});

test('a different incident cannot reuse an acknowledged timestamp or replay READY', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 1000);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  Date.now.mock.mockImplementation(() => now);
  writeIncident(dir, { owner: 'new owner' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  Date.now.mock.mockImplementation(() => now + 1000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 2000);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('incidental metadata does not renew a misdated hold', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const updatedAt = now + 86400000;
  writeIncident(dir, { updatedAt, notes: 'first' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 7200001);
  writeIncident(dir, { updatedAt, notes: 'second' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a repeated publication cannot inherit approval from an identical incident', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 1000);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  Date.now.mock.mockImplementation(() => now);
  fs.renameSync(path.join(dir, BASE + '.json'), path.join(dir, 'previous'));
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  Date.now.mock.mockImplementation(() => now + 1000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('retry completes a READY interrupted during coverage persistence', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir, { updatedAt: Date.now() - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY' });
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('.blocked.resolved')) throw new Error('interrupted');
    return rename(from, to);
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('polling a missing report retains the original blocker identity', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir, { updatedAt: Date.now() - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  const outcome = await waitForMainHealth({
    dir,
    base: BASE,
    attempts: 1,
    readTip: () => {
      writeIncident(dir, { status: 'READY' });
      assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
      return BASE;
    }
  });
  assert.strictEqual(outcome, 'proceed');
});

test('expired damaged receipt files are pruned', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const folder = path.join(dir, 'observed');
  fs.mkdirSync(folder);
  for (const suffix of ['blocked', 'resolved'])
    fs.writeFileSync(path.join(folder, BASE + '.1.' + suffix), '');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  assert.deepStrictEqual(fs.readdirSync(folder), []);
});

test('a new publication at a formerly future date has a fresh lifetime', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { updatedAt: now + 86400000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 86400000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  fs.renameSync(path.join(dir, BASE + '.json'), path.join(dir, 'previous'));
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('interruption before READY commit cannot extend its original coverage', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { updatedAt: now - 2000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY' });
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith(BASE + '.' + now + '.resolved')) throw new Error('interrupted');
    return rename(from, to);
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  writeIncident(dir, { updatedAt: now - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('failed persistence of an earlier tip never masks a fetch error or healthy replacement', async (t) => {
  for (const moved of [false, true]) {
    const dir = makeDir();
    t.after(() => cleanup(dir));
    writeIncident(dir);
    let mock;
    let writes;
    const outcome = waitForMainHealth({
      dir,
      base: BASE,
      attempts: 1,
      readTip: () => {
        const stat = fs.lstatSync;
        mock = t.mock.method(fs, 'lstatSync', (file, opts) => {
          if (file.includes(BASE)) throw new Error('read-only');
          return stat(file, opts);
        });
        writes = t.mock.method(fs, 'writeFileSync', () => {
          throw new Error('read-only');
        });
        if (!moved) throw new Error('network offline');
        return MOVED;
      }
    });
    try {
      if (moved) assert.strictEqual(await outcome, 'moved');
      else await assert.rejects(outcome, /network offline/);
    } finally {
      mock.mock.restore();
      writes.mock.restore();
    }
  }
});

test('a stale READY on successive polls still waits for a new repair', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  writeIncident(dir, { updatedAt: now - 1000 });
  let polls = 0;
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    sleep: 0,
    attempts: 3,
    readTip: () => {
      writeIncident(dir, { status: 'READY', updatedAt: ++polls < 3 ? now - 2000 : now });
      return BASE;
    }
  });
  assert.strictEqual(result, 'proceed');
  assert.strictEqual(polls, 3);
});

test('a coarse file clock cannot revive an earlier acknowledgement', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const stat = fs.fstatSync;
  t.mock.method(fs, 'fstatSync', (fd, opts) =>
    opts?.bigint ? { dev: 1n, ino: 2n, ctimeNs: 3n, mtimeNs: 4n } : stat(fd, opts)
  );
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 1000);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  Date.now.mock.mockImplementation(() => now);
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  Date.now.mock.mockImplementation(() => now + 1000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('rollback resolution remains valid when the earlier approval is replayed', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  Date.now.mock.mockImplementation(() => now - 2000);
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now - 1000);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  Date.now.mock.mockImplementation(() => now);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('the monitor still admits READY and the repair owner without flock', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const original = fs.existsSync;
  t.mock.method(fs, 'existsSync', (file) => file !== '/usr/bin/flock' && original(file));
  const owner = 'agent/me/main-health-repair-123';
  writeIncident(dir, { owner, updatedAt: Date.now() - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  assert.strictEqual(mainBlocked(BASE, owner, dir), false);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a rejected replay restores the original seal before the only copy disappears', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { status: 'READY' });
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('.resolved')) throw new Error('interrupted');
    return rename(from, to);
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  const name = BASE + '.' + now + '.coverage';
  const file = path.join(dir, 'observed', name);
  fs.unlinkSync(file);
  writeIncident(dir, { updatedAt: now - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), []);
  const id = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex');
  fs.unlinkSync(path.join(cache, 'gitguardex', 'health-' + id, name));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('after storage recovery a retained blocker is replicated without a live report', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  cleanup(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  const id = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex');
  cleanup(path.join(cache, 'gitguardex', 'health-' + id));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a concurrent blocker discovered on the READY reread survives report removal', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir, { status: 'READY' });
  const file = path.join(dir, BASE + '.json');
  const open = fs.openSync;
  let reads = 0;
  const mock = t.mock.method(fs, 'openSync', (name, ...args) => {
    if (name === file && ++reads === 2) writeIncident(dir);
    return open(name, ...args);
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  fs.unlinkSync(file);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a seal alone cannot approve a later identical publication', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const stat = fs.fstatSync;
  t.mock.method(fs, 'fstatSync', (fd, opts) =>
    opts?.bigint ? { dev: 1n, ino: 2n, ctimeNs: 3n, mtimeNs: 4n } : stat(fd, opts)
  );
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 1000);
  writeIncident(dir, { status: 'READY' });
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('.resolved')) throw new Error('interrupted');
    return rename(from, to);
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  Date.now.mock.mockImplementation(() => now);
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 1000);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('restore only acknowledgements covered by the original committed seal', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir, { updatedAt: Date.now() - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  const id = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex');
  cleanup(path.join(cache, 'gitguardex', 'health-' + id));
  const folder = path.join(dir, 'observed');
  const ack = fs.readdirSync(folder).find((name) => name.endsWith('.blocked.resolved'));
  fs.unlinkSync(path.join(folder, ack));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  assert.ok(fs.existsSync(path.join(folder, ack)));
});

test('a concurrent blocker supersedes a cached READY with or without a live report', (t) => {
  for (const removed of [false, true]) {
    const dir = makeDir();
    t.after(() => cleanup(dir));
    writeIncident(dir, { status: 'READY' });
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
    const file = path.join(dir, BASE + '.json');
    if (removed) fs.unlinkSync(file);
    const read = fs.readdirSync;
    let published = false;
    const mock = t.mock.method(fs, 'readdirSync', (folder, ...args) => {
      if (folder === dir && !published) {
        published = true;
        writeIncident(dir);
      }
      return read(folder, ...args);
    });
    try {
      assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    } finally {
      mock.mock.restore();
    }
    fs.unlinkSync(file);
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  }
});

test('orphaned acknowledgements cannot authorize additional rollback blockers', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { updatedAt: now - 2000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY' });
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith(BASE + '.' + now + '.resolved')) throw new Error('interrupted');
    return rename(from, to);
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  const id = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex');
  for (const folder of [
    path.join(cache, 'gitguardex', 'health-' + id),
    path.join(dir, 'observed')
  ]) {
    fs.unlinkSync(path.join(folder, BASE + '.' + now + '.coverage'));
  }
  writeIncident(dir, { updatedAt: now - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a malformed live report still repairs the recovered blocker store', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  cleanup(path.join(dir, 'observed'));
  const file = path.join(dir, BASE + '.json');
  fs.writeFileSync(file, '{');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  const id = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex');
  cleanup(path.join(cache, 'gitguardex', 'health-' + id));
  fs.unlinkSync(file);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('one inaccessible store coalesces repeated observations of the same blocker', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir);
  const read = fs.readdirSync;
  const mock = t.mock.method(fs, 'readdirSync', (folder, ...args) => {
    if (folder.startsWith(cache)) throw new Error('inaccessible');
    return read(folder, ...args);
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  const folder = path.join(dir, 'observed');
  const first = read(folder).sort();
  for (let i = 0; i < 4; i++) assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  assert.deepStrictEqual(read(folder).sort(), first);
  mock.mock.restore();
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('without flock or mkdir an emergency hold is retained across retries', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir);
  const original = fs.existsSync;
  t.mock.method(fs, 'existsSync', (file) => file !== '/usr/bin/flock' && original(file));
  const mock = t.mock.method(fs, 'mkdirSync', () => {
    throw new Error('unavailable');
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('future READY does not skip restoration after a store reset', (t) => {
  for (const validated of [true, false]) {
    const dir = makeDir();
    t.after(() => cleanup(dir));
    const now = Date.now();
    const clock = t.mock.method(Date, 'now', () => now);
    if (validated) {
      writeIncident(dir, { status: 'READY' });
      assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
    }
    clock.mock.mockImplementation(() => now - 1000);
    writeIncident(dir);
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    cleanup(path.join(dir, 'observed'));
    writeIncident(dir, { status: 'READY', updatedAt: now });
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    const id = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex');
    cleanup(path.join(cache, 'gitguardex', 'health-' + id));
    fs.unlinkSync(path.join(dir, BASE + '.json'));
    clock.mock.restore();
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  }
});

test('read-only pending cleanup never creates repeat holds after a valid repair', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const folder = path.join(dir, 'observed');
  fs.mkdirSync(folder);
  const marker = path.join(folder, BASE + '.' + (Date.now() - 1000) + '.pending');
  fs.writeFileSync(marker, 'a'.repeat(64));
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (file) => {
    if (file === marker) throw new Error('read-only');
    return unlink(file);
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  assert.strictEqual(fs.readdirSync(folder).filter((file) => file.endsWith('.blocked')).length, 1);
});

test('a denied observation restores the original approval before the other store is lost', (t) => {
  for (const malformed of [false, true]) {
    const dir = makeDir();
    t.after(() => cleanup(dir));
    const now = Date.now();
    const clock = t.mock.method(Date, 'now', () => now);
    writeIncident(dir, { status: 'READY' });
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
    clock.mock.mockImplementation(() => now - 1000);
    writeIncident(dir);
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    cleanup(path.join(dir, 'observed'));
    if (malformed) fs.writeFileSync(path.join(dir, BASE + '.json'), '{');
    else writeIncident(dir, { status: 'READY', updatedAt: now });
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    const id = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex');
    cleanup(path.join(cache, 'gitguardex', 'health-' + id));
    clock.mock.restore();
    if (malformed) writeIncident(dir, { status: 'READY', updatedAt: now });
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  }
});

test('a configured XDG cache supports a read-only home', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const owner = 'agent/me/main-health-repair-123';
  writeIncident(dir, { owner, updatedAt: Date.now() - 1000 });
  t.mock.method(os, 'homedir', () => path.join(dir, BASE + '.json'));
  assert.strictEqual(mainBlocked(BASE, owner, dir), false);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a lock timeout spools the live hold before the publisher removes it', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir);
  const open = fs.openSync;
  const mock = t.mock.method(fs, 'openSync', (name, ...args) => {
    if (String(name).includes('.gx-main-health')) throw new Error('busy');
    return open(name, ...args);
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('temporary failure to read valid approval receipts during rollback is not a permanent denial', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  Date.now.mock.mockImplementation(() => now - 1000);
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (String(file).endsWith('.resolved')) throw new Error('unreadable');
    return read(file, ...args);
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  Date.now.mock.mockImplementation(() => now + 1000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('incomplete coverage reads cannot permanently revoke a committed repair', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir, { updatedAt: Date.now() - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  const read = fs.readdirSync;
  const mock = t.mock.method(fs, 'readdirSync', (folder, ...args) => {
    if (folder.startsWith(cache)) throw new Error('temporarily offline');
    return read(folder, ...args).filter(
      (name) => !name.endsWith('.coverage') && !name.endsWith('.blocked.resolved')
    );
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

function denyLock(t, match = () => true) {
  const open = fs.openSync;
  return t.mock.method(fs, 'openSync', (name, ...args) => {
    if (String(name).includes('.gx-main-health') && match(name)) throw new Error('busy');
    return open(name, ...args);
  });
}

test('failed restoration still observes the new report on the same tip', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { updatedAt: now - 7199000 });
  let lock;
  assert.strictEqual(
    await waitForMainHealth({
      base: BASE,
      dir,
      attempts: 1,
      readTip() {
        writeIncident(dir, { owner: 'second' });
        lock = denyLock(t);
        return BASE;
      }
    }),
    'blocked'
  );
  lock.mock.restore();
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  Date.now.mock.mockImplementation(() => now + 2000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('same timestamp does not merge separate lock outages when cleanup is read-only', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const updatedAt = Date.now() - 1000;
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (file) => {
    if (file.endsWith('.pending')) throw new Error('read-only');
    return unlink(file);
  });
  for (const owner of ['first', 'second']) {
    writeIncident(dir, { updatedAt, owner });
    const lock = denyLock(t);
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    lock.mock.restore();
    unlink(path.join(dir, BASE + '.json'));
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    if (owner === 'first') {
      writeIncident(dir, { status: 'READY' });
      assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
    }
  }
});

test('damaged coverage affects only that decision and an intact replica suffices', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  writeIncident(dir, { status: 'READY', updatedAt: now - 3000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  const name = BASE + '.' + (now - 3000) + '.coverage';
  fs.writeFileSync(path.join(dir, 'observed', name), '{');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  const id = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex');
  fs.writeFileSync(path.join(cache, 'gitguardex', 'health-' + id, name), '{');
  fs.writeFileSync(path.join(dir, 'observed', name), '{');
  const owner = 'agent/me/main-health-repair-123';
  writeIncident(dir, { owner, updatedAt: now - 2000 });
  assert.strictEqual(mainBlocked(BASE, owner, dir), false);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY', updatedAt: now });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('read-only XDG cache does not own the serialization lock', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  denyLock(t, (file) => file.startsWith(cache));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  const owner = 'agent/me/main-health-repair-123';
  writeIncident(dir, { owner, updatedAt: Date.now() - 1000 });
  assert.strictEqual(mainBlocked(BASE, owner, dir), false);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a late timeout cannot invent a blocker after a concurrent repair', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir, { updatedAt: Date.now() - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  let busy = true;
  denyLock(t, () => busy);
  const stat = fs.fstatSync;
  let approved;
  t.mock.method(fs, 'fstatSync', (fd, opts) => {
    const metadata = stat(fd, opts);
    if (busy && opts?.bigint) {
      busy = false;
      writeIncident(dir, { status: 'READY' });
      approved = !mainBlocked(BASE, 'ordinary', dir);
    }
    return metadata;
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  assert.strictEqual(approved, true);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a failed restore keeps the old hold after publisher and replica cleanup', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir);
  const id = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex');
  let lock;
  await assert.rejects(
    waitForMainHealth({
      dir,
      base: BASE,
      readTip() {
        cleanup(dir);
        cleanup(path.join(cache, 'gitguardex', 'health-' + id));
        lock = denyLock(t);
        throw new Error('offline');
      }
    }),
    /offline/
  );
  lock.mock.restore();
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('contended repeat publication on a coarse clock invalidates prior coverage', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  const stat = fs.fstatSync;
  t.mock.method(fs, 'fstatSync', (fd, opts) =>
    opts?.bigint ? { dev: 1n, ino: 2n, ctimeNs: 3n, mtimeNs: 4n } : stat(fd, opts)
  );
  writeIncident(dir, { updatedAt: now - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY', updatedAt: now });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  writeIncident(dir, { updatedAt: now - 1000 });
  const lock = denyLock(t);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  lock.mock.restore();
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a damaged seal waits for an unreadable replica before rejecting a repair', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  writeIncident(dir, { status: 'READY', updatedAt: now });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  fs.writeFileSync(path.join(dir, 'observed', BASE + '.' + now + '.coverage'), '{');
  const read = fs.readdirSync;
  const mock = t.mock.method(fs, 'readdirSync', (folder, ...args) => {
    if (folder.startsWith(cache)) throw new Error('busy');
    return read(folder, ...args);
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a pending marker from the future expires from first sight', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  fs.mkdirSync(path.join(dir, 'observed'));
  fs.writeFileSync(
    path.join(dir, 'observed', BASE + '.' + (now + 86400000) + '.pending'),
    'a'.repeat(64)
  );
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 7200001);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('an uncovered replay keeps polling for a subsequent repair', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  writeIncident(dir, { status: 'READY', updatedAt: now - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  writeIncident(dir, { updatedAt: now - 2000 });
  let polls = 0;
  assert.strictEqual(
    await waitForMainHealth({
      dir,
      base: BASE,
      sleep: 0,
      attempts: 2,
      readTip() {
        writeIncident(dir, { status: 'READY', updatedAt: ++polls === 1 ? now - 1000 : now });
        return BASE;
      }
    }),
    'proceed'
  );
  assert.strictEqual(polls, 2);
});
test('rewriting before the metadata sample cannot mix blocker and READY versions', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir, { updatedAt: Date.now() - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  let busy = true;
  denyLock(t, () => busy);
  const read = fs.readFileSync;
  let approved;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const data = read(file, ...args);
    if (busy && typeof file === 'number') {
      busy = false;
      writeIncident(dir, { status: 'READY' });
      approved = !mainBlocked(BASE, 'ordinary', dir);
    }
    return data;
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  assert.strictEqual(approved, true);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('hidden decisions cannot release an identical contended recurrence', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  const stat = fs.fstatSync;
  t.mock.method(fs, 'fstatSync', (fd, opts) =>
    opts?.bigint ? { dev: 1n, ino: 2n, ctimeNs: 3n, mtimeNs: 4n } : stat(fd, opts)
  );
  writeIncident(dir, { updatedAt: now - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY', updatedAt: now });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  writeIncident(dir, { updatedAt: now - 1000 });
  const lock = denyLock(t);
  const list = t.mock.method(fs, 'readdirSync', () => {
    throw new Error('offline');
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  lock.mock.restore();
  list.mock.restore();
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('transient receipt failure cannot mint a synthetic rollback blocker', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { updatedAt: now - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  Date.now.mock.mockImplementation(() => now - 2000);
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (String(file).startsWith(dir) && String(file).endsWith('.blocked'))
      throw new Error('offline');
    return read(file, ...args);
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  Date.now.mock.mockImplementation(() => now + 1000);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('an interrupted uncovered repair keeps polling for a new decision', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  writeIncident(dir, { status: 'READY', updatedAt: now - 1000 });
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('.resolved')) throw new Error('interrupted');
    return rename(from, to);
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  writeIncident(dir, { updatedAt: now - 2000 });
  let polls = 0;
  assert.strictEqual(
    await waitForMainHealth({
      dir,
      base: BASE,
      sleep: 0,
      attempts: 2,
      readTip() {
        writeIncident(dir, { status: 'READY', updatedAt: ++polls === 1 ? now - 1000 : now });
        return BASE;
      }
    }),
    'proceed'
  );
  assert.strictEqual(polls, 2);
});
function publishV2(dir, incidentId, revision, status, overrides = {}) {
  const record = {
    base: BASE,
    incidentId,
    revision,
    status,
    kind: 'gate',
    owner: 'Haszno',
    updatedAt: Date.now(),
    resolves: status === 'READY' ? incidentId : undefined,
    ...overrides
  };
  for (const suffix of ['.incident', '.json'])
    fs.writeFileSync(path.join(dir, BASE + suffix), JSON.stringify(record));
}

test('publisher revisions allow a matching repair even when the clock moves backwards', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'RECHECK');
  const lock = denyLock(t);
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    attempts: 1,
    readTip() {
      publishV2(dir, id, 2, 'READY', { updatedAt: Date.now() - 10000 });
      return BASE;
    }
  });
  lock.mock.restore();
  assert.strictEqual(result, 'proceed');
});

test('wrong incident, stale revision, or missing mirror cannot authorize an active waiter', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const { randomUUID } = require('node:crypto');
  const id = randomUUID();
  let polls = 0;
  publishV2(dir, id, 4, 'MAIN_BLOCKED');
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    attempts: 5,
    sleep: 0,
    readTip() {
      polls++;
      if (polls === 1) publishV2(dir, randomUUID(), 5, 'READY');
      if (polls === 2) publishV2(dir, id, 3, 'READY');
      if (polls === 3) publishV2(dir, id, 5, 'READY', { resolves: randomUUID() });
      if (polls === 4) fs.unlinkSync(path.join(dir, BASE + '.json'));
      if (polls === 5) publishV2(dir, id, 6, 'READY');
      return BASE;
    }
  });
  assert.strictEqual(result, 'proceed');
  assert.strictEqual(polls, 5);
});

test('a stale mirror or orphaned versioned READY is never a legacy approval', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 2, 'MAIN_BLOCKED');
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  publishV2(dir, id, 3, 'READY');
  fs.unlinkSync(path.join(dir, BASE + '.incident'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  publishV2(dir, id, 4, 'READY', { resolves: 'other' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});
test('unreadable decisions cannot revive a previous repair with or without the lock', (t) => {
  const now = Date.now();
  const stat = fs.fstatSync;
  t.mock.method(fs, 'fstatSync', (fd, opts) =>
    opts?.bigint ? { dev: 1n, ino: 2n, ctimeNs: 3n, mtimeNs: 4n } : stat(fd, opts)
  );
  for (const busy of [false, true]) {
    const dir = makeDir();
    t.after(() => cleanup(dir));
    writeIncident(dir, { updatedAt: now - 1000 });
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    writeIncident(dir, { status: 'READY', updatedAt: now });
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
    writeIncident(dir, { updatedAt: now - 1000 });
    const lock = busy ? denyLock(t) : null;
    const list = fs.readdirSync;
    const mock = t.mock.method(fs, 'readdirSync', (folder, ...args) => {
      if (folder !== dir) throw new Error('offline');
      return list(folder, ...args);
    });
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    mock.mock.restore();
    lock?.mock.restore();
    fs.unlinkSync(path.join(dir, BASE + '.json'));
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  }
});

test('older READY cannot be resealed after rollback and simultaneous replica loss', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  for (const updatedAt of [now - 1000, now - 2000]) {
    writeIncident(dir, { status: 'READY', updatedAt });
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  }
  writeIncident(dir, { updatedAt: now - 3000 });
  let polls = 0;
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    sleep: 0,
    attempts: 3,
    readTip() {
      if (!polls) {
        cleanup(path.join(dir, 'observed'));
        const id = require('node:crypto')
          .createHash('sha256')
          .update(path.resolve(dir))
          .digest('hex');
        cleanup(path.join(cache, 'gitguardex', 'health-' + id));
      }
      writeIncident(dir, { status: 'READY', updatedAt: [now - 2000, now - 1000, now][polls++] });
      return BASE;
    }
  });
  assert.strictEqual(result, 'proceed');
  assert.strictEqual(polls, 3);
});
test('versioned holds survive publisher deletion and future approval replay', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'RECHECK');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  cleanup(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.mkdirSync(dir, { recursive: true });
  publishV2(dir, id, 2, 'READY', { updatedAt: now + 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 1001);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  publishV2(dir, id, 3, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('same revision cannot change repair owner and independent holds each require resolution', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const { randomUUID } = require('node:crypto');
  const first = randomUUID();
  const second = randomUUID();
  const branch = 'agent/me/main-health-repair-123';
  publishV2(dir, first, 1, 'MAIN_BLOCKED');
  let polls = 0;
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    branch,
    sleep: 0,
    attempts: 4,
    readTip() {
      polls++;
      if (polls === 1) publishV2(dir, first, 1, 'MAIN_BLOCKED', { owner: branch });
      if (polls === 2) publishV2(dir, second, 1, 'MAIN_BLOCKED');
      if (polls === 3) publishV2(dir, first, 2, 'READY');
      if (polls === 4) publishV2(dir, second, 2, 'READY');
      return BASE;
    }
  });
  assert.strictEqual(polls, 4);
  assert.strictEqual(result, 'proceed');
});
test('waiter retains all IDs through cleanup even when they resolve in reverse order', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const { randomUUID, createHash } = require('node:crypto');
  const first = randomUUID();
  const second = randomUUID();
  publishV2(dir, first, 1, 'RECHECK');
  let polls = 0;
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    sleep: 0,
    attempts: 3,
    readTip() {
      polls++;
      if (polls === 1) publishV2(dir, second, 1, 'RECHECK');
      if (polls === 2) {
        cleanup(dir);
        cleanup(
          path.join(
            cache,
            'gitguardex',
            'health-' + createHash('sha256').update(path.resolve(dir)).digest('hex')
          )
        );
        fs.mkdirSync(dir);
        publishV2(dir, second, 2, 'READY');
      }
      if (polls === 3) publishV2(dir, first, 2, 'READY');
      return BASE;
    }
  });
  assert.strictEqual(polls, 3);
  assert.strictEqual(result, 'proceed');
});

test('a committed versioned READY survives temporary clock rollback', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  publishV2(dir, require('node:crypto').randomUUID(), 2, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  Date.now.mock.mockImplementation(() => now - 10);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  Date.now.mock.mockImplementation(() => now + 10);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a mirror-only hold survives sequential loss of the publisher and cache', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  publishV2(dir, require('node:crypto').randomUUID(), 1, 'MAIN_BLOCKED');
  fs.unlinkSync(path.join(dir, BASE + '.incident'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  cleanup(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  const id = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex');
  cleanup(path.join(cache, 'gitguardex', 'health-' + id));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a different publisher incident cannot clear a retained legacy hold', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir, { updatedAt: Date.now() - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  publishV2(dir, require('node:crypto').randomUUID(), 2, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a deleted versioned future hold expires from first observation', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  publishV2(dir, require('node:crypto').randomUUID(), 1, 'RECHECK', { updatedAt: now + 86400000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  now += 7200001;
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  cleanup(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a conflicting active mirror needs its own resolution with or without a journal', (t) => {
  for (const missing of [true, false]) {
    const dir = makeDir();
    t.after(() => cleanup(dir));
    const a = require('node:crypto').randomUUID();
    const b = require('node:crypto').randomUUID();
    publishV2(dir, a, 1, 'RECHECK');
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    publishV2(dir, b, 1, 'RECHECK');
    const mirror = fs.readFileSync(path.join(dir, BASE + '.json'));
    publishV2(dir, a, 2, 'READY');
    fs.writeFileSync(path.join(dir, BASE + '.json'), mirror);
    if (missing) fs.unlinkSync(path.join(dir, BASE + '.incident'));
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    publishV2(dir, a, 2, 'READY');
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    publishV2(dir, b, 2, 'READY');
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  }
});

test('another observer can commit READY before publisher cleanup between polls', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'RECHECK');
  assert.strictEqual(
    await waitForMainHealth({
      dir,
      base: BASE,
      attempts: 1,
      readTip() {
        publishV2(dir, id, 2, 'READY');
        assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
        cleanup(dir);
        return BASE;
      }
    }),
    'proceed'
  );
});

test('a malformed journal cannot erase a mirror hold after cleanup', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'RECHECK');
  fs.writeFileSync(path.join(dir, BASE + '.incident'), '{');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  cleanup(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.mkdirSync(dir, { recursive: true });
  publishV2(dir, id, 2, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('an abandoned journal and a rejected future resolution have bounded holds', (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const status of ['RECHECK', 'READY']) {
    const dir = makeDir();
    t.after(() => cleanup(dir));
    publishV2(dir, require('node:crypto').randomUUID(), 2, status, { updatedAt: now + 86400000 });
    if (status === 'RECHECK') fs.unlinkSync(path.join(dir, BASE + '.json'));
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    now += 7200001;
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  }
});

test('a split READY expires without approving a different live hold', (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const missing of ['.incident', '.json', 'stale']) {
    const dir = makeDir();
    t.after(() => cleanup(dir));
    const id = require('node:crypto').randomUUID();
    publishV2(dir, id, 2, 'READY');
    if (missing === 'stale') writeIncident(dir, { status: 'READY' });
    else fs.unlinkSync(path.join(dir, BASE + missing));
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    now += 7200001;
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  }
});

test('a newer backdated denial cannot shorten a live incident', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'MAIN_BLOCKED');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  publishV2(dir, id, 2, 'RECHECK', { updatedAt: Date.now() - 7200100 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  publishV2(dir, id, 3, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('an older journal cannot reopen a resolved revision', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 2, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  publishV2(dir, id, 1, 'RECHECK');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a waiter starting between journal and mirror commits still polls', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'RECHECK');
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(
    await waitForMainHealth({
      dir,
      base: BASE,
      attempts: 1,
      readTip() {
        publishV2(dir, id, 2, 'READY');
        return BASE;
      }
    }),
    'proceed'
  );
});

test('repeated future reads and superseded revisions keep one current receipt', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const id = require('node:crypto').randomUUID();
  for (let revision = 1; revision <= 5; revision++) {
    publishV2(dir, id, revision, 'RECHECK', { updatedAt: now + 86400000 });
    for (let i = 0; i < 3; i++) {
      now++;
      assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    }
  }
  assert.strictEqual(fs.readdirSync(path.join(dir, 'observed', 'incidents-' + BASE)).length, 1);
});
test('split READY cannot mature from a rejected future revision or disappear during a wait', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const missing of ['.incident', '.json']) {
    const dir = makeDir();
    t.after(() => cleanup(dir));
    const id = require('node:crypto').randomUUID();
    publishV2(dir, id, 2, 'READY');
    fs.unlinkSync(path.join(dir, BASE + missing));
    const result = await waitForMainHealth({
      dir,
      base: BASE,
      attempts: 1,
      readTip() {
        cleanup(dir);
        return BASE;
      }
    });
    assert.strictEqual(result, 'blocked');
    fs.mkdirSync(dir, { recursive: true });
    publishV2(dir, id, 2, 'READY');
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
    publishV2(dir, id, 3, 'RECHECK');
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    const updatedAt = now + 1000;
    publishV2(dir, id, 4, 'READY', { updatedAt });
    fs.unlinkSync(path.join(dir, BASE + missing));
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    now += 1001;
    publishV2(dir, id, 4, 'READY', { updatedAt });
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
    publishV2(dir, id, 5, 'READY');
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  }
});

test('legacy denial survives removal after the locked observation', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir);
  const open = fs.openSync;
  let removed = false;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = open(file, ...args);
    if (!removed && file === path.join(dir, BASE + '.json')) {
      removed = true;
      fs.unlinkSync(file);
    }
    return fd;
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a failed replica read cannot shorten a higher denial', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'RECHECK');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  cleanup(path.join(dir, 'observed'));
  const read = fs.readdirSync;
  const mock = t.mock.method(fs, 'readdirSync', (folder, ...args) => {
    if (folder.startsWith(cache)) throw new Error('offline');
    return read(folder, ...args);
  });
  publishV2(dir, id, 2, 'MAIN_BLOCKED', { updatedAt: Date.now() - 7200100 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  publishV2(dir, id, 3, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});
test('missing legacy publication keeps uncovered seals through replica loss', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  for (const updatedAt of [now - 1000, now - 2000]) {
    writeIncident(dir, { status: 'READY', updatedAt });
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  }
  writeIncident(dir, { updatedAt: now - 3000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  let polls = 0;
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    sleep: 0,
    attempts: 3,
    readTip() {
      if (!polls) {
        cleanup(path.join(dir, 'observed'));
        const id = require('node:crypto')
          .createHash('sha256')
          .update(path.resolve(dir))
          .digest('hex');
        cleanup(path.join(cache, 'gitguardex', 'health-' + id));
      }
      writeIncident(dir, { status: 'READY', updatedAt: [now - 2000, now - 1000, now][polls++] });
      return BASE;
    }
  });
  assert.strictEqual(result, 'proceed');
  assert.strictEqual(polls, 3);
});

test('conflicting journals cannot let a future mirror mature into approval', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  publishV2(dir, id, 2, 'READY', { updatedAt: now + 1000 });
  const journal = path.join(dir, BASE + '.incident');
  const ready = fs.readFileSync(journal);
  fs.writeFileSync(journal, '{');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  now += 1001;
  fs.writeFileSync(journal, ready);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  publishV2(dir, id, 3, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  publishV2(dir, id, 2, 'READY');
  fs.unlinkSync(journal);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a backdated denial cannot shorten a hold while its sole replica is absent', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'RECHECK');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  const receipts = path.join(dir, 'observed', 'incidents-' + BASE);
  const saved = fs.readdirSync(receipts);
  cleanup(dir);
  const key = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex');
  cleanup(path.join(cache, 'gitguardex', 'health-' + key));
  fs.mkdirSync(dir);
  publishV2(dir, id, 2, 'RECHECK', { updatedAt: Date.now() - 10800000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  for (const name of saved) fs.mkdirSync(path.join(receipts, name), { recursive: true });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  publishV2(dir, id, 3, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});
test('partial cleanup of a committed decision does not reopen it', (t) => {
  for (const suffix of ['.incident', '.json']) {
    const dir = makeDir();
    t.after(() => cleanup(dir));
    publishV2(dir, require('node:crypto').randomUUID(), 2, 'READY');
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
    fs.unlinkSync(path.join(dir, BASE + suffix));
    assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  }
});

test('hidden predecessor deadlines survive a clock rollback and compaction', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  const start = Date.now();
  let now = start;
  t.mock.method(Date, 'now', () => now);
  publishV2(dir, id, 1, 'RECHECK');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  const receipts = path.join(dir, 'observed', 'incidents-' + BASE);
  const saved = fs.readdirSync(receipts);
  cleanup(dir);
  const key = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex');
  cleanup(path.join(cache, 'gitguardex', 'health-' + key));
  fs.mkdirSync(dir);
  now -= 3600000;
  publishV2(dir, id, 2, 'RECHECK');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  for (const name of saved) fs.mkdirSync(path.join(receipts, name), { recursive: true });
  now = start + 3600001;
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  now = start + 7200001;
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a concurrent legacy hold survives loss of both stores during a versioned wait', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'RECHECK');
  let polls = 0;
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    sleep: 0,
    attempts: 2,
    readTip() {
      if (++polls === 1) {
        fs.unlinkSync(path.join(dir, BASE + '.incident'));
        writeIncident(dir);
      } else {
        cleanup(path.join(dir, 'observed'));
        const key = require('node:crypto')
          .createHash('sha256')
          .update(path.resolve(dir))
          .digest('hex');
        cleanup(path.join(cache, 'gitguardex', 'health-' + key));
        publishV2(dir, id, 2, 'READY');
      }
      return BASE;
    }
  });
  assert.strictEqual(polls, 2);
  assert.strictEqual(result, 'blocked');
});

test('a failed store scan still spools both halves of a conflicting pair', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const a = require('node:crypto').randomUUID();
  const b = require('node:crypto').randomUUID();
  publishV2(dir, a, 1, 'RECHECK');
  const journal = path.join(dir, BASE + '.incident');
  const data = fs.readFileSync(journal);
  publishV2(dir, b, 1, 'MAIN_BLOCKED');
  fs.writeFileSync(journal, data);
  const key = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex');
  fs.mkdirSync(path.join(cache, 'gitguardex', 'health-' + key, 'incidents-' + BASE), {
    recursive: true
  });
  const read = fs.readdirSync;
  const mock = t.mock.method(fs, 'readdirSync', (folder, ...args) => {
    if (folder.startsWith(cache)) throw new Error('offline');
    return read(folder, ...args);
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  publishV2(dir, b, 2, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  publishV2(dir, a, 2, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});
test('a mismatched legacy mirror survives loss of both stores during a versioned wait', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'RECHECK');
  let polls = 0;
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    sleep: 0,
    attempts: 2,
    readTip() {
      if (++polls === 1) {
        // Keep the journal active while the legacy mirror changes.
        writeIncident(dir);
      } else {
        cleanup(path.join(dir, 'observed'));
        const key = require('node:crypto')
          .createHash('sha256')
          .update(path.resolve(dir))
          .digest('hex');
        cleanup(path.join(cache, 'gitguardex', 'health-' + key));
        publishV2(dir, id, 2, 'READY');
      }
      return BASE;
    }
  });
  assert.strictEqual(polls, 2);
  assert.strictEqual(result, 'blocked');
});

test('an earlier legacy resolution survives cleanup while the versioned incident is pending', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  writeIncident(dir, { updatedAt: Date.now() - 10000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  publishV2(dir, id, 1, 'RECHECK');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  fs.unlinkSync(path.join(dir, BASE + '.incident'));
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  publishV2(dir, id, 2, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});
test('a split future revision keeps its first observation deadline', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const start = Date.now();
  let now = start;
  t.mock.method(Date, 'now', () => now);
  publishV2(dir, require('node:crypto').randomUUID(), 2, 'READY', { updatedAt: start + 3600000 });
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  now = start + 3600001;
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  now = start + 7200001;
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});
test('unwritable approval replicas cannot suppress the inbox fallback for a later denial', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const first = require('node:crypto').randomUUID();
  const second = require('node:crypto').randomUUID();
  publishV2(dir, first, 1, 'RECHECK');
  const key = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex');
  let mock;
  let poll = 0;
  const third = require('node:crypto').randomUUID();
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    sleep: 0,
    attempts: 3,
    readTip() {
      poll++;
      if (poll === 1) publishV2(dir, second, 1, 'RECHECK');
      else if (poll === 2) publishV2(dir, first, 2, 'READY');
      else {
        cleanup(path.join(dir, 'observed'));
        cleanup(path.join(cache, 'gitguardex', 'health-' + key));
        publishV2(dir, third, 1, 'RECHECK');
        const mkdir = fs.mkdirSync;
        mock = t.mock.method(fs, 'mkdirSync', (folder, ...args) => {
          if (folder.startsWith(cache) || folder.startsWith(path.join(dir, 'observed')))
            throw new Error('offline');
          return mkdir(folder, ...args);
        });
      }
      return BASE;
    }
  });
  assert.strictEqual(result, 'blocked');
  mock.mock.restore();
  publishV2(dir, second, 2, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});
function dropReplicas(dir) {
  cleanup(path.join(dir, 'observed'));
  const key = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex');
  cleanup(path.join(cache, 'gitguardex', 'health-' + key));
}

test('replaying a sealed legacy approval cannot clear a mixed publication after replica loss', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  const id = require('node:crypto').randomUUID();
  writeIncident(dir, { status: 'READY', updatedAt: now - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  publishV2(dir, id, 1, 'RECHECK');
  writeIncident(dir, { updatedAt: now - 2000 });
  let polls = 0;
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    sleep: 0,
    attempts: 2,
    readTip() {
      if (++polls === 1) {
        dropReplicas(dir);
        fs.unlinkSync(path.join(dir, BASE + '.incident'));
        writeIncident(dir, { status: 'READY', updatedAt: now - 1000 });
      } else publishV2(dir, id, 2, 'READY');
      return BASE;
    }
  });
  assert.strictEqual(result, 'blocked');
  assert.strictEqual(polls, 2);
});

test('a failed restore cannot discard a legacy hold observed during that poll', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'RECHECK');
  const mkdir = fs.mkdirSync;
  let polls = 0;
  let mock;
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    sleep: 0,
    attempts: 2,
    readTip() {
      dropReplicas(dir);
      if (++polls === 1) {
        fs.unlinkSync(path.join(dir, BASE + '.incident'));
        writeIncident(dir);
        let failures = 3;
        mock = t.mock.method(fs, 'mkdirSync', (file, ...args) => {
          if (failures > 0 && file.endsWith('incidents-' + BASE)) {
            failures--;
            throw new Error('brief outage');
          }
          return mkdir(file, ...args);
        });
      } else {
        mock.mock.restore();
        publishV2(dir, id, 2, 'READY');
      }
      return BASE;
    }
  });
  assert.strictEqual(polls, 2);
  assert.strictEqual(result, 'blocked');
});

test('an active journal does not hide an older independent legacy receipt from a waiter', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  publishV2(dir, id, 1, 'RECHECK');
  assert.strictEqual(
    await waitForMainHealth({
      dir,
      base: BASE,
      attempts: 1,
      readTip() {
        dropReplicas(dir);
        publishV2(dir, id, 2, 'READY');
        return BASE;
      }
    }),
    'blocked'
  );
});

test('a committed repair retires obsolete emergency inbox receipts', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  const mkdir = fs.mkdirSync;
  const mock = t.mock.method(fs, 'mkdirSync', (file, ...args) => {
    if (file.startsWith(cache) || file.startsWith(path.join(dir, 'observed')))
      throw new Error('offline');
    return mkdir(file, ...args);
  });
  publishV2(dir, id, 1, 'RECHECK');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  assert.ok(fs.readdirSync(path.join(dir, 'incidents-' + BASE)).length);
  publishV2(dir, id, 2, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  dropReplicas(dir);
  fs.unlinkSync(path.join(dir, BASE + '.incident'));
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('losing a future READY mirror does not restart its deadline', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const start = Date.now();
  let now = start;
  t.mock.method(Date, 'now', () => now);
  publishV2(dir, require('node:crypto').randomUUID(), 2, 'READY', { updatedAt: start + 86400000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  now += 3600000;
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  now = start + 7200001;
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a cached versioned approval cannot bypass clock rollback after publisher cleanup', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const start = Date.now();
  let now = start;
  t.mock.method(Date, 'now', () => now);
  publishV2(dir, require('node:crypto').randomUUID(), 2, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  cleanup(dir);
  now -= 1000;
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  now = start;
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});
test('replaying a sealed legacy approval cannot clear a mixed publication after lock failure and replica loss', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  const id = require('node:crypto').randomUUID();
  writeIncident(dir, { status: 'READY', updatedAt: now - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  publishV2(dir, id, 1, 'RECHECK');
  writeIncident(dir, { updatedAt: now - 2000 });
  const lock = denyLock(t);
  let polls = 0;
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    sleep: 0,
    attempts: 2,
    readTip() {
      if (++polls === 1) {
        lock.mock.restore();
        dropReplicas(dir);
        fs.unlinkSync(path.join(dir, BASE + '.incident'));
        writeIncident(dir, { status: 'READY', updatedAt: now - 1000 });
      } else publishV2(dir, id, 2, 'READY');
      return BASE;
    }
  });
  assert.strictEqual(result, 'blocked');
  assert.strictEqual(polls, 2);
});

test('an active journal restores a missing legacy replica during mainBlocked', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  cleanup(path.join(dir, 'observed'));
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'RECHECK');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  cleanup(path.join(cache, 'gitguardex'));
  publishV2(dir, id, 2, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a versioned denial survives a file-only inbox', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'RECHECK');
  const mock = t.mock.method(fs, 'mkdirSync', () => {
    throw new Error('offline');
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  mock.mock.restore();
  fs.unlinkSync(path.join(dir, BASE + '.incident'));
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  publishV2(dir, id, 2, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('a cached legacy approval respects clock rollback after publisher cleanup', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  now -= 1000;
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  now += 1000;
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});
test('mixed protocol repeat publication on a coarse clock invalidates prior coverage', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  const stat = fs.fstatSync;
  t.mock.method(fs, 'fstatSync', (fd, opts) =>
    opts?.bigint ? { dev: 1n, ino: 2n, ctimeNs: 3n, mtimeNs: 4n } : stat(fd, opts)
  );
  writeIncident(dir, { updatedAt: now - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY', updatedAt: now });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'RECHECK');
  writeIncident(dir, { updatedAt: now - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  publishV2(dir, id, 2, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a lock outage retains a hidden legacy blocker before both replicas disappear', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'RECHECK');
  const lock = denyLock(t);
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    attempts: 1,
    readTip() {
      lock.mock.restore();
      dropReplicas(dir);
      publishV2(dir, id, 2, 'READY');
      return BASE;
    }
  });
  assert.strictEqual(result, 'blocked');
});

test('a versioned READY cannot bypass rollback of a legacy approval', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  now -= 1000;
  publishV2(dir, require('node:crypto').randomUUID(), 2, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  now += 1000;
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('mirror equality is independent of JSON field order', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  publishV2(dir, require('node:crypto').randomUUID(), 2, 'READY');
  const file = path.join(dir, BASE + '.json');
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(record).reverse())));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});
test('contended mixed protocol repeat publication on a coarse clock invalidates prior coverage', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const now = Date.now();
  const stat = fs.fstatSync;
  t.mock.method(fs, 'fstatSync', (fd, opts) =>
    opts?.bigint ? { dev: 1n, ino: 2n, ctimeNs: 3n, mtimeNs: 4n } : stat(fd, opts)
  );
  writeIncident(dir, { updatedAt: now - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  writeIncident(dir, { status: 'READY', updatedAt: now });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'RECHECK');
  const lock = denyLock(t);
  writeIncident(dir, { updatedAt: now - 1000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  lock.mock.restore();
  publishV2(dir, id, 2, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('malformed journal still repairs the surviving versioned denial', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  publishV2(dir, require('node:crypto').randomUUID(), 1, 'RECHECK');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  cleanup(path.join(dir, 'observed'));
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  fs.writeFileSync(path.join(dir, BASE + '.incident'), '{');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  cleanup(path.join(cache, 'gitguardex'));
  fs.unlinkSync(path.join(dir, BASE + '.incident'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a stale mirror cannot bypass rollback of a newer legacy approval', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  now -= 1000;
  writeIncident(dir, { status: 'READY', updatedAt: now - 86400000 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  now += 1000;
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('invalid revision metadata in an orphan mirror still repairs a lost denial replica', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'RECHECK');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  cleanup(path.join(dir, 'observed'));
  fs.unlinkSync(path.join(dir, BASE + '.incident'));
  writeIncident(dir, { status: 'READY', incidentId: id, revision: 0 });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  cleanup(path.join(cache, 'gitguardex'));
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
});

test('a failed journal spool cannot hide the legacy mirror during recovery', async (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  const id = require('node:crypto').randomUUID();
  publishV2(dir, id, 1, 'RECHECK');
  const mkdir = fs.mkdirSync;
  const write = fs.writeFileSync;
  let polls = 0;
  let outage = false;
  t.mock.method(fs, 'mkdirSync', (file, ...args) => {
    if (outage && String(file).includes('incidents-' + BASE)) throw new Error('offline');
    return mkdir(file, ...args);
  });
  t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (outage && String(file).includes('.gx-incident-')) throw new Error('offline');
    return write(file, ...args);
  });
  const result = await waitForMainHealth({
    dir,
    base: BASE,
    attempts: 2,
    sleep: 0,
    readTip() {
      dropReplicas(dir);
      outage = ++polls === 1;
      if (outage) writeIncident(dir);
      else publishV2(dir, id, 2, 'READY');
      return BASE;
    }
  });
  assert.strictEqual(polls, 2);
  assert.strictEqual(result, 'blocked');
});

test('a committed legacy repair retires the emergency hold before replica loss', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  writeIncident(dir, { updatedAt: Date.now() - 1000 });
  const outage = t.mock.method(fs, 'mkdirSync', () => {
    throw new Error('offline');
  });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  outage.mock.restore();
  assert.ok(fs.readdirSync(dir).some((name) => name.endsWith('.blocked')));
  writeIncident(dir, { status: 'READY' });
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  dropReplicas(dir);
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
});

test('expiry removes obsolete incident IDs and abandoned tips without rearming a live publication', (t) => {
  const dir = makeDir();
  t.after(() => cleanup(dir));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const old = require('node:crypto').randomUUID();
  publishV2(dir, old, 2, 'READY');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  const live = require('node:crypto').randomUUID();
  publishV2(dir, live, 1, 'RECHECK');
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), true);
  now += 7200001;
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  assert.strictEqual(mainBlocked(BASE, 'ordinary', dir), false);
  const folder = path.join(dir, 'observed', 'incidents-' + BASE);
  assert.deepStrictEqual(
    fs.readdirSync(folder).map((name) => name.split('.')[0]),
    [live]
  );
  fs.unlinkSync(path.join(dir, BASE + '.json'));
  fs.unlinkSync(path.join(dir, BASE + '.incident'));
  assert.strictEqual(mainBlocked(OTHER, 'ordinary', dir), false);
  assert.strictEqual(fs.existsSync(folder), false);
});
