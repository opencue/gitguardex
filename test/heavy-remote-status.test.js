const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const cli = path.join(__dirname, '../package/gitguardex/bin/multiagent-safety.js');
const linux = process.platform === 'linux' && spawnSync('python3', ['--version']).status === 0;

/** A repository whose status script runs `body`, and `gx queue` inside one of its folders. */
function project(t, body, { configured = 'status.sh --json "two words"' } = {}) {
  const temp = mkdtempSync(path.join(tmpdir(), 'gx-remote-status-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = path.join(temp, 'repo');
  mkdirSync(path.join(repo, 'web'), { recursive: true });
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: repo }).status, 0);
  git('init', '-q');
  if (configured) git('config', 'guardex.heavyRemoteStatus', configured);
  if (body !== null)
    writeFileSync(path.join(repo, 'status.sh'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  writeFileSync(path.join(temp, 'answer'), '');
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: '/nonexistent',
    XDG_RUNTIME_DIR: temp,
    GUARDEX_HEAVY_CPU_PRESSURE: '0'
  };
  delete env.GUARDEX_HEAVY_REMOTE;
  delete env.GUARDEX_HEAVY_REMOTE_STATUS_TIMEOUT_MS;
  const run = (args = [], extra = {}) => {
    const result = spawnSync(process.execPath, [cli, 'queue', ...args], {
      cwd: path.join(repo, 'web'),
      env: { ...env, ...extra },
      encoding: 'utf8',
      timeout: 30000
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  return { repo, run };
}

const job = (command, seconds, head = 'abc1234') => ({ command, head, seconds });
const prints = (value) => `cat <<'END'\n${JSON.stringify(value)}\nEND`;
const busy = {
  name: 'hasznoserver',
  places: 2,
  running: [job('pnpm test', 123), job('pnpm lint', 5)],
  waiting: [job('tsc', 45)]
};
const noAnswer = /\nCheck server: no answer\n/;

test(
  'gx queue shows the check server after the local list, and in the JSON',
  { skip: !linux },
  (t) => {
    // Says where it ran and with what, to check the folder and the words of the config value.
    const { run } = project(
      t,
      `[ -f status.sh ] && [ "$1|$2" = "--json|two words" ] || exit 1\n${prints(busy)}`
    );
    const text = run();
    assert.match(text, /^Heavy jobs: /);
    assert.match(text, /\n\nCheck server hasznoserver: 2\/2 running, 1 waiting\n/);
    assert.match(
      text,
      / {2}▶ pnpm test\n {6}abc1234 · for 2 min\n {2}▶ pnpm lint\n {6}abc1234 · for 5 s\n/
    );
    assert.ok(!text.includes('free place'));
    assert.deepEqual(JSON.parse(run(['--json'])).checkServer, busy);
  }
);

test('an empty server is shown without jobs', { skip: !linux }, (t) => {
  const { run } = project(t, prints({ name: 'box', places: 2, running: [], waiting: [] }));
  assert.match(
    run(),
    /\nCheck server box: 0\/2 running, 0 waiting\n( {2}It has a free place while jobs wait here\.\n)?$/
  );
});

test('a free place is named only while jobs wait here', { skip: !linux }, () => {
  const script = `
const { serverLines } = require(${JSON.stringify(path.join(__dirname, '../package/gitguardex/src/heavy'))});
const server = { name: 'box', places: 2, running: [], waiting: [] };
console.log(JSON.stringify([serverLines(server, 1), serverLines(server, 0)]));`;
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const [waits, idle] = JSON.parse(result.stdout);
  assert.equal(waits.at(-1), '  It has a free place while jobs wait here.');
  assert.equal(idle.length, 2);
});

test('a failing, broken or oversized answer is one short line', { skip: !linux }, (t) => {
  for (const body of [
    `${prints(busy)}\nexit 1`,
    "echo '{broken'",
    prints({ name: 'box', places: 2, running: 'no', waiting: [] }),
    prints({ ...busy, name: 'x'.repeat(70000) }),
    'echo'
  ]) {
    const { run } = project(t, body);
    assert.match(run(), noAnswer, body.slice(0, 40));
    assert.deepEqual(JSON.parse(run(['--json'])).checkServer, { error: 'no answer' });
  }
});

test('a script that hangs is stopped, with what it started', { skip: !linux }, (t) => {
  const { repo, run } = project(t, 'sleep 30 &\necho $! > child\nwait');
  const started = Date.now();
  assert.match(run([], { GUARDEX_HEAVY_REMOTE_STATUS_TIMEOUT_MS: '1000' }), noAnswer);
  assert.ok(Date.now() - started < 15000);
  const pid = require('node:fs').readFileSync(path.join(repo, 'web/../child'), 'utf8').trim();
  const state = spawnSync('ps', ['-o', 'stat=', '-p', pid], { encoding: 'utf8' }).stdout.trim();
  assert.ok(state === '' || state.startsWith('Z'), `still running: ${state}`);
});

test('control characters from the server never reach the terminal', { skip: !linux }, (t) => {
  const dirty = 'a\x1b[2J\nb\x07\x9b';
  const { run } = project(
    t,
    prints({ name: dirty, places: 1, running: [job(dirty, 1, dirty)], waiting: [] })
  );
  const shown = [
    run().split('\nCheck server ')[1],
    JSON.stringify(JSON.parse(run(['--json'])).checkServer)
  ];
  for (const output of shown) {
    assert.doesNotMatch(output, /[\x00-\x09\x0b-\x1f\x7f-\x9f]|\\u00|\\[nrtb]/);
    assert.match(output, /a \[2J b/);
  }
});

test(
  'an older branch without the script shows nothing, one outside the repository is not run',
  {
    skip: !linux
  },
  (t) => {
    assert.ok(!project(t, null).run().includes('Check server'));
    const outside = project(t, null, { configured: '../outside.sh' });
    writeFileSync(path.join(outside.repo, '../outside.sh'), `#!/bin/sh\n${prints(busy)}\n`, {
      mode: 0o755
    });
    assert.match(outside.run(), noAnswer);
  }
);

test('nothing configured or switched off shows nothing and runs nothing', { skip: !linux }, (t) => {
  const plain = project(t, prints(busy), { configured: '' });
  assert.ok(!plain.run().includes('Check server'));
  assert.ok(!('checkServer' in JSON.parse(plain.run(['--json']))));
  const off = project(t, `: > called\n${prints(busy)}`);
  assert.ok(!off.run([], { GUARDEX_HEAVY_REMOTE: '0' }).includes('Check server'));
  assert.ok(!require('node:fs').existsSync(path.join(off.repo, 'called')));
});

test('a failing local report does not wait for the script', { skip: !linux }, (t) => {
  const { repo } = project(t, 'exec sleep 25');
  const bin = path.join(repo, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'python3'), '#!/bin/sh\necho boom >&2\nexit 1\n', { mode: 0o755 });
  const started = Date.now();
  const result = spawnSync(process.execPath, [cli, 'queue'], {
    cwd: repo,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GUARDEX_HEAVY_REMOTE: '1' },
    encoding: 'utf8',
    timeout: 30000
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /boom/);
  assert.ok(Date.now() - started < 15000);
});

test('a link that leads out of the repository is not run', { skip: !linux }, (t) => {
  const { repo, run } = project(t, null);
  writeFileSync(path.join(repo, '../outside.sh'), `#!/bin/sh\n${prints(busy)}\n`, { mode: 0o755 });
  symlinkSync('../outside.sh', path.join(repo, 'status.sh'));
  assert.match(run(), noAnswer);
});
