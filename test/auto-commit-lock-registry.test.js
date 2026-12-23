'use strict';

// Auto-commit must leave the lock registry out: once committed, every checkout inherits its claims and
// `gx cleanup` takes merged worktrees for in use. Both implementations run against the same real repositories.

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
const { autoCommitWorktreeForFinish } = require('../package/gitguardex/src/finish');

const REGISTRY = '.omx/state/agent-file-locks.json';
const CODEX_AGENT = path.resolve(
  __dirname,
  '../package/gitguardex/templates/scripts/codex-agent.sh'
);

function git(repo, ...args) {
  const res = cp.spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

const COMMIT = {
  'gx finish': (repo) =>
    autoCommitWorktreeForFinish(repo, repo, git(repo, 'branch', '--show-current'), {}),
  'codex-agent': (repo) => {
    const script = `set -euo pipefail\n${
      fs.readFileSync(CODEX_AGENT, 'utf8').match(/^stage_worktree_changes\(\) \{\n[\s\S]*?^\}$/m)[0]
    }\nstage_worktree_changes "$1"\n`;
    const res = cp.spawnSync('bash', ['-c', script, 'bash', repo], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    git(repo, 'commit', '--no-verify', '-m', 'auto');
  }
};

function repoWith({ ignored = false, tracked = false, staged = false }) {
  const repo = initRepo({ branch: 'main' });
  seedCommit(repo);
  git(repo, 'checkout', '-q', '-b', 'agent/test/lane');
  const file = path.join(repo, REGISTRY);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"locks":{}}\n');
  if (tracked) {
    git(repo, 'add', '-f', REGISTRY);
    git(repo, 'commit', '--no-verify', '-m', 'registry');
    fs.writeFileSync(file, '{"locks":{},"changed":true}\n');
  }
  if (ignored) fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.omx/\n');
  if (staged) git(repo, 'add', '-f', REGISTRY);
  fs.writeFileSync(path.join(repo, 'work.txt'), 'work\n');
  return repo;
}

defineSpawnSuite('auto-commit leaves the lock registry out', () => {
  for (const [name, commit] of Object.entries(COMMIT)) {
    for (const state of [
      {},
      { ignored: true },
      { staged: true },
      { ignored: true, staged: true },
      { tracked: true }
    ]) {
      test(`${name}: ${Object.keys(state).join(' + ') || 'untracked'}`, () => {
        const repo = repoWith(state);
        commit(repo);
        const files = git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n');
        assert.ok(files.includes('work.txt'), `committed: ${files}`);
        assert.ok(!files.includes(REGISTRY), `committed: ${files}`);
      });
    }

    for (const ignored of [true, false]) {
      test(`${name}: a staged removal of the registry is committed (ignored: ${ignored})`, () => {
        const repo = repoWith({ tracked: true, ignored });
        git(repo, 'rm', '-q', '-f', '--cached', REGISTRY);
        commit(repo);
        assert.equal(git(repo, 'ls-tree', '-r', '--name-only', 'HEAD', REGISTRY), '');
        assert.ok(fs.existsSync(path.join(repo, REGISTRY)), 'the local file stays');
      });
    }
  }
});
