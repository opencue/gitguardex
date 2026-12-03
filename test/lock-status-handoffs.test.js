const {
  test,
  assert,
  path,
  initRepo,
  seedCommit,
  runHumanCmd,
  runLockTool
} = require('./helpers/install-test-helpers');

test('local lock status shows pending handoffs to the owner without an agent session', () => {
  const owner = initRepo();
  seedCommit(owner);
  const branch = runHumanCmd('git', ['branch', '--show-current'], owner).stdout.trim();
  const requester = path.join(owner, 'requester-worktree');
  const file = 'handover.txt';
  const env = { GUARDEX_AGENT_ID: '' };
  const git = runHumanCmd(
    'git',
    ['worktree', 'add', '-q', '-b', 'agent/requester', requester],
    owner
  );
  assert.equal(git.status, 0, git.stderr);

  const claim = runLockTool(['claim', '--branch', branch, file], owner, env);
  assert.equal(claim.status, 0, claim.stderr);
  const request = runLockTool(['handoff-request', '--', file], requester, env);
  assert.equal(request.status, 0, request.stderr);
  const id = request.stdout.match(/\b[a-f0-9]{32}\b/)[0];

  const ownerStatus = runLockTool(['status'], owner, env);
  assert.equal(ownerStatus.status, 0, ownerStatus.stderr);
  assert.match(ownerStatus.stdout, new RegExp(`${id} pending: handover\\.txt`));
  assert.doesNotMatch(runLockTool(['status'], requester, env).stdout, new RegExp(id));

  const approval = runLockTool(['handoff-approve', id], owner, env);
  assert.equal(approval.status, 0, approval.stderr);
  assert.doesNotMatch(runLockTool(['status'], owner, env).stdout, new RegExp(id));
});
