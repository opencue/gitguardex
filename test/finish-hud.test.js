const { test, assert } = require('./helpers/install-test-helpers');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HUD = path.join(__dirname, '..', 'scripts', 'gx-finish-hud');
const PROGRESS = require.resolve('../package/gitguardex/src/finish/progress');
const TMUX = '/tmp/socket,with-comma,42,1';
const hasPython = spawnSync('python3', ['--version']).status === 0;

function repo(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gx-hud-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'init', '-q'], { cwd: root });
  return root;
}

// Starts a real finish run from the given pane, the way `gx finish` names and writes it.
function startRun(root, branch, env) {
  const script = `
    const { createFinishProgress } = require(process.argv[1]);
    const progress = createFinishProgress({ repoRoot: process.argv[2], branch: process.argv[3], quiet: true, write: () => {} });
    progress.start('review', 'AI review running');
  `;
  execFileSync(process.execPath, ['-e', script, PROGRESS, root, branch], {
    env: { ...process.env, TMUX: '', TMUX_PANE: '', ...env }
  });
}

function hud(root, env) {
  const out = execFileSync('python3', [HUD, root], {
    encoding: 'utf8',
    env: { ...process.env, TMUX: '', TMUX_PANE: '', ...env }
  });
  return out
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split('\n')
    .filter(Boolean);
}

test(
  'each tmux pane sees only the finish runs it started',
  { skip: !hasPython && 'python3 missing' },
  (t) => {
    const root = repo(t);
    startRun(root, 'feature-one', { TMUX, TMUX_PANE: '%6' });
    startRun(root, 'feature-two', { TMUX, TMUX_PANE: '%8' });

    const six = hud(root, { TMUX, TMUX_PANE: '%6' });
    const eight = hud(root, { TMUX, TMUX_PANE: '%8' });
    const other = hud(root, { TMUX, TMUX_PANE: '%1' });
    const outside = hud(root, {});

    const runIds = fs
      .readdirSync(path.join(root, '.omx', 'state', 'finish-runs'))
      .filter((f) => f.endsWith('.jsonl'));
    assert.equal(runIds.length, 2, 'both runs were written');
    assert.ok(
      runIds.every((f) => /-tmux-42-p[68]\.jsonl$/.test(f)),
      `pane-tagged run ids: ${runIds}`
    );

    assert.equal(six.length, 1);
    assert.match(six[0], /^GX \d\/8 .*feature-one$/);
    assert.equal(eight.length, 1);
    assert.match(eight[0], /feature-two$/);
    assert.deepEqual(other, [], 'a pane without its own run shows no GX row');
    assert.equal(outside.length, 2, 'outside tmux every recent run is listed');
  }
);

test(
  'a run started outside tmux is not shown in a tmux pane',
  { skip: !hasPython && 'python3 missing' },
  (t) => {
    const root = repo(t);
    startRun(root, 'no-tmux', {});
    assert.deepEqual(hud(root, { TMUX, TMUX_PANE: '%6' }), []);
    assert.equal(hud(root, {}).length, 1);
  }
);
