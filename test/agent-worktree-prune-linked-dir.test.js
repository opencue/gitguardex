'use strict';

// Field 2026-12-23: worktrees were moved to another disk with a link left in
// their place. git empties such a worktree and then fails to rmdir the link,
// which stopped the cleanup of the whole repository.

const {
  test,
  assert,
  fs,
  path,
  initRepo,
  seedCommit,
  runHumanCmd,
  runWorktreePrune,
  createFakeGhScript,
  defineSpawnSuite
} = require('./helpers/install-test-helpers');

defineSpawnSuite('agent-worktree-prune: worktree behind a link', () => {
  test('removes the moved directory and its link, and goes on with the rest', () => {
    const repoDir = initRepo({ branch: 'main' });
    seedCommit(repoDir);
    const lanes = path.join(repoDir, '.omx', 'agent-worktrees');
    const disk = path.join(path.dirname(repoDir), 'other-disk');
    fs.mkdirSync(disk, { recursive: true });
    for (const name of ['a-moved', 'b-plain']) {
      const add = ['worktree', 'add', '-b', `agent/test/${name}`, path.join(lanes, name), 'main'];
      assert.equal(runHumanCmd('git', add, repoDir).status, 0);
    }
    const link = path.join(lanes, 'a-moved');
    const moved = path.join(disk, 'a-moved');
    fs.renameSync(link, moved);
    fs.symlinkSync(moved, link);

    const { fakeBin } = createFakeGhScript('echo ""\n');
    const res = runWorktreePrune(['--base', 'main', '--delete-branches'], repoDir, {
      GUARDEX_GH_BIN: path.join(fakeBin, 'gh')
    });

    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.ok(!fs.existsSync(moved), 'the moved directory is gone');
    assert.throws(() => fs.lstatSync(link), { code: 'ENOENT' });
    assert.ok(!fs.existsSync(path.join(lanes, 'b-plain')), 'the next worktree is cleaned too');
  });
});
