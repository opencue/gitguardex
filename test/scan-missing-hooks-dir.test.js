const { test, assert, fs, path, cp, runNode, initRepo } = require('./helpers/install-test-helpers');

const MISSING_HOOKS_DIR = '.githooks-does-not-exist';

test('scan reports git-hooks-off first when core.hooksPath folder is missing', () => {
  const repoDir = initRepo();
  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  // A relative hooks path resolves against the repository root.
  cp.execFileSync('git', ['config', 'core.hooksPath', MISSING_HOOKS_DIR], { cwd: repoDir });

  result = runNode(['scan', '--target', repoDir], repoDir);
  assert.equal(result.status, 2, result.stderr || result.stdout);

  const findingLines = String(result.stdout)
    .split('\n')
    .filter((line) => line.startsWith('[ERROR]'));
  assert.ok(findingLines.length > 0, 'expected at least one error finding');
  assert.match(
    findingLines[0],
    /^\[ERROR\] git-hooks-off:/,
    `expected git-hooks-off first, got: ${result.stdout}`
  );
  assert.match(result.stdout, /fix: 'gx setup'/);

  // The named fix does fix it.
  result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  result = runNode(['scan', '--target', repoDir], repoDir);
  assert.doesNotMatch(result.stdout, /git-hooks-off/);
});

test('scan reports git-hooks-off for an absolute core.hooksPath that is no folder', () => {
  const repoDir = initRepo();
  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  for (const hooksPath of ['/tmp/guardex-no-such-hooks-dir', '/dev/null', '/dev/null/hooks']) {
    cp.execFileSync('git', ['config', 'core.hooksPath', hooksPath], { cwd: repoDir });
    result = runNode(['scan', '--target', repoDir], repoDir);
    assert.equal(result.status, 2, result.stderr || result.stdout);
    assert.match(result.stdout, /^\[ERROR\] git-hooks-off:/m);
  }
});

test('scan does not report git-hooks-off when core.hooksPath folder exists', () => {
  const repoDir = initRepo();
  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const hooksDir = path.join(repoDir, '.custom-hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  cp.execFileSync('git', ['config', 'core.hooksPath', hooksDir], { cwd: repoDir });

  result = runNode(['scan', '--target', repoDir], repoDir);
  assert.doesNotMatch(result.stdout, /git-hooks-off/);
});

test('scan does not report git-hooks-off when core.hooksPath is unset', () => {
  const repoDir = initRepo();
  let result = runNode(['setup', '--target', repoDir, '--no-global-install'], repoDir);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  result = runNode(['scan', '--target', repoDir], repoDir);
  assert.doesNotMatch(result.stdout, /git-hooks-off/);
});
