const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { closest } = require('../package/gitguardex/src/cli/dispatch');

const cliPath = path.resolve(__dirname, '../package/gitguardex/bin/multiagent-safety.js');

function tempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-did-you-mean-'));
  const repo = path.join(root, 'app');
  fs.mkdirSync(repo);
  cp.spawnSync('git', ['init', '-q', repo]);
  return { root, repo };
}

function gx(args, cwd) {
  return cp.spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: 'utf8' });
}

test('mistyped commands, subcommands and flags print the corrected call', () => {
  const { repo } = tempWorkspace();
  const cases = [
    [['pr-reviw'], 'Run: gx pr-review', 1],
    [['help', 'stauts'], 'Run: gx status --help', 1],
    [['cleanup', '--aply'], 'Run: gx cleanup --apply', 1],
    [['finish', '--al', '--brnch', 'a b'], "Run: gx finish --all --branch 'a b'", 1],
    [['branch', 'finnish'], 'Run: gx branch finish', 1],
    [['agents', 'statu'], 'Run: gx agents status', 1],
    [['report', 'scorcard'], 'Run: gx report scorecard', 1],
    [['claude', 'chek'], 'Run: gx claude check', 64],
    [['mcp', 'lits-agents'], 'Run: gx mcp list-agents', 1],
    [['locks', 'clam', '--branch', 'x', 'f'], 'Run: gx locks claim --branch x f', 2],
    [['worktree', 'prune', '--dryrun'], 'Run: gx worktree prune --dry-run', 1]
  ];
  for (const [args, expected, status] of cases) {
    const result = gx(args, repo);
    assert.equal(result.status, status, `${args.join(' ')}: ${result.stderr}`);
    assert.ok(result.stderr.includes(expected), `${args.join(' ')}: ${result.stderr}`);
    assert.ok(!result.stdout.includes('Run: gx'), args.join(' '));
  }
});

test('secrets are masked and nothing is suggested without a clear winner', () => {
  const { repo } = tempWorkspace();
  const secret = gx(['cleanup', '--token=hunter2', '--dry-rnu'], repo);
  assert.match(secret.stderr, /Run: gx cleanup '--token=\*\*\*' --dry-run/);
  assert.doesNotMatch(secret.stderr, /hunter2/);

  const spaced = gx(['cleanup', '--token=Bearer hunter2'], repo);
  assert.match(spaced.stderr, /Unknown option: --token=\*\*\*/);
  assert.doesNotMatch(spaced.stderr, /hunter2/);

  for (const arg of [
    '--auth=hunter2',
    '--cookie=hunter2',
    '--remote=https://me:hunter2@example.com'
  ]) {
    assert.doesNotMatch(gx(['cleanup', arg], repo).stderr, /hunter2/, arg);
  }

  for (const args of [['zzz'], ['cleanup', '--forse']]) {
    assert.doesNotMatch(gx(args, repo).stderr, /Run: gx/, args.join(' '));
  }
  assert.equal(closest('--forse', ['--force']), null);
  assert.equal(closest('--forc', ['--force']), '--force');
  assert.equal(closest('--nostage', ['--stage', '--no-stage']), '--no-stage');
  assert.equal(closest('--nostage', ['--stage']), null);
  assert.equal(closest('--n-stage', ['--stage', '--no-stage']), '--no-stage');
  // The nearest name decides, also when it is too risky to offer.
  assert.equal(closest('--delate', ['--delete', '--delay']), null);
  assert.equal(closest('--wait-for-merge', ['--no-wait-for-merge']), null);
});

test('only the value of a secret flag is masked', () => {
  const { redact } = require('../package/gitguardex/src/cli/suggest');
  assert.deepEqual(redact(['--token', 'hunter2', 'a.js']), ['--token', '***', 'a.js']);
  const ssh = ['--remote', 'ssh://git@github.com/org/repo'];
  assert.deepEqual(redact(ssh), ssh);
  assert.deepEqual(redact(['--branch=agent/token-fix', 'a.js']), [
    '--branch=agent/token-fix',
    'a.js'
  ]);
});

test('outside a repository the only nested one is named', () => {
  const { root } = tempWorkspace();
  const result = gx(['cleanup', '--dry-run'], root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Run: cd app && gx cleanup --dry-run/);
});

test('a repository hint rewrites --target and lists several repositories', () => {
  const { suggestFix } = require('../package/gitguardex/src/cli/suggest');
  const { root, repo } = tempWorkspace();
  const error = new Error('Target is not inside a git repository');
  const hint = (argv) => suggestFix({ argv, error, dispatcher: '', cwd: root });
  assert.match(
    hint(['cleanup', '--target', root]),
    new RegExp(`Run: gx cleanup --target ${repo}$`)
  );
  assert.match(
    hint(['cleanup', `--target=${root}`]),
    new RegExp(`Run: gx cleanup --target=${repo}$`)
  );
  fs.mkdirSync(path.join(root, 'other', '.git'), { recursive: true });
  assert.equal(hint(['cleanup']), 'Git repositories here: app, other. Run gx from inside one.');
});
