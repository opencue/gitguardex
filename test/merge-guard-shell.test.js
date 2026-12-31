const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cli = path.resolve(__dirname, '../package/gitguardex/bin/multiagent-safety.js');
const { version } = require('../package/gitguardex/package.json');
const HEAD = 'a'.repeat(40);

// A gh of a few lines: pull request 5 is green, every other one is red. It shows what reached it.
const fakeGh = (name) => `#!/usr/bin/env bash
# fake ${name}
case "$*" in
  --version) echo "gh version ${name}"; exit ;;
  'alias list') cat "$HOME/.config/gh/config.yml" 2>/dev/null; exit ;;
  *'--hostname github.com repos/acme/shop/pulls/'*) a="$*"; n=\${a##*/}; echo "$n" > "$HOME/asked"; echo '{"head":{"sha":"${HEAD}"}}'; exit ;;
  *'--hostname github.com repos/acme/shop/commits/'*) [ "$(cat "$HOME/asked")" = 5 ] && s=success || s=failure; echo '[{"context":"gx/gate","state":"'$s'"}]'; exit ;;
esac
case $1 in
  cat | api) cat; exit ;;
  end) exit "$2" ;;
  tty) [ -t 0 ] && echo tty || echo none; exit ;;
  wait) trap 'echo term; exit 7' TERM; echo ready; while :; do sleep 0.05; done ;;
esac
printf '[%s]' "$@"; echo
`;

// An update brings a binary: bash is one that is always there and has a --version. The end tells two apart.
const binaryGh = (name) =>
  Buffer.concat([
    fs.readFileSync(spawnSync('bash', ['-c', 'type -P bash'], { encoding: 'utf8' }).stdout.trim()),
    Buffer.from(name)
  ]);
/** Does nothing by itself: the real gh is the one beside it. */
const WRAPPER = '#!/bin/sh\nexec "${0%/*}/gh-real" "$@"\n';

function setup(t, { repos = { 'acme/shop': {} } } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-merge-guard-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, '.local/bin');
  const tools = path.join(home, 'tools');
  const own = path.join(home, 'own');
  const tmp = path.join(home, 'tmp');
  for (const dir of [bin, tools, own, tmp]) fs.mkdirSync(dir, { recursive: true });
  for (const tool of ['bash', 'cat', 'env', 'git', 'mktemp', 'readlink', 'rm', 'sleep']) {
    const found = spawnSync('bash', ['-c', `type -P ${tool}`], { encoding: 'utf8' }).stdout.trim();
    fs.symlinkSync(found, path.join(tools, tool));
  }
  // An rm of this machine may be a stand-in that calls the next one, so the folders with an rm stay in PATH.
  const system = process.env.PATH.split(':').filter((dir) => {
    const has = (name) => fs.existsSync(path.join(dir, name));
    return dir && has('rm') && !has('node') && !has('gh');
  });
  const env = { HOME: home, PATH: [own, bin, tools, ...system].join(':'), TMPDIR: tmp };
  const it = {
    ...{ home, bin, tools, own, tmp, env },
    gh: path.join(bin, 'gh'),
    real: path.join(bin, 'gh-real'),
    helper: path.join(bin, '.gx-merge-guard'),
    settings: path.join(home, '.config/gitguardex/merge-guard.json'),
    write(file, text, mode = 0o755) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.rmSync(file, { force: true });
      fs.writeFileSync(file, text, { mode });
    },
    run(command, args, options = {}) {
      const done = spawnSync(command, args, {
        ...{ cwd: home, encoding: 'utf8', timeout: 30_000, ...options },
        env: { ...env, ...options.env }
      });
      return { code: done.status, out: done.stdout, err: done.stderr };
    },
    gx: (...args) => it.run(process.execPath, [cli, 'merge-guard', ...args]),
    call: (args, options) => it.run('gh', args, options),
    tree: () => fs.readdirSync(bin).sort()
  };
  it.write(it.gh, fakeGh('1'));
  if (repos) it.write(it.settings, JSON.stringify({ repos }), 0o644);
  return it;
}

function ok(done) {
  assert.equal(done.code, 0, done.err + done.out);
  return done.out;
}

const installed = (t, options) => {
  const it = setup(t, options);
  ok(it.gx('install'));
  return it;
};
const RED = ['pr', 'merge', '6', '--repo', 'acme/shop'];
const GREEN = ['pr', 'merge', '5', '--repo', 'acme/shop'];

test('install: pins a green merge, refuses a red one, leaves nothing in the temporary folder', (t) => {
  const it = installed(t);
  assert.match(ok(it.gx('check')), /active at .*before gh version 1/);
  assert.equal(
    ok(it.call(GREEN)),
    `[pr][merge][--match-head-commit][${HEAD}][5][--repo][acme/shop]\n`
  );
  const red = it.call(RED);
  assert.equal(red.code, 1);
  assert.equal(red.out, '');
  assert.match(red.err, /NOT MERGED.*"failure"[\s\S]*gx batch[\s\S]*github\.com[\s\S]*not allowed/);
  assert.equal(
    ok(it.call(['pr', 'merge', '6', '-R', 'else/where', '-b', 'a  b\n'])),
    '[pr][merge][6][-R][else/where][-b][a  b\n]\n'
  );
  assert.deepEqual(fs.readdirSync(it.tmp), []);
});

test('the installed copy needs neither gitguardex nor a node in PATH, and no .js setting above it', (t) => {
  const it = installed(t);
  it.write(path.join(it.home, 'package.json'), '{"type":"module"}', 0o644);
  assert.equal(it.run('bash', ['-c', 'type -P node']).code, 1);
  assert.match(ok(it.call(GREEN)), /match-head-commit/);
  const inside = fs.readdirSync(it.helper).find((name) => name.startsWith(version));
  for (const file of ['merge-guard/decide.js', 'land/proof.js'])
    assert.doesNotMatch(
      fs.readFileSync(path.join(it.helper, inside, file), 'utf8'),
      /gitguardex\/src/
    );
});

test('twice: the real gh stays the real gh', (t) => {
  const it = installed(t);
  const before = it.tree();
  ok(it.gx('install'));
  assert.deepEqual(it.tree(), before);
  assert.equal(fs.readFileSync(it.real, 'utf8'), fakeGh('1'));
  assert.match(ok(it.call(GREEN)), /match-head-commit/);
});

test('an install during another one changes nothing, one that died is no obstacle', (t) => {
  const it = setup(t);
  const lock = path.join(it.bin, '.gx-merge-guard.lock');
  fs.writeFileSync(lock, String(process.pid));
  assert.match(it.gx('install').err, /at work/);
  assert.equal(fs.readFileSync(it.gh, 'utf8'), fakeGh('1'));
  fs.writeFileSync(lock, String(spawnSync('true').pid));
  ok(it.gx('install'));
  assert.equal(fs.existsSync(lock), false);
});

test('update of gh: check sees it, install takes the new one', (t) => {
  const it = installed(t);
  it.write(it.gh, binaryGh('2'));
  const check = it.gx('check');
  assert.equal(check.code, 1);
  assert.match(check.out, /update of gh has replaced it/);
  ok(it.gx('install'));
  assert.match(ok(it.gx('check')), /before GNU bash/);
  assert.deepEqual(fs.readFileSync(it.real), binaryGh('2'));
  it.write(it.gh, binaryGh('3'));
  ok(it.gx('remove'));
  assert.deepEqual(fs.readFileSync(it.gh), binaryGh('3'));
  assert.deepEqual(it.tree(), ['gh']);
});

/** The command refuses with these words, and every file in the folder keeps its bytes. */
function refuses(it, args, words) {
  const bytes = () => it.tree().map((name) => [name, read(path.join(it.bin, name))]);
  const read = (file) => (fs.statSync(file).isFile() ? fs.readFileSync(file, 'hex') : 'folder');
  const before = bytes();
  const done = it.gx(...args);
  assert.equal(done.code, 1, done.out);
  assert.match(done.err, words);
  assert.deepEqual(bytes(), before);
}

test('a gh-real of somebody else: install changes nothing', (t) => {
  const it = setup(t);
  it.write(it.real, fakeGh('only'));
  for (const gh of [WRAPPER, binaryGh('x')]) {
    it.write(it.gh, gh);
    refuses(it, ['install'], /gh-real was not put there by this guard/);
  }
  // Also in a folder of its own without a gh.
  it.write(path.join(it.own, 'gh-real'), fakeGh('own'));
  refuses(it, ['install', '--dir', it.own], /not put there by this guard/);
  assert.deepEqual(fs.readdirSync(it.own), ['gh-real']);
  assert.equal(fs.readFileSync(path.join(it.own, 'gh-real'), 'utf8'), fakeGh('own'));
});

test('gh replaced by a script after the install: neither install nor remove touches gh-real', (t) => {
  const it = installed(t);
  it.write(it.gh, WRAPPER);
  for (const command of ['install', 'remove'])
    refuses(it, [command], /replaced by a script after the install[\s\S]*Look at .*gh/);
  assert.equal(fs.readFileSync(it.real, 'utf8'), fakeGh('1'));
  // The same bytes as gh-real: nothing can be lost.
  it.write(it.gh, fakeGh('1'));
  ok(it.gx('install'));
  assert.equal(fs.readFileSync(it.real, 'utf8'), fakeGh('1'));
  ok(it.gx('remove'));
  assert.equal(fs.readFileSync(it.gh, 'utf8'), fakeGh('1'));
  assert.deepEqual(it.tree(), ['gh']);
});

test('remove does not take a gh that is no program, or a gh-real that is no link of --dir', (t) => {
  const it = installed(t);
  it.write(it.gh, 'notes', 0o644);
  refuses(it, ['remove', '--dir', it.bin], /is no program/);
  fs.rmSync(it.gh);
  ok(it.gx('remove', '--dir', it.bin));
  assert.equal(fs.readFileSync(it.gh, 'utf8'), fakeGh('1'));
  ok(it.gx('install', '--dir', it.own));
  const real = path.join(it.own, 'gh-real');
  it.write(real, fakeGh('own'));
  refuses(it, ['remove'], /not the link this guard made/);
  assert.equal(fs.readFileSync(real, 'utf8'), fakeGh('own'));
});

test('gh gone after the install: --dir does not put a link over the only copy', (t) => {
  const it = installed(t);
  fs.rmSync(it.gh);
  it.write(path.join(it.tools, 'gh'), fakeGh('tools'));
  refuses(it, ['install', '--dir', it.bin], /not the link this guard made/);
  assert.equal(fs.readFileSync(it.real, 'utf8'), fakeGh('1'));
});

test('check: an older guard, and another gh earlier in PATH', (t) => {
  const it = installed(t);
  const [stamp] = fs.readdirSync(it.helper).filter((name) => name.startsWith(version));
  fs.renameSync(path.join(it.helper, stamp), path.join(it.helper, '0.0.1-old'));
  it.write(it.gh, fs.readFileSync(it.gh, 'utf8').replaceAll(stamp, '0.0.1-old'));
  assert.match(ok(it.gx('check')), /another version \(0\.0\.1-old\)/);
  assert.match(ok(it.call(GREEN)), /match-head-commit/);
  ok(it.gx('install'));
  assert.doesNotMatch(ok(it.gx('check')), /another version/);
  assert.equal(fs.existsSync(path.join(it.helper, '0.0.1-old')), false);
  it.write(path.join(it.own, 'gh'), fakeGh('own'));
  const check = it.gx('check');
  assert.equal(check.code, 1);
  assert.match(check.out, /PATH finds .*own\/gh before/);
});

test('foreign guard: nothing without --replace, which keeps its real gh', (t) => {
  const it = setup(t);
  const guard = '#!/usr/bin/env bash\n# gh-guard: of somebody else\nexec "${0%/*}/gh-real" "$@"\n';
  it.write(it.real, fakeGh('kept'));
  it.write(it.gh, guard);
  const refused = it.gx('install');
  assert.equal(refused.code, 1);
  assert.match(refused.err, /another guard already stands/);
  assert.equal(it.gx('check').code, 1);
  assert.equal(fs.readFileSync(it.gh, 'utf8'), guard);
  assert.deepEqual(it.tree(), ['gh', 'gh-real']);
  ok(it.gx('install', '--replace'));
  assert.match(ok(it.gx('check')), /gh version kept/);
  ok(it.gx('remove'));
  assert.equal(fs.readFileSync(it.gh, 'utf8'), fakeGh('kept'));
});

test('foreign guard without its real gh: --replace changes nothing', (t) => {
  const it = setup(t);
  it.write(it.gh, '#!/bin/sh\n# gh-guard: x\n');
  assert.match(it.gx('install', '--replace').err, /real gh of the guard/);
  assert.deepEqual(it.tree(), ['gh']);
});

test('remove: a link is a link again, and a second time is no error', (t) => {
  const it = setup(t);
  it.write(path.join(it.home, 'cellar/gh'), fakeGh('1'));
  fs.rmSync(it.gh);
  fs.symlinkSync('../../cellar/gh', it.gh);
  ok(it.gx('install'));
  assert.match(ok(it.call(GREEN)), /match-head-commit/);
  ok(it.gx('remove'));
  assert.equal(fs.readlinkSync(it.gh), '../../cellar/gh');
  assert.deepEqual(it.tree(), ['gh']);
  assert.match(ok(it.gx('remove')), /nothing to remove/);
  assert.equal(it.gx('check').code, 1);
});

test('--dir: a guard in a folder of its own, that follows updates of gh and goes without a trace', (t) => {
  const it = setup(t);
  assert.match(it.gx('install', '--dir', it.tools).err, /does not come before/);
  ok(it.gx('install', '--dir', it.own));
  ok(it.gx('check'));
  assert.match(ok(it.call(GREEN)), /match-head-commit/);
  it.write(it.gh, fakeGh('2'));
  assert.match(ok(it.gx('install')), /own\/gh is guarded/);
  assert.match(ok(it.gx('check')), /gh version 2/);
  ok(it.gx('remove'));
  assert.deepEqual(fs.readdirSync(it.own), []);
  assert.deepEqual(it.tree(), ['gh']);
  ok(it.gx('install'));
  assert.match(it.gx('install', '--dir', it.own).err, /already stands/);
});

test('a folder that cannot be written to: says so and names --dir', (t) => {
  const it = setup(t);
  fs.chmodSync(it.home, 0o755);
  fs.chmodSync(it.bin, 0o555);
  // Root may write everywhere, so there the installer runs as somebody else.
  const other = process.getuid() === 0 ? 'process.setgid(65534); process.setuid(65534);' : '';
  const module = JSON.stringify(path.resolve(cli, '../../src/merge-guard'));
  const code = `const { mergeGuard } = require(${module}); ${other} mergeGuard(['install'])`;
  const done = it.run(process.execPath, ['-e', code]);
  fs.chmodSync(it.bin, 0o755);
  assert.notEqual(done.code, 0);
  assert.match(done.err, /cannot write to .*--dir <folder>/);
  assert.deepEqual(it.tree(), ['gh']);
});

/** What cannot be a merge goes on, what may be one does not. */
function failsClosed(it, options) {
  assert.equal(ok(it.call(['pr', 'list'], options)), '[pr][list]\n');
  assert.equal(
    ok(it.call(['pr', 'create', '-t', 'merge it'], options)),
    '[pr][create][-t][merge it]\n'
  );
  for (const args of [RED, GREEN, ['api', '-X', 'PUT', 'repos/acme/shop/pulls/5/merge']]) {
    const done = it.call(args, options);
    assert.equal(done.code, 1, args.join(' '));
    assert.equal(done.out, '');
    assert.match(done.err, /NOT DONE[\s\S]*gx merge-guard install/);
  }
}

test('missing node', (t) => {
  const it = installed(t);
  const node = path.join(it.helper, 'node');
  fs.rmSync(node);
  fs.symlinkSync('/nowhere/node', node);
  failsClosed(it);
  assert.match(it.gx('check').out, /node is missing/);
  // A node of PATH does as well; one that is broken does not decide anything.
  fs.symlinkSync(process.execPath, path.join(it.tools, 'node'));
  assert.match(ok(it.call(GREEN)), /match-head-commit/);
  it.write(path.join(it.tools, 'node'), '#!/usr/bin/env bash\nexit 1\n');
  failsClosed(it);
});

test('missing helper', (t) => {
  const it = installed(t);
  fs.rmSync(it.helper, { recursive: true });
  failsClosed(it);
  assert.match(it.gx('check').out, /NOT complete/);
  ok(it.gx('install'));
  assert.match(ok(it.call(GREEN)), /match-head-commit/);
});

test('no temporary folder: a merge cannot be pinned, everything else goes on', (t) => {
  const it = installed(t);
  const options = { env: { TMPDIR: path.join(it.home, 'gone') } };
  assert.equal(it.call(GREEN, options).code, 1);
  assert.match(it.call(GREEN, options).err, /NOT DONE/);
  assert.match(it.call(RED, options).err, /NOT MERGED/);
  assert.equal(ok(it.call(['pr', 'list'], options)), '[pr][list]\n');
  assert.equal(
    ok(it.call(['pr', 'merge', '6', '-R', 'else/where'], options)),
    '[pr][merge][6][-R][else/where]\n'
  );
});

test('broken settings: a possible merge is refused, everything else goes on', (t) => {
  const it = installed(t);
  it.write(it.settings, '{', 0o644);
  assert.match(it.call(['pr', 'merge', '5', '-R', 'else/where']).err, /cannot be read/);
  assert.equal(ok(it.call(['pr', 'create', '-t', 'merge'])), '[pr][create][-t][merge]\n');
  assert.equal(it.gx('check').code, 1);
  assert.equal(it.gx('add', 'acme/new').code, 1);
  assert.equal(fs.readFileSync(it.settings, 'utf8'), '{');
});

test('aliases of gh are found in its settings, and the folder says the repository', (t) => {
  const it = installed(t);
  it.write(path.join(it.home, '.config/gh/config.yml'), 'm: pr merge\nmm: m\n', 0o644);
  ok(it.run('git', ['init', '-q', 'clone']));
  const cwd = path.join(it.home, 'clone');
  ok(it.run('git', ['remote', 'add', 'origin', 'git@github.com:Acme/Shop.git'], { cwd }));
  assert.match(it.call(['mm', '6'], { cwd }).err, /NOT MERGED/);
  assert.match(ok(it.call(['mm', '5'], { cwd })), /^\[pr\]\[merge\]\[--match-head-commit\]/);
  ok(it.run('git', ['remote', 'set-url', 'origin', 'git@github.com:else/where.git'], { cwd }));
  assert.equal(ok(it.call(['mm', '6'], { cwd })), '[mm][6]\n');
});

test('stdin reaches the real gh, also when the guard had to read it', (t) => {
  const it = installed(t);
  const input = 'a\0b\n'.repeat(50_000);
  assert.equal(ok(it.call(['cat'], { input })), input);
  assert.equal(ok(it.call(['cat', 'merge'], { input })), input);
  const query = JSON.stringify({ query: '{viewer{login}}' });
  assert.equal(ok(it.call(['api', 'graphql', '--input', '-'], { input: query })), query);
  const merge = JSON.stringify({ query: 'mutation{mergePullRequest(input:{}){x}}' });
  const refused = it.call(['api', 'graphql', '--input', '-'], { input: merge });
  assert.deepEqual([refused.code, refused.out], [1, '']);
  assert.deepEqual(fs.readdirSync(it.tmp), []);
});

test('exit codes', (t) => {
  const it = installed(t);
  for (const code of [0, 1, 3, 10, 42]) {
    assert.equal(it.call(['end', String(code)]).code, code);
    assert.equal(it.call(['end', String(code), 'merge']).code, code);
  }
});

for (const more of [[], ['merge']])
  test(`signals reach the real gh itself (${more[0] ?? 'short way'})`, async (t) => {
    const it = installed(t);
    const child = spawn(it.gh, ['wait', ...more], { env: it.env, cwd: it.home });
    let out = '';
    child.stdout.on('data', (data) => {
      out += data;
      if (out === 'ready\n') child.kill('SIGTERM');
    });
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.deepEqual([code, out], [7, 'ready\nterm\n']);
  });

test('add, drop and status keep the settings', (t) => {
  const it = setup(t, { repos: null });
  const added = ok(it.gx('add', 'Acme/Shop', '--gate', 'make gate'));
  assert.match(added, /gx\/gate/);
  assert.match(
    added,
    /^gh-guard: gx land and gx batch write .*or a script .*every merge is refused\.$/m
  );
  ok(it.gx('add', 'acme/shop', '--status', 'ci/all'));
  ok(it.gx('add', 'acme/tools'));
  const read = () => JSON.parse(fs.readFileSync(it.settings, 'utf8'));
  assert.deepEqual(read(), {
    repos: {
      'Acme/Shop': { context: 'ci/all', gate: 'make gate' },
      'acme/tools': { context: 'gx/gate' }
    }
  });
  const status = JSON.parse(ok(it.gx('status', '--json')));
  assert.equal(status.guard.active, false);
  assert.deepEqual(status.repos, read().repos);
  assert.match(ok(it.gx('status')), /not installed[\s\S]*Acme\/Shop {2}ci\/all {2}\(make gate\)/);
  ok(it.gx('drop', 'ACME/shop'));
  assert.deepEqual(Object.keys(read().repos), ['acme/tools']);
  assert.equal(it.gx('drop', 'acme/shop').code, 1);
});
