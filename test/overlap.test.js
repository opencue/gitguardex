const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cli = path.resolve(__dirname, '../package/gitguardex/bin/multiagent-safety.js');
const {
  SHARED_BY,
  overlapLines,
  parseArgs,
  sharedFiles
} = require('../package/gitguardex/src/overlap');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-overlap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GUARDEX_HEAVY_ACTIVE: '',
    GUARDEX_OVERLAP_HINT: '',
    TMPDIR: dir,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t'
  };
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const run = (command, args, extra = {}) =>
    spawnSync(command, args, { cwd: repo, env: { ...env, ...extra }, encoding: 'utf8' });
  const git = (...args) => {
    const result = run('git', args);
    assert.equal(result.status, 0, result.stderr);
  };
  const commit = (file, text, title) => {
    fs.writeFileSync(path.join(repo, file), text);
    git('add', '-A');
    git('commit', '-qm', title);
  };
  const gx = (...args) => {
    const result = run(process.execPath, [cli, 'overlap', ...args]);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  return { repo, run, git, commit, gx };
}
const text = (first, third, last) =>
  [first, 'two', third, 'four', 'five', 'six', last, ''].join('\n');

test('a file that everybody changes is no overlap', () => {
  const others = Array.from({ length: SHARED_BY }, (_, i) => ({
    branch: `b${i}`,
    files: i ? ['hub'] : ['hub', 'mine']
  }));
  assert.deepEqual(
    sharedFiles(['hub', 'mine'], others).map((o) => [o.branch, o.files]),
    [['b0', ['mine']]]
  );
});

test('names open work on the same files, not landed or included branches', (t) => {
  const { git, commit, gx } = fixture(t);
  git('init', '-qb', 'main');
  commit('a é', text('one', 'three', 'seven'), 'start');
  // More landed leftovers on this file than SHARED_BY: they must not hide the open one.
  for (let i = 0; i <= SHARED_BY; i += 1) {
    git('switch', '-qc', `feat/landed-${i}`, 'main');
    commit('a é', text(`ONE ${i}`, 'three', 'seven'), `landed work ${i}`);
    commit(`only-${i}`, 'x', 'a file that is not mine');
    git('switch', '-q', 'main');
    git('merge', '-q', '--squash', `feat/landed-${i}`);
    git('commit', '-qm', `landed (#${i})`);
  }
  git('switch', '-qc', 'feat/rank');
  commit('a é', text(`ONE ${SHARED_BY}`, 'three', 'other'), 'Google positions');
  git('switch', '-qc', 'feat/else', 'main');
  commit('b', 'x', 'something else');
  // Added and unchanged since on main: found by merging, not by comparing changes.
  git('switch', '-qc', 'feat/same', 'main');
  commit('c', 'one\n', 'first half');
  commit('c', 'one\ntwo\n', 'second half');
  git('switch', '-q', 'main');
  commit('c', 'one\ntwo\n', 'same result');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  // No history in common (as gh-pages): must not break the comparison with the others.
  git('switch', '-q', '--orphan', 'pages');
  commit('a é', 'site', 'pages');
  git('switch', '-q', 'main');
  git('switch', '-qc', 'feat/base');
  commit('a é', text(`ONE ${SHARED_BY}`, 'mine', 'seven'), 'my first part');
  git('switch', '-qc', 'feat/mine');
  commit('c', 'one\ntwo\nthree\n', 'my second part');

  assert.deepEqual(
    JSON.parse(gx('--json')).map((o) => [o.branch, o.files]),
    [['feat/rank', ['a é']]]
  );
  assert.match(gx(), /feat\/rank \(.*\): a é\n/);
  assert.deepEqual(
    JSON.parse(gx('google', 'POSITIONS', '--json')).map((o) => o.branch),
    ['feat/rank']
  );
  assert.match(gx('google nothing'), /No open branch about this/);
  git('switch', '-q', '--detach', 'main');
  assert.match(gx(), /No other open branch/);
});

test(
  'the run-heavy hint: once per commit, on stderr, can be turned off',
  { skip: process.platform !== 'linux' },
  (t) => {
    const { git, commit, run } = fixture(t);
    git('init', '-qb', 'main');
    commit('a', 'one\n', 'start');
    git('switch', '-qc', 'feat/other');
    commit('a', 'other\n', 'other work');
    git('switch', '-qc', 'feat/mine', 'main');
    commit('a', 'mine\n', 'my work');
    const code = `require(${JSON.stringify(path.resolve(__dirname, '../package/gitguardex/src/overlap'))}).overlapHint()`;
    const hint = (extra) => run(process.execPath, ['-e', code], extra);
    assert.equal(hint({ GUARDEX_OVERLAP_HINT: '0' }).stderr, '');
    const first = hint();
    assert.match(first.stderr, /feat\/other \(.*\): a\n/);
    assert.equal(first.stdout, '');
    assert.equal(first.status, 0);
    assert.equal(hint().stderr, '');
  }
);

test(
  'run-heavy asks for the hint before it hands over to the queue',
  { skip: process.platform !== 'linux' },
  () => {
    const src = path.resolve(__dirname, '../package/gitguardex/src');
    const code = `
    require(${JSON.stringify(path.join(src, 'overlap'))}).overlapHint = () => console.log('hint');
    process.execve = () => { console.log('queue'); process.exit(0); };
    require(${JSON.stringify(path.join(src, 'heavy'))}).runHeavy(['--', 'true']);`;
    assert.equal(
      spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' }).stdout,
      'hint\nqueue\n'
    );
  }
);

test('the MCP tool answers with a bounded list', (t) => {
  const { repo, git, commit } = fixture(t);
  git('init', '-qb', 'main');
  commit('a', 'one\n', 'start');
  git('switch', '-qc', 'feat/many');
  for (let i = 0; i < 40; i += 1) fs.writeFileSync(path.join(repo, `f${i}`), 'x');
  commit('a', 'two\n', 'Many files');
  git('switch', '-q', 'main');
  const [found, ...rest] = require('../package/gitguardex/src/mcp/server').callTool(
    'find_overlap',
    { repo, words: ['many', '--json'] }
  );
  assert.deepEqual(
    [found.branch, found.fileCount, found.files.length, rest.length],
    ['feat/many', 41, 20, 0]
  );
});

test('arguments', () => {
  assert.deepEqual(parseArgs(['google serp', '--days', '5']).words, ['google', 'serp']);
  assert.throws(() => parseArgs(['--day', '5']), /Unknown option/);
  assert.throws(() => parseArgs(['--days', 'x']), /above 0/);
  const many = Array.from({ length: 10 }, (_, i) => ({
    branch: `b${i}`,
    ago: 'now',
    files: ['f'],
    titles: []
  }));
  assert.match(overlapLines(many, false).at(-1), /and 2 more/);
});
