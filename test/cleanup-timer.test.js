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
  assert.equal(diskPressure('/', () => { throw new Error('inaccessible'); }), 'normal');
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
