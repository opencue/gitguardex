'use strict';

// `git add -A` by hand must not pick up the lock registry gx just created.

const cp = require('node:child_process');
const {
  test,
  assert,
  fs,
  path,
  initRepo,
  seedCommit,
  defineSpawnSuite
} = require('./helpers/install-test-helpers');

const REGISTRY = '.omx/state/agent-file-locks.json';
const LOCK_PY = path.resolve(
  __dirname,
  '../package/gitguardex/templates/scripts/agent-file-locks.py'
);

function git(repo, ...args) {
  const res = cp.spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout;
}

function claim(checkout, branch, file = 'work.txt') {
  const res = cp.spawnSync('python3', [LOCK_PY, 'claim', '--branch', branch, file], {
    cwd: checkout,
    encoding: 'utf8'
  });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(fs.existsSync(path.join(checkout, REGISTRY)));
}

defineSpawnSuite('a new lock registry is excluded from git', () => {
  test('claims in the main checkout and in a worktree stay out of `git add -A`', () => {
    const repo = initRepo({ branch: 'main' });
    seedCommit(repo);
    const exclude = path.join(repo, '.git', 'info', 'exclude');
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.writeFileSync(exclude, '*.local');
    const lane = path.join(path.dirname(repo), 'lane');
    git(repo, 'worktree', 'add', '-q', '-b', 'agent/test/lane', lane);
    fs.writeFileSync(path.join(lane, 'work.txt'), 'work\n');

    claim(lane, 'agent/test/lane');
    git(lane, 'add', '-A');
    assert.equal(git(lane, 'diff', '--cached', '--name-only'), 'work.txt\n');
    assert.equal(fs.readFileSync(exclude, 'utf8'), `*.local\n/${REGISTRY}\n`);

    claim(repo, 'main', 'other.txt');
    git(repo, 'add', '-A');
    assert.equal(git(repo, 'ls-files', '--', REGISTRY), '');
    assert.equal(fs.readFileSync(exclude, 'utf8'), `*.local\n/${REGISTRY}\n`);
  });

  test('a registry from before the exclusion is covered at the next claim', () => {
    const repo = initRepo({ branch: 'main' });
    seedCommit(repo);
    fs.mkdirSync(path.join(repo, '.omx', 'state'), { recursive: true });
    fs.writeFileSync(path.join(repo, REGISTRY), '{"locks":{}}\n');
    claim(repo, 'main');
    git(repo, 'add', '-A');
    assert.equal(git(repo, 'ls-files', '--', REGISTRY), '');
  });

  test('a repository that already ignores it keeps its exclude file as it was', () => {
    const repo = initRepo({ branch: 'main' });
    fs.writeFileSync(path.join(repo, '.gitignore'), '.omx/\n');
    seedCommit(repo);
    const exclude = path.join(repo, '.git', 'info', 'exclude');
    const before = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : null;
    claim(repo, 'main');
    assert.equal(fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : null, before);
  });
});
