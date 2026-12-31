// `gx cleanup --install-timer` / `--uninstall-timer`: the hourly systemd user
// timer that runs `gx cleanup --discover --apply`.

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, readFileSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const {
  installCleanupTimer,
  diskPressure,
  cleanupSchedule,
  pressurePaths,
  uninstallCleanupTimer,
  cleanupTimerCommand
} = require('../package/gitguardex/src/finish/cleanup-timer');

test('pressure uses available bytes and fails closed on a probe error', () => {
  const pressure = (bavail) => diskPressure('/', () => ({ bavail, bsize: 1000 }));
  assert.equal(pressure(30000000), 'normal');
  assert.equal(pressure(29999999), 'low');
  assert.equal(pressure(10000000), 'low');
  assert.equal(pressure(9999999), 'critical');
  assert.equal(pressure(-1), 'normal');
  assert.equal(
    diskPressure('/', () => {
      throw new Error('inaccessible');
    }),
    'normal'
  );
});

test('only completed full timer sweeps suppress healthy retries, not delayed hourly runs', (t) => {
  const { home } = harness(t);
  const env = { GUARDEX_CLEANUP_TIMER: '1', CACHE_DIRECTORY: home };
  const late = new Date(2026, 11, 31, 10, 35).getTime();
  assert.equal(cleanupSchedule(false, env, late).scheduled, false);
  assert.equal(cleanupSchedule(true, {}, late).scheduled, false);
  const full = cleanupSchedule(true, env, late);
  assert.equal(full.extra, false);
  assert.equal(full.pressureOnly, false);
  assert.equal(cleanupSchedule(true, env, late - 30 * 60000).pressureOnly, false);
  assert.equal(cleanupSchedule(true, { GUARDEX_CLEANUP_TIMER: '1' }, late).pressureOnly, false);
  assert.equal(cleanupSchedule(true, {}, late).pressureOnly, false);
  let now = late;
  t.mock.method(Date, 'now', () => now);
  full.complete();
  const extra = cleanupSchedule(true, env, late + 600000);
  assert.equal(extra.pressureOnly, true);
  now += 3600000;
  extra.complete();
  assert.equal(cleanupSchedule(true, env, Date.now()).pressureOnly, false);
});

test('timer stamps follow local hours in a half-hour offset zone', (t) => {
  const previous = process.env.TZ;
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
  process.env.TZ = 'Asia/Kolkata';
  const env = { GUARDEX_CLEANUP_TIMER: '1', CACHE_DIRECTORY: harness(t).home };
  const at = (hour, minute) => new Date(2026, 11, 31, hour, minute).getTime();
  let now = at(10, 5);
  t.mock.method(Date, 'now', () => now);
  cleanupSchedule(true, env).complete();
  now = at(10, 35);
  assert.equal(cleanupSchedule(true, env).pressureOnly, true);
  cleanupSchedule(true, env, now, ['/other']).complete();
  assert.equal(cleanupSchedule(true, env, at(11, 0), ['/other']).pressureOnly, false);
  assert.equal(cleanupSchedule(true, env, at(11, 0)).pressureOnly, false);
});

test('a sweep crossing the hour suppresses retries only for its roots in the completion hour', (t) => {
  const { home } = harness(t);
  const env = { GUARDEX_CLEANUP_TIMER: '1', CACHE_DIRECTORY: home };
  const start = new Date(2026, 11, 31, 10, 59).getTime();
  const end = start + 120000;
  const full = cleanupSchedule(true, env, start, ['/a', '/b'], 1);
  t.mock.method(Date, 'now', () => end);
  full.complete();
  assert.equal(cleanupSchedule(true, env, end, ['/b', '/a'], 1).extra, true);
  assert.equal(cleanupSchedule(true, env, end, ['/a', '/b'], 2).extra, false);
  assert.equal(cleanupSchedule(true, env, end, ['/a', '/c'], 1).extra, false);
  assert.equal(cleanupSchedule(true, env, end + 3600000, ['/a', '/b'], 1).extra, false);
});

test('oversized pressure lists discard both pressure levels', () => {
  const low = '/' + 'x'.repeat(59995);
  const listing = `worktree /main\0worktree ${low}\0worktree /c\0`;
  const probe = (dir) => dir === '/c' ? 'critical' : 'low';
  assert.deepEqual(pressurePaths(listing, probe), { low, critical: '/c' });
  assert.deepEqual(pressurePaths(listing + 'worktree /more', probe), { low: '', critical: '' });
});

test('pressure follows linked paths, not their parent filesystem', () => {
  const listing = [
    'worktree /healthy',
    'HEAD abc',
    'worktree /mnt/low space',
    'worktree /critical',
    'worktree /line\nbreak'
  ].join('\0');
  const probe = (dir) =>
    diskPressure(dir, () => ({
      bavail: dir === '/healthy' ? 50 : dir === '/critical' ? 5 : 20,
      bsize: 1e9
    }));
  assert.deepEqual(pressurePaths(listing, probe), { low: '/mnt/low space', critical: '/critical' });
  assert.deepEqual(pressurePaths('worktree /critical\0worktree /healthy', probe), {
    low: '',
    critical: ''
  });
});

function harness(t) {
  const home = mkdtempSync(path.join(tmpdir(), 'gx-cleanup-timer-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const systemctl = (...args) => {
    calls.push(args.join(' '));
    return { status: 0, stdout: '', stderr: '' };
  };
  const unitDir = path.join(home, '.config/systemd/user');
  return { home, calls, systemctl, unitDir };
}

test('install-timer writes the hourly discover cleanup units once and enables the timer', (t) => {
  const { home, calls, systemctl, unitDir } = harness(t);
  const env = { PATH: '/opt/bin:/usr/bin' };
  const first = installCleanupTimer({
    home,
    env,
    systemctl,
    node: '/n/node',
    cli: '/g/gx.js',
    roots: ['/w']
  });
  assert.deepEqual(
    first.results.map(({ status }) => status),
    ['created', 'created']
  );
  assert.deepEqual(calls, ['daemon-reload', 'enable --now gx-worktree-cleanup.timer']);

  const service = readFileSync(path.join(unitDir, 'gx-worktree-cleanup.service'), 'utf8');
  assert.ok(
    service.includes(
      'ExecStart="/n/node" "/g/gx.js" "cleanup" "--discover" "--apply" "--root" "/w"'
    ),
    service
  );
  assert.ok(service.includes('Environment="PATH=/opt/bin:/usr/bin"'), service);
  const timer = readFileSync(path.join(unitDir, 'gx-worktree-cleanup.timer'), 'utf8');
  assert.match(timer, /OnCalendar=hourly/);
  assert.match(timer, /OnCalendar=\*-\*-\* \*:15,30,45:00/);
  assert.match(service, /Environment=GUARDEX_CLEANUP_TIMER=1/);
  assert.match(timer, /Persistent=true/);

  const second = installCleanupTimer({
    home,
    env,
    systemctl,
    node: '/n/node',
    cli: '/g/gx.js',
    roots: ['/w']
  });
  assert.ok(second.results.every(({ status }) => status === 'unchanged'));
});

test('install-timer escapes systemd specifiers and fails loudly without a user bus', (t) => {
  const { home, systemctl, unitDir } = harness(t);
  installCleanupTimer({
    home,
    env: { PATH: '/usr/bin' },
    systemctl,
    node: '/n/node',
    cli: '/g/gx.js',
    roots: ['/a %h $X']
  });
  const service = readFileSync(path.join(unitDir, 'gx-worktree-cleanup.service'), 'utf8');
  assert.ok(service.includes('"/a %%h $$X"'), service);
  // Environment= does not expand $: only % is doubled in PATH.
  installCleanupTimer({ home, env: { PATH: '/p $D/%h' }, systemctl });
  const second = readFileSync(path.join(unitDir, 'gx-worktree-cleanup.service'), 'utf8');
  assert.ok(second.includes('Environment="PATH=/p $D/%%h"'), second);
  assert.throws(
    () =>
      installCleanupTimer({
        home,
        env: {},
        systemctl: () => ({ status: 1, stderr: 'no user bus' })
      }),
    /daemon-reload failed: no user bus/
  );
});

test('uninstall-timer disables the timer and removes both units', (t) => {
  const { home, calls, systemctl, unitDir } = harness(t);
  installCleanupTimer({ home, env: {}, systemctl });
  calls.length = 0;
  const { removed } = uninstallCleanupTimer({ home, env: {}, systemctl });
  assert.equal(removed.length, 2);
  assert.ok(!existsSync(path.join(unitDir, 'gx-worktree-cleanup.timer')));
  assert.deepEqual(calls, ['disable --now gx-worktree-cleanup.timer', 'daemon-reload']);
});

test('cleanup timer command: ignores other cleanup args and rejects mixed flags', (t) => {
  const { home, systemctl } = harness(t);
  const deps = { home, env: {}, systemctl };
  assert.equal(cleanupTimerCommand(['--discover'], deps), false);
  assert.throws(
    () => cleanupTimerCommand(['--install-timer', '--apply'], deps),
    /--apply cannot be used with --install-timer/
  );
  assert.throws(
    () => cleanupTimerCommand(['--install-timer', '--root'], deps),
    /--root requires a directory/
  );
  assert.throws(
    () => cleanupTimerCommand(['--uninstall-timer', '--root', '/x'], deps),
    /--root cannot be used/
  );
  assert.throws(
    () => cleanupTimerCommand(['--install-timer', '--uninstall-timer'], deps),
    /cannot be used together/
  );
});
