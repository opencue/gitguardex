// The autofinish watcher (scripts/agent-autofinish-watch.sh) is what the
// SessionStart shim (scripts/agent-stalled-report.sh) expects. It must:
//   - flag agent/* worktrees that are stalled (work present, no open PR), and
//   - report merged-but-retained lanes as prunable (the post-merge cleanup gap).
// Healthy in-flight lanes (open PR) stay silent so the shim shows nothing.

const {
  test,
  assert,
  fs,
  os,
  path,
  cp,
  initRepo,
  seedCommit,
  runHumanCmd,
  createFakeGhScript,
  defineSpawnSuite,
} = require('./helpers/install-test-helpers');

const WATCHER = path.resolve(__dirname, '..', 'scripts', 'agent-autofinish-watch.sh');

// gh stub: report `mergedBranch` for `pr list --state merged`, nothing for open.
function fakeGh(mergedBranch = '') {
  const body = [
    'state=""',
    'for a in "$@"; do',
    '  case "$prev" in --state) state="$a";; esac',
    '  prev="$a"',
    'done',
    `if [[ "$state" == "merged" && -n "${mergedBranch}" ]]; then echo "${mergedBranch}"; fi`,
    'exit 0',
  ].join('\n');
  return createFakeGhScript(body).fakePath;
}

function makeLane(repoDir, branch, { commitAhead = false, dirty = false } = {}) {
  const wt = path.join(repoDir, '.omc', 'agent-worktrees', branch.replace(/\//g, '__'));
  const add = runHumanCmd('git', ['worktree', 'add', '-b', branch, wt, 'main'], repoDir);
  assert.equal(add.status, 0, add.stderr || add.stdout);
  if (commitAhead) {
    fs.writeFileSync(path.join(wt, 'work.txt'), 'change\n');
    assert.equal(runHumanCmd('git', ['add', '-A'], wt).status, 0);
    assert.equal(runHumanCmd('git', ['commit', '-m', 'lane work'], wt).status, 0);
  }
  if (dirty) {
    fs.writeFileSync(path.join(wt, 'dirty.txt'), 'uncommitted\n');
  }
  return wt;
}

function runWatcher(repoDir, ghBin, extraArgs = []) {
  return cp.spawnSync(
    'bash',
    [WATCHER, '--once', '--idle-minutes', '0', ...extraArgs],
    { cwd: repoDir, encoding: 'utf8', env: { ...process.env, GUARDEX_GH_BIN: ghBin, GUARDEX_BASE_BRANCH: 'main' } },
  );
}

defineSpawnSuite('agent-autofinish-watch', () => {
  test('flags a stalled lane (commit ahead, no PR) for finish', () => {
    const repoDir = initRepo({ branch: 'main' });
    seedCommit(repoDir);
    makeLane(repoDir, 'agent/test/stalled', { commitAhead: true });

    const res = runWatcher(repoDir, fakeGh());
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /agent\/test\/stalled: 1 commit\(s\) ahead of main, no PR/);
    assert.match(res.stdout, /scanned=1 stalled=1 merged=0/);
  });

  test('flags an uncommitted lane as needing commit + finish', () => {
    const repoDir = initRepo({ branch: 'main' });
    seedCommit(repoDir);
    makeLane(repoDir, 'agent/test/dirty', { dirty: true });

    const res = runWatcher(repoDir, fakeGh());
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /agent\/test\/dirty: 1 uncommitted change\(s\).*needs commit \+ finish/);
    assert.match(res.stdout, /stalled=1/);
  });

  test('reports a merged-but-retained lane as prunable', () => {
    const repoDir = initRepo({ branch: 'main' });
    seedCommit(repoDir);
    makeLane(repoDir, 'agent/test/merged', { commitAhead: true });

    const res = runWatcher(repoDir, fakeGh('agent/test/merged'));
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /agent\/test\/merged: merged PR, worktree retained -> prunable/);
    assert.match(res.stdout, /merged=1/);
    // Without --auto-merge the worktree is reported, never removed.
    assert.ok(fs.existsSync(path.join(repoDir, '.omc', 'agent-worktrees', 'agent__test__merged')));
  });

  test('--auto-merge --dry-run announces the prune without removing the lane', () => {
    const repoDir = initRepo({ branch: 'main' });
    seedCommit(repoDir);
    const wt = makeLane(repoDir, 'agent/test/merged', { commitAhead: true });

    const res = runWatcher(repoDir, fakeGh('agent/test/merged'), ['--auto-merge', '--dry-run']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /\[dry-run\] would prune merged lanes/);
    assert.ok(fs.existsSync(wt), 'dry-run must not remove the worktree');
  });

  test('healthy lane with no work and no PR is silent', () => {
    const repoDir = initRepo({ branch: 'main' });
    seedCommit(repoDir);
    makeLane(repoDir, 'agent/test/idle'); // no commit ahead, no dirt

    const res = runWatcher(repoDir, fakeGh());
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /agent\/test\/idle:/);
    assert.match(res.stdout, /scanned=1 stalled=0 merged=0/);
  });
});

// The SessionStart shim reaps merged lanes itself (no "may I delete this?"
// round-trip through the agent) and reports only lanes that still need a human.
const TEMPLATE_SCRIPTS = path.resolve(__dirname, '..', 'package', 'gitguardex', 'templates', 'scripts');

function runReport(repoDir, ghBin, env = {}) {
  fs.cpSync(TEMPLATE_SCRIPTS, path.join(repoDir, 'scripts'), { recursive: true });
  // Pin the prune primitive to this checkout's script, not a global gx install.
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-report-bin-'));
  fs.writeFileSync(
    path.join(binDir, 'gx'),
    `#!/usr/bin/env bash\n[[ "$1 $2" == "worktree prune" ]] || exit 1\nshift 2\nexec bash "${repoDir}/scripts/agent-worktree-prune.sh" "$@"\n`,
    { mode: 0o755 },
  );
  return cp.spawnSync('bash', [path.join(repoDir, 'scripts', 'agent-stalled-report.sh')], {
    cwd: repoDir,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      GUARDEX_GH_BIN: ghBin,
      GUARDEX_BASE_BRANCH: 'main',
      GUARDEX_AUTOFINISH_IDLE_MINUTES: '0',
      // What the real `gx` sets: the lifecycle runner that pre-remove needs.
      GUARDEX_CLI_ENTRY: path.resolve(__dirname, '..', 'package', 'gitguardex', 'bin', 'multiagent-safety.js'),
      ...env,
    },
  });
}

defineSpawnSuite('agent-stalled-report auto-reap', () => {
  test('removes a clean merged lane without asking and reports nothing stalled', () => {
    const repoDir = initRepo({ branch: 'main' });
    seedCommit(repoDir);
    const wt = makeLane(repoDir, 'agent/test/merged');

    const res = runReport(repoDir, fakeGh('agent/test/merged'));
    assert.equal(res.status, 0, res.stderr);
    assert.ok(!fs.existsSync(wt), `merged clean lane must be reaped:\n${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /Auto-removed 1 merged agent worktree/);
    assert.doesNotMatch(res.stdout, /Stalled agent worktrees/);
  });

  test('keeps a dirty merged lane and still reports it', () => {
    const repoDir = initRepo({ branch: 'main' });
    seedCommit(repoDir);
    const wt = makeLane(repoDir, 'agent/test/merged', { dirty: true });

    const res = runReport(repoDir, fakeGh('agent/test/merged'));
    assert.equal(res.status, 0, res.stderr);
    assert.ok(fs.existsSync(path.join(wt, 'dirty.txt')), 'dirty work must survive');
    assert.match(res.stdout, /agent\/test\/merged: merged PR, worktree retained -> prunable/);
  });

  test('GUARDEX_AUTO_REAP_MERGED=0 restores report-only behavior', () => {
    const repoDir = initRepo({ branch: 'main' });
    seedCommit(repoDir);
    const wt = makeLane(repoDir, 'agent/test/merged');

    const res = runReport(repoDir, fakeGh('agent/test/merged'), { GUARDEX_AUTO_REAP_MERGED: '0' });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(fs.existsSync(wt));
    assert.match(res.stdout, /merged PR, worktree retained -> prunable/);
  });
});
