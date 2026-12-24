// A sweep over hundreds of worktrees must not pay once per worktree for facts
// that belong to the whole run:
//
// - /proc is scanned once to decide what to keep, and again only for a worktree
//   that is about to be removed.
// - With a truncated merged-PR list, at most 20 branches are probed one by one;
//   one listing of the merged history answers the rest.

const {
  test,
  assert,
  fs,
  path,
  initRepo,
  seedCommit,
  runHumanCmd,
  runWorktreePrune,
  createFakeBin,
  createFakeGhScript,
  defineSpawnSuite
} = require('./helpers/install-test-helpers');

function git(args, cwd) {
  const res = runHumanCmd('git', args, cwd);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return res.stdout.trim();
}

function makeWorktree(repoDir, branch) {
  const wt = path.join(repoDir, '.omx', 'agent-worktrees', branch.replace(/\//g, '__'));
  git(['worktree', 'add', '-b', branch, wt, 'main'], repoDir);
  return wt;
}

function commitFile(cwd, name) {
  fs.writeFileSync(path.join(cwd, name), `${name}\n`);
  git(['add', name], cwd);
  git(['commit', '--no-verify', '-m', name], cwd);
}

// A `find` that answers the /proc scan itself and counts it. The first scan
// reports one unrelated cwd; later ones report `laterCwd`.
function fakeProcScan(laterCwd = '/') {
  const realFind = runHumanCmd('bash', ['-c', 'command -v find'], process.cwd()).stdout.trim();
  const { fakeBin } = createFakeBin(
    'find',
    `
if [[ "$1" == "$GUARDEX_PROC_DIR" ]]; then
  echo scan >> "$SCAN_LOG"
  if [[ "$(wc -l < "$SCAN_LOG")" -eq 1 ]]; then echo /; else echo "${laterCwd}"; fi
  exit 0
fi
exec "${realFind}" "$@"
`
  );
  const scanLog = path.join(fakeBin, 'scans.log');
  const procDir = path.join(fakeBin, 'proc');
  fs.mkdirSync(procDir);
  return {
    env: {
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
      GUARDEX_PROC_DIR: procDir,
      SCAN_LOG: scanLog
    },
    scans: () => fs.readFileSync(scanLog, 'utf8').trim().split('\n').length
  };
}

// Bulk merged list: always truncated (3 dummy rows against a limit of 3).
// `merged` maps branch -> head SHA for the per-branch probe and the full list.
function fakeGhMergedHistory(merged, { fullListFails = false } = {}) {
  const rows = Object.entries(merged).map(([branch, sha]) => `${branch} ${sha}`);
  const cases = Object.entries(merged)
    .map(([branch, sha]) => `    "${branch}") echo "${branch} ${sha}" ;;`)
    .join('\n');
  const { fakeBin } = createFakeGhScript(`
echo "$*" >> "$GH_LOG"
if [[ "$*" == *"--head "* ]]; then
  head="$*"; head="\${head#*--head }"; head="\${head%% *}"
  case "$head" in
${cases}
  esac
elif [[ "$*" == *"--limit 10000 "* ]]; then
  ${fullListFails ? 'exit 1' : `printf '%s\\n' ${rows.map((row) => `"${row}"`).join(' ')}`}
else
  for i in 1 2 3; do echo "dummy/branch-$i ${'a'.repeat(40)}"; done
fi
`);
  const log = path.join(fakeBin, 'gh.log');
  return {
    env: {
      GUARDEX_GH_BIN: path.join(fakeBin, 'gh'),
      GUARDEX_MERGED_PR_LOOKUP_LIMIT: '3',
      GH_LOG: log
    },
    calls: (needle) =>
      fs
        .readFileSync(log, 'utf8')
        .split('\n')
        .filter((line) => line.includes(needle)).length
  };
}

// 30 lanes without a worktree, all one commit ahead of main; b05 and b25 merged.
function runManyBranches(ghOptions) {
  const repoDir = initRepo({ branch: 'main' });
  seedCommit(repoDir);
  git(['checkout', '-b', 'scratch'], repoDir);
  commitFile(repoDir, 'ahead.txt');
  const tip = git(['rev-parse', 'HEAD'], repoDir);
  git(['checkout', 'main'], repoDir);
  const branches = Array.from(
    { length: 30 },
    (_, i) => `agent/test/b${String(i).padStart(2, '0')}`
  );
  for (const branch of branches) git(['branch', branch, tip], repoDir);

  const gh = fakeGhMergedHistory({ [branches[5]]: tip, [branches[25]]: tip }, ghOptions);
  const res = runWorktreePrune(
    ['--base', 'main', '--include-pr-merged', '--delete-branches'],
    repoDir,
    {
      ...gh.env,
      GUARDEX_PRUNE_NOW_EPOCH: '0'
    }
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);

  const left = git(
    ['for-each-ref', '--format=%(refname:short)', 'refs/heads/agent'],
    repoDir
  ).split('\n');
  assert.deepEqual(
    left,
    branches.filter((_, i) => i !== 5 && i !== 25),
    res.stdout
  );
  return gh;
}

defineSpawnSuite('agent-worktree-prune — shared facts are computed once', () => {
  test('one process scan for kept worktrees, fresh ones only for removal candidates', () => {
    const repoDir = initRepo({ branch: 'main' });
    seedCommit(repoDir);
    const merged = makeWorktree(repoDir, 'agent/test/merged');
    const dirty = makeWorktree(repoDir, 'agent/test/dirty');
    fs.writeFileSync(path.join(dirty, 'wip.txt'), 'wip\n');
    const unmerged = Array.from({ length: 6 }, (_, i) => {
      const wt = makeWorktree(repoDir, `agent/test/unmerged-${i}`);
      commitFile(wt, `wip-${i}.txt`);
      return wt;
    });
    const proc = fakeProcScan();

    const res = runWorktreePrune(['--base', 'main', '--delete-branches'], repoDir, {
      ...proc.env,
      GUARDEX_PRUNE_NOW_EPOCH: '0'
    });

    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.ok(!fs.existsSync(merged), res.stdout);
    for (const wt of [dirty, ...unmerged]) assert.ok(fs.existsSync(wt), res.stdout);
    // Snapshot, dirty candidate, merged candidate, and merged after its hook.
    assert.equal(proc.scans(), 4, res.stdout);
  });

  test('a process that appears after the snapshot still keeps the worktree', () => {
    const repoDir = initRepo({ branch: 'main' });
    seedCommit(repoDir);
    const wt = makeWorktree(repoDir, 'agent/test/entered-late');
    const proc = fakeProcScan(fs.realpathSync(wt));

    const res = runWorktreePrune(['--base', 'main', '--delete-branches'], repoDir, {
      ...proc.env,
      GUARDEX_PRUNE_NOW_EPOCH: '0'
    });

    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.ok(fs.existsSync(wt), res.stdout);
    assert.match(res.stdout, /Skipping live process worktree/);
  });

  test('a truncated merged list costs 20 probes and one full listing', () => {
    const gh = runManyBranches();
    assert.equal(gh.calls('--head '), 20);
    assert.equal(gh.calls('--limit 10000 '), 1);
  });

  test('a failed full listing falls back to probing every branch', () => {
    const gh = runManyBranches({ fullListFails: true });
    assert.equal(gh.calls('--head '), 30);
    assert.equal(gh.calls('--limit 10000 '), 1);
  });
});
