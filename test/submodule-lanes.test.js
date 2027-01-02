const {
  test,
  assert,
  fs,
  path,
  createBootstrappedRepo,
  initRepo,
  seedCommit,
  runCmd,
  runBranchStart,
  extractCreatedWorktree
} = require('./helpers/install-test-helpers');
const {
  isManagedAgentWorktree,
  resolveSharedRepoRoot
} = require('../package/gitguardex/src/finish/post-branch-finish-cleanup');

test('a lane of a submodule stands in its checkout, not below the git dir of the parent', () => {
  const { repoDir: source } = createBootstrappedRepo({ committed: true });
  const parent = initRepo();
  seedCommit(parent);
  const added = runCmd(
    'git',
    ['-c', 'protocol.file.allow=always', 'submodule', 'add', source, 'apps/shop'],
    parent
  );
  assert.equal(added.status, 0, added.stderr);
  const shop = fs.realpathSync(path.join(parent, 'apps/shop'));

  const first = runBranchStart(['one', 'claude', '--new'], shop);
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const lane = extractCreatedWorktree(first.stdout);
  assert.equal(path.dirname(lane), path.join(shop, '.omc/agent-worktrees'));

  // From inside that lane too: beside it, and cleanup knows it as its own.
  const second = runBranchStart(['two', 'claude', '--new'], lane);
  assert.equal(second.status, 0, second.stderr || second.stdout);
  assert.equal(path.dirname(extractCreatedWorktree(second.stdout)), path.dirname(lane));
  assert.equal(resolveSharedRepoRoot(lane), shop);
  assert.ok(isManagedAgentWorktree(shop, lane));
  assert.equal(resolveSharedRepoRoot(source), fs.realpathSync(source));
});
