// `gx cleanup --discover`: find every repository with linked worktrees under
// one or more roots and run the merged + idle prune in each.

const {
  test,
  assert,
  fs,
  os,
  path,
  initRepo,
  seedCommit,
  runHumanCmd,
  runNodeWithEnv,
  createFakeBin,
  createFakeGhScript,
  defineSpawnSuite
} = require('./helpers/install-test-helpers');
const { discoverReposWithWorktrees, reportOrphans } = require('../package/gitguardex/src/finish/discover-repos');
const { parseCleanupArgs } = require('../package/gitguardex/src/cli/args');

function git(args, cwd) {
  const res = runHumanCmd('git', args, cwd);
  assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr || res.stdout}`);
  return res;
}

/** A repo at `<root>/<rel>` with one seed commit on main. */
function makeRepo(root, rel) {
  const dir = path.join(root, rel);
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q', '-b', 'main'], dir);
  git(['config', 'user.email', 'bot@example.com'], dir);
  git(['config', 'user.name', 'Bot'], dir);
  fs.writeFileSync(path.join(dir, 'README.md'), 'seed\n');
  git(['add', '.'], dir);
  git(['commit', '-q', '--no-verify', '-m', 'seed'], dir);
  return dir;
}

function realRoot() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-discover-')));
}

defineSpawnSuite('gx cleanup --discover', () => {
  test('scheduled discovery accelerates only the exact PR on the pressured mount', () => {
    const root = realRoot();
    const repo = makeRepo(root, 'repo');
    const paths = ['healthy', 'critical', 'open', 'no-pr'].map((name) => {
      const dir = path.join(repo, '.omx', 'agent-worktrees', name);
      git(['worktree', 'add', '-q', '-b', 'agent/' + name, dir, 'main'], repo);
      return dir;
    });
    const tip = git(['rev-parse', 'HEAD'], repo).stdout.trim();
    const { fakeBin } = createFakeGhScript(
      `if [[ "$*" == *"--state merged"* ]]; then
        echo "agent/healthy ${tip}"
        echo "agent/critical ${tip}"
        echo "agent/extra ${tip}"
        echo "agent/open ${tip}"
      elif [[ "$*" == *"--state open"* ]]; then
        echo "agent/open"
      fi\n`
    );
    const probe = path.join(root, 'pressure.cjs');
    fs.writeFileSync(probe, `Date.now = () => ${Date.now()};
    require('node:fs').statfsSync = dir => ({
      bsize: 1e9, bavail: ${JSON.stringify([...paths.slice(1), path.join(repo, '.omx', 'agent-worktrees', 'extra')])}.includes(dir) ? 5 : 50
    });`);
    const args = ['cleanup', '--discover', '--root', root, '--apply'];
    const df = createFakeBin('df', 'echo Avail; echo 5000000000');
    const env = {
      PATH: df.fakeBin + path.delimiter + process.env.PATH,
      GUARDEX_GH_BIN: path.join(fakeBin, 'gh'),
      GUARDEX_PRUNE_NOW_EPOCH: String(Math.floor(Date.now() / 1000) + 300),
      NODE_OPTIONS: '--require=' + JSON.stringify(probe),
      CACHE_DIRECTORY: root
    };
    const manual = runNodeWithEnv(args, root, env);
    assert.equal(manual.status, 0, manual.stderr);
    assert.ok(paths.every((dir) => fs.existsSync(dir)), manual.stdout);
    // One bad repo must not cause another full sweep in a healthy sibling.
    const broken = path.join(root, 'broken');
    const orphanRepo = makeRepo(root, 'orphan-only');
    fs.mkdirSync(path.join(orphanRepo, '.omx', 'agent-worktrees', 'leftover'), { recursive: true });
    fs.mkdirSync(path.join(broken, '.git', 'worktrees', 'lane'), { recursive: true });
    const timer = runNodeWithEnv(args, root, { ...env, GUARDEX_CLEANUP_TIMER: '1' });
    assert.equal(timer.status, 1, timer.stdout);
    assert.match(timer.stdout, /Possible orphan .*leftover/);
    assert.match(timer.stderr, /git worktree list .* failed/);
    assert.ok(fs.existsSync(paths[0]), timer.stdout);
    assert.ok(!fs.existsSync(paths[1]), timer.stdout);
    assert.ok(fs.existsSync(paths[2]), timer.stdout);
    assert.match(timer.stdout, /default idle >= 60 min; disk pressure: 15 or 1 min for exact merged PR heads/);
    assert.match(timer.stdout, /Disk pressure: exact merged PR/);
    git(['branch', 'agent/branch-only', 'main'], repo);
    const pending = path.join(repo, '.omx', 'agent-worktrees', 'extra');
    git(['worktree', 'add', '-q', '-b', 'agent/extra', pending, 'main'], repo);
    const extraEnv = {
      ...env,
      GUARDEX_CLEANUP_TIMER: '1',
      GUARDEX_PRUNE_NOW_EPOCH: String(Math.floor(Date.now() / 1000) + 7200)
    };
    const extra = runNodeWithEnv(args, root, extraEnv);
    assert.equal(extra.status, 1, extra.stdout);
    assert.doesNotMatch(extra.stdout, /Possible orphan .*leftover/);
    assert.match(extra.stdout, /Summary: repos=2, failed=1/);
    assert.match(extra.stdout, /Skipping open-PR worktree/);
    assert.ok(!fs.existsSync(pending), extra.stdout);
    for (const dir of [paths[0], paths[2], paths[3]]) assert.ok(fs.existsSync(dir), extra.stdout);
    git(['rev-parse', '--verify', 'agent/branch-only'], repo);

    const failed = runNodeWithEnv(args, root, extraEnv);
    assert.equal(failed.status, 1, failed.stdout);
    assert.match(failed.stderr, /git worktree list .* failed/);
    assert.match(failed.stdout, /Summary: repos=2, failed=1/);
    assert.match(failed.stdout, /Skipping open-PR worktree/);
  });

  test('a full sweep starting after the hour changes still inspects linked repos', () => {
    const root = realRoot();
    const repo = makeRepo(root, 'repo');
    git(['worktree', 'add', '-q', '--detach', path.join(root, 'lane')], repo);
    fs.mkdirSync(path.join(repo, '.omx', 'agent-worktrees', 'leftover'), { recursive: true });
    const env = { GUARDEX_CLEANUP_TIMER: '1', CACHE_DIRECTORY: root };
    const { cleanupSchedule } = require('../package/gitguardex/src/finish/cleanup-timer');
    cleanupSchedule(true, env, Date.now(), [repo], 1).complete();
    const probe = path.join(root, 'clock.cjs');
    fs.writeFileSync(probe, `const fs = require('node:fs');
      const read = fs.readdirSync;
      let now = ${Date.now()};
      Date.now = () => now;
      fs.readdirSync = (dir, ...args) => {
        if (dir === ${JSON.stringify(repo)}) now += 3600000;
        return read(dir, ...args);
      };`);
    const res = runNodeWithEnv(['cleanup', '--discover', '--root', repo, '--max-depth', '1',
      '--apply', '--no-include-pr-merged'], root, { ...env, NODE_OPTIONS: '--require=' + JSON.stringify(probe) });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Possible orphan .*leftover/);
  });

  test('scheduled discovery retries a failed orphan-only inspection', () => {
    const root = realRoot();
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.omx', 'agent-worktrees', 'leftover'), { recursive: true });
    const run = () => runNodeWithEnv(['cleanup', '--discover', '--root', root, '--apply'], root, {
      GUARDEX_CLEANUP_TIMER: '1', CACHE_DIRECTORY: root
    });
    const failed = run();
    assert.equal(failed.status, 1, failed.stdout);
    assert.match(failed.stdout, /Summary: repos=1, failed=1/);
    assert.match(failed.stderr, /git worktree list .* failed/);
    git(['init', '-q'], repo);
    const retry = run();
    assert.equal(retry.status, 0, retry.stderr);
    assert.match(retry.stdout, /Summary: repos=1, failed=0/);
    assert.match(retry.stdout, /Possible orphan .*leftover/);
  });

  test('orphan-only inspections leave the first linked worktree eligible for a full sweep', () => {
    const root = realRoot();
    const empty = makeRepo(root, 'empty');
    const managed = makeRepo(root, 'managed');
    fs.mkdirSync(path.join(managed, '.omx', 'agent-worktrees', 'leftover'), { recursive: true });
    const env = { GUARDEX_CLEANUP_TIMER: '1', CACHE_DIRECTORY: root };
    const res = runNodeWithEnv(['cleanup', '--discover', '--root', root, '--max-depth', '1', '--apply'], root, env);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Summary: repos=2, failed=0/);
    const { cleanupSchedule } = require('../package/gitguardex/src/finish/cleanup-timer');
    for (const repo of [empty, managed]) {
      git(['worktree', 'add', '-q', '--detach', path.join(repo, 'lane')], repo);
      assert.equal(cleanupSchedule(true, env, Date.now(), [repo], 1).pressureOnly, false);
    }
  });

  test('orphan inspection skips symlink loops at both managed path levels', () => {
    const repo = realRoot();
    fs.symlinkSync('.omx', path.join(repo, '.omx'), 'dir');
    fs.mkdirSync(path.join(repo, '.omc'));
    assert.doesNotThrow(() => reportOrphans(repo));
    fs.symlinkSync('agent-worktrees', path.join(repo, '.omc', 'agent-worktrees'), 'dir');
    assert.doesNotThrow(() => reportOrphans(repo));
  });

  test('orphan inspection propagates managed root and nested group read failures', (t) => {
    const repo = makeRepo(realRoot(), 'repo');
    const root = path.join(repo, '.omx', 'agent-worktrees');
    fs.writeFileSync(path.join(repo, '.omc'), 'not a directory');
    assert.doesNotThrow(() => reportOrphans(repo));
    const group = path.join(root, 'group');
    git(['worktree', 'add', '-q', '--detach', path.join(group, 'lane')], repo);
    const read = fs.readdirSync;
    for (const [target, code] of [[root, 'EACCES'], [group, 'EIO']]) {
      const mock = t.mock.method(fs, 'readdirSync', (dir, ...args) => {
        if (dir === target) throw Object.assign(new Error(code), { code });
        return read(dir, ...args);
      });
      assert.throws(() => reportOrphans(repo), { code });
      mock.mock.restore();
    }
    assert.doesNotThrow(() => reportOrphans(repo));
  });

  test('orphan reporting normalizes Git separators before matching groups and lanes', (t) => {
    const repo = realRoot();
    const group = path.join(repo, '.omx', 'agent-worktrees', 'group');
    fs.mkdirSync(path.join(group, 'lane'), { recursive: true });
    const orphan = path.join(group, 'lane-old');
    fs.mkdirSync(orphan);
    const gitRepo = repo.split(path.sep).join('/');
    t.mock.method(require('../package/gitguardex/src/git'), 'gitRun', () => ({
      stdout: `worktree ${gitRepo}\0\0worktree ${gitRepo}/.omx//agent-worktrees/group/lane\0\0`
    }));
    const log = t.mock.method(console, 'log', () => {});
    reportOrphans(repo);
    assert.equal(log.mock.callCount(), 1);
    assert.ok(log.mock.calls[0].arguments[0].includes(JSON.stringify(orphan)));
  });

  test('orphan reporting matches case variants only when they identify the same directory', (t) => {
    const repo = realRoot();
    const root = path.join(repo, '.omx', 'agent-worktrees');
    const lane = path.join(root, 'Group', 'Lane');
    const sibling = path.join(root, 'Group', 'Leftover');
    const direct = path.join(root, 'Direct');
    for (const dir of [lane, sibling, direct]) fs.mkdirSync(dir, { recursive: true });
    const recorded = path.join(root, 'group', 'lane');
    const recordedDirect = path.join(root, 'direct');
    t.mock.method(require('../package/gitguardex/src/git'), 'gitRun', () => ({
      stdout: `worktree ${repo}\0\0worktree ${recorded}\0\0worktree ${recordedDirect}\0\0`
    }));
    const stat = fs.lstatSync;
    const aliases = new Map([
      [path.dirname(recorded), path.dirname(lane)],
      [recorded, lane],
      [recordedDirect, direct]
    ]);
    t.mock.method(fs, 'lstatSync', (dir, options) => stat(aliases.get(dir) ?? dir, options));
    const log = t.mock.method(console, 'log', () => {});
    reportOrphans(repo);
    assert.equal(log.mock.callCount(), 1);
    assert.ok(log.mock.calls[0].arguments[0].includes(JSON.stringify(sibling)));

    aliases.set(recorded, realRoot());
    log.mock.resetCalls();
    reportOrphans(repo);
    assert.ok(log.mock.calls.some((call) => call.arguments[0].includes(JSON.stringify(lane))));
  });

  test('orphan reporting keeps registered groups distinct through a symlinked ancestor', (t) => {
    const parent = realRoot();
    const repo = makeRepo(parent, 'projects/repo');
    fs.symlinkSync(path.join(parent, 'projects'), path.join(parent, 'alias'), 'dir');
    const root = path.join(repo, '.omx', 'agent-worktrees');
    git(['worktree', 'add', '-q', '--detach', path.join(root, 'group', 'lane')], repo);
    git(['worktree', 'add', '-q', '--detach', path.join(root, 'direct')], repo);
    const orphan = path.join(root, 'gro');
    fs.mkdirSync(orphan);
    const sibling = path.join(root, 'group', 'leftover');
    fs.mkdirSync(sibling);
    const managedRoot = path.join(repo, '.omc', 'agent-worktrees');
    git(['worktree', 'add', '-q', '--detach', managedRoot], repo);
    fs.mkdirSync(path.join(managedRoot, 'ordinary-child'));
    const read = fs.readdirSync;
    t.mock.method(fs, 'readdirSync', (dir, ...args) => {
      assert.notEqual(dir, managedRoot, 'never enumerate a registered managed root');
      return read(dir, ...args);
    });
    fs.mkdirSync(path.join(root, 'group', 'lane', 'tracked-content'));
    const log = t.mock.method(console, 'log', () => {});
    reportOrphans(path.join(parent, 'alias', 'repo'));
    assert.equal(log.mock.callCount(), 2);
    for (const dir of [orphan, sibling]) {
      assert.ok(log.mock.calls.some((call) => call.arguments[0].includes(JSON.stringify(dir))));
    }
  });

  test('reports unregistered agent directories even without linked lanes, never removes them', () => {
    const root = realRoot();
    const repo = makeRepo(root, 'repo');
    const orphan = path.join(repo, '.omx', 'agent-worktrees', 'leftover');
    fs.mkdirSync(orphan, { recursive: true });
    fs.writeFileSync(path.join(orphan, 'work'), 'keep');
    const external = path.join(root, 'external');
    fs.mkdirSync(path.join(external, 'agent-worktrees', 'not-an-orphan'), { recursive: true });
    fs.symlinkSync(external, path.join(repo, '.omc'), 'dir');
    const res = runNodeWithEnv(['cleanup', '--discover', '--root', root, '--apply'], root, {});
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Possible orphan .*leftover/);
    assert.doesNotMatch(res.stdout, /not-an-orphan/);
    assert.match(res.stdout, /0 repo\(s\)/);
    assert.equal(fs.readFileSync(path.join(orphan, 'work'), 'utf8'), 'keep');
  });

  test('discovers repos and submodules with linked worktrees, skipping the rest', () => {
    const root = realRoot();
    const withWt = makeRepo(root, 'projects/with-wt');
    git(['worktree', 'add', '-q', '-b', 'feat/a', path.join(root, 'projects/with-wt-a')], withWt);
    // A second worktree of the same repo must not produce a second result.
    git(['worktree', 'add', '-q', '-b', 'feat/b', path.join(root, 'elsewhere/with-wt-b')], withWt);

    const withoutWt = makeRepo(root, 'projects/no-wt');

    const hidden = makeRepo(root, 'projects/app/node_modules/pkg');
    git(['worktree', 'add', '-q', '-b', 'feat/x', path.join(root, 'hidden-wt')], hidden);

    // A real submodule whose own repository has a linked worktree.
    const sub = makeRepo(root, 'sources/sub');
    const parent = makeRepo(root, 'projects/parent');
    git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'libs/sub'], parent);
    const subCheckout = path.join(parent, 'libs/sub');
    git(['worktree', 'add', '-q', '-b', 'feat/sub', path.join(root, 'sub-wt')], subCheckout);

    const reported = [];
    const found = discoverReposWithWorktrees([root, root, path.join(root, 'projects')], {
      onRepo: (repo) => reported.push(repo)
    });
    assert.deepEqual(reported.sort(), [withWt, withoutWt, sub, parent, subCheckout].sort());
    assert.deepEqual(found, [subCheckout, withWt].sort());
  });

  test('max depth limits the search', () => {
    const root = realRoot();
    const deep = makeRepo(root, 'a/b/c/deep');
    git(['worktree', 'add', '-q', '-b', 'feat/d', path.join(root, 'deep-wt')], deep);
    assert.deepEqual(discoverReposWithWorktrees([root], { maxDepth: 3 }), []);
    assert.deepEqual(discoverReposWithWorktrees([root], { maxDepth: 4 }), [deep]);
  });

  test('argument validation', () => {
    assert.throws(() => parseCleanupArgs(['--apply']), /--apply requires --discover/);
    assert.throws(() => parseCleanupArgs(['--root', '/tmp']), /--root requires --discover/);
    assert.throws(
      () => parseCleanupArgs(['--discover', '--target', '/tmp']),
      /--target cannot be used with --discover/
    );
    assert.throws(
      () => parseCleanupArgs(['--discover', '--force-dirty']),
      /--force-dirty cannot be used with --discover/
    );
    assert.throws(
      () => parseCleanupArgs(['--discover', '--watch']),
      /--watch cannot be used with --discover/
    );
    assert.throws(
      () => parseCleanupArgs(['--discover', '--apply', '--dry-run']),
      /cannot be used together/
    );
    assert.throws(
      () => parseCleanupArgs(['--discover', '--root', '--apply']),
      /--root requires a directory value/
    );
    assert.throws(
      () => parseCleanupArgs(['--discover', '--max-depth', 'x']),
      /--max-depth must be/
    );

    const defaults = parseCleanupArgs(['--discover']);
    assert.equal(defaults.idleMinutes, 60);
    assert.equal(defaults.apply, false);
    const custom = parseCleanupArgs([
      '--discover',
      '--root',
      '/a',
      '--root',
      '/b',
      '--idle-minutes',
      '0',
      '--max-depth',
      '2'
    ]);
    assert.deepEqual(custom.roots, ['/a', '/b']);
    assert.equal(custom.idleMinutes, 0);
    assert.equal(custom.maxDepth, 2);
  });

  test('dry run removes nothing; --apply prunes merged clean lanes and keeps dirty ones', () => {
    const root = realRoot();
    const repoDir = initRepo({ branch: 'main' });
    seedCommit(repoDir);
    const repo = path.join(root, 'repo');
    fs.renameSync(repoDir, repo);

    // Merged detached lane (HEAD already in main) → removable.
    const merged = path.join(root, 'merged-wt');
    git(['worktree', 'add', '-q', '--detach', merged, 'main'], repo);
    // Same, but with an uncommitted change → must stay.
    const dirty = path.join(root, 'dirty-wt');
    git(['worktree', 'add', '-q', '--detach', dirty, 'main'], repo);
    fs.writeFileSync(path.join(dirty, 'package.json'), '{"dirty":true}\n');

    const { fakeBin } = createFakeGhScript('exit 0\n');
    const env = { GUARDEX_GH_BIN: path.join(fakeBin, 'gh') };
    const base = [
      'cleanup',
      '--discover',
      '--root',
      root,
      '--idle-minutes',
      '0',
      '--no-include-pr-merged'
    ];

    const preview = runNodeWithEnv(base, root, env);
    assert.equal(preview.status, 0, preview.stderr || preview.stdout);
    assert.match(preview.stdout, /1 repo\(s\) with linked worktrees/);
    assert.match(preview.stdout, /Summary: repos=1, failed=0, dry run/);
    assert.match(preview.stdout, /cleanup --discover --apply/);
    assert.ok(fs.existsSync(merged), 'dry run must not remove anything');
    assert.ok(fs.existsSync(dirty));

    const applied = runNodeWithEnv([...base, '--apply'], root, env);
    assert.equal(applied.status, 0, applied.stderr || applied.stdout);
    assert.ok(!fs.existsSync(merged), `merged clean lane should be pruned:\n${applied.stdout}`);
    assert.ok(fs.existsSync(dirty), 'dirty lane must be kept');
    assert.doesNotMatch(applied.stdout, /remote merged-PR branch/);
  });

  test('--apply keeps a git-locked merged lane instead of failing the repo', () => {
    const root = realRoot();
    const repo = makeRepo(root, 'repo');
    const locked = path.join(root, 'locked-wt');
    git(['worktree', 'add', '-q', '--detach', locked, 'main'], repo);
    git(['worktree', 'lock', '--reason', 'claude agent x (pid 999999)', locked], repo);

    const { fakeBin } = createFakeGhScript('exit 0\n');
    const env = { GUARDEX_GH_BIN: path.join(fakeBin, 'gh') };
    const args = [
      'cleanup',
      '--discover',
      '--root',
      root,
      '--idle-minutes',
      '0',
      '--no-include-pr-merged',
      '--apply'
    ];
    const res = runNodeWithEnv(args, root, env);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /Skipping git-locked worktree/);
    assert.match(res.stdout, /Summary: repos=1, failed=0/);
    assert.ok(fs.existsSync(locked), 'a locked worktree must be kept');

    const managed = path.join(repo, '.omx', 'agent-worktrees');
    fs.mkdirSync(managed, { recursive: true });
    const probe = path.join(root, 'unreadable.cjs');
    fs.writeFileSync(probe, `const fs = require('node:fs');
      Date.now = () => ${Date.now()};
      fs.statfsSync = () => ({ bsize: 1e9, bavail: 50 });
      const read = fs.readdirSync;
      fs.readdirSync = (dir, ...args) => {
        if (dir === ${JSON.stringify(managed)} && process.env.UNREADABLE === '1') throw new Error('managed root unreadable');
        return read(dir, ...args);
      };`);
    const tick = (unreadable) => runNodeWithEnv(args, root, {
      ...env, NODE_OPTIONS: '--require=' + JSON.stringify(probe),
      UNREADABLE: unreadable ? '1' : '0',
      GUARDEX_CLEANUP_TIMER: '1', CACHE_DIRECTORY: root
    });
    const failed = tick(true);
    assert.equal(failed.status, 1, failed.stdout);
    assert.match(failed.stderr, /managed root unreadable/);
    assert.match(failed.stdout, /Skipping git-locked worktree/);
    assert.match(failed.stdout, /Summary: repos=1, failed=1/);
    assert.ok(fs.readdirSync(root).some((name) => name.startsWith('last-full-')));
    const retry = tick(true);
    assert.equal(retry.status, 1, retry.stdout);
    assert.match(retry.stderr, /managed root unreadable/);
    assert.doesNotMatch(retry.stdout, /Skipping git-locked worktree/);

    fs.mkdirSync(path.join(managed, 'leftover'));
    const recovered = tick(false);
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.match(recovered.stdout, /Possible orphan .*leftover/);
    assert.doesNotMatch(recovered.stdout, /Skipping git-locked worktree/);
    const extra = tick(false);
    assert.equal(extra.status, 0, extra.stderr);
    assert.doesNotMatch(extra.stdout, /Possible orphan .*leftover/);
  });

  test('a configured base without a local branch falls back to main, or skips the repo', () => {
    const root = realRoot();
    const { fakeBin } = createFakeGhScript('exit 0\n');
    const env = { GUARDEX_GH_BIN: path.join(fakeBin, 'gh') };
    const args = [
      'cleanup',
      '--discover',
      '--root',
      root,
      '--idle-minutes',
      '0',
      '--no-include-pr-merged',
      '--apply'
    ];

    // Base 'dev' is configured but only main exists locally: merged lanes are judged against main.
    const withMain = makeRepo(root, 'with-main');
    git(['config', 'multiagent.baseBranch', 'dev'], withMain);
    const merged = path.join(root, 'merged-wt');
    git(['worktree', 'add', '-q', '--detach', merged, 'main'], withMain);

    // No main/master either (only a feature branch is checked out): nothing to judge, skip.
    const noBase = makeRepo(root, 'no-base');
    git(['branch', '-m', 'main', 'feat/only'], noBase);
    git(['config', 'multiagent.baseBranch', 'dev'], noBase);
    git(['worktree', 'add', '-q', '-b', 'feat/other', path.join(root, 'no-base-wt')], noBase);

    const res = runNodeWithEnv(args, root, env);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stderr + res.stdout, /Base branch 'dev' has no local branch; using 'main'/);
    assert.match(res.stdout, /Skipping repo: base branch 'dev' has no local branch/);
    assert.match(res.stdout, /Summary: repos=2, failed=0/);
    assert.ok(!fs.existsSync(merged), `merged lane should be pruned against main:\n${res.stdout}`);
    assert.ok(fs.existsSync(path.join(root, 'no-base-wt')));
  });
});
