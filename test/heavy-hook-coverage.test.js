const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const root = path.join(__dirname, '..');
const cli = path.join(root, 'package/gitguardex/bin/multiagent-safety.js');
const heavy = require('../package/gitguardex/src/heavy');

function run(args, env = process.env) {
  // Never let a test reach the real agent configs through inherited config dirs.
  const { CLAUDE_CONFIG_DIR, CODEX_HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_STATE_HOME, ...safe } =
    env;
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: safe,
    timeout: 10000
  });
}

test('heavyHookCoverage counts covered and missing configs', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'gx-hook-cov-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const write = (file, value) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  };

  // 3 claude configs: 2 with hook, 1 without
  const claudeWithHook = path.join(home, '.claude/settings.json');
  const cueProfile = path.join(home, '.config/cue/runtime/profile1/claude/settings.json');
  const cueProfileMissing = path.join(home, '.config/cue/runtime/profile2/claude/settings.json');

  // 2 codex configs: 1 with hook, 1 without
  const codexWithHook = path.join(home, '.codex/hooks.json');
  const codexMissing = path.join(home, '.config/cue/runtime/profile1/codex/hooks.json');

  const hookCmd = '/usr/bin/python3 /some/path/skill_guard.py --heavy-only --rewrite';
  const hookCmdCodex = '/usr/bin/python3 /some/path/skill_guard.py --heavy-only --rewrite-codex';

  write(claudeWithHook, {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: hookCmd }] }]
    }
  });
  write(cueProfile, {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: hookCmd }] }]
    }
  });
  write(cueProfileMissing, { model: 'opus' }); // no hooks at all

  write(codexWithHook, {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: hookCmdCodex }] }]
    }
  });
  write(codexMissing, {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'other-hook' }] }]
    }
  });

  const coverage = heavy.heavyHookCoverage({ home, env: {} });

  // claude: 3 total, 2 covered, 1 missing
  assert.equal(coverage.claude.total, 3);
  assert.equal(coverage.claude.covered, 2);
  assert.deepEqual(coverage.claude.missing.sort(), [path.resolve(cueProfileMissing)].sort());

  // codex: 2 total, 1 covered, 1 missing
  assert.equal(coverage.codex.total, 2);
  assert.equal(coverage.codex.covered, 1);
  assert.deepEqual(coverage.codex.missing.sort(), [path.resolve(codexMissing)].sort());
});

test('heavyHookCoverage handles missing files gracefully', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'gx-hook-cov-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const coverage = heavy.heavyHookCoverage({ home, env: {} });

  assert.equal(coverage.claude.total, 0);
  assert.equal(coverage.claude.covered, 0);
  assert.deepEqual(coverage.claude.missing, []);
  assert.equal(coverage.codex.total, 0);
  assert.equal(coverage.codex.covered, 0);
  assert.deepEqual(coverage.codex.missing, []);
});

test('~/.claude-accounts/*/settings.json are covered and get the hook installed', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'gx-hook-cov-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const account = path.join(home, '.claude-accounts', 'a1', 'settings.json');
  mkdirSync(path.dirname(account), { recursive: true });
  writeFileSync(account, `${JSON.stringify({ model: 'opus' }, null, 2)}\n`);
  const source = path.join(home, 'skill_guard.py');
  writeFileSync(source, '# guard\n');

  const before = heavy.heavyHookCoverage({ home, env: {} });
  assert.equal(before.claude.total, 1);
  assert.deepEqual(before.claude.missing, [path.resolve(account)]);

  heavy.installHeavyHooks({ home, env: {}, source });

  const after = heavy.heavyHookCoverage({ home, env: {} });
  assert.equal(after.claude.covered, 1);
  assert.deepEqual(after.claude.missing, []);
  assert.match(readFileSync(account, 'utf8'), /skill_guard\.py\\"? --heavy-only --rewrite/);
});

test('mem-doctor --json includes heavyHookCoverage', (t) => {
  // Hermetic: a throwaway HOME, never the machine's real agent configs.
  const home = mkdtempSync(path.join(tmpdir(), 'gx-cov-json-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // Some python3 shims resolve through $HOME: put the real interpreter's directory first.
  const python = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], {
    encoding: 'utf8'
  }).stdout.trim();
  const PATH = python
    ? `${path.dirname(python)}${path.delimiter}${process.env.PATH}`
    : process.env.PATH;
  const result = run(['mem-doctor', '--json'], { ...process.env, HOME: home, PATH });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(report.heavyHookCoverage);
  assert.ok('claude' in report.heavyHookCoverage);
  assert.ok('codex' in report.heavyHookCoverage);
  for (const kind of ['claude', 'codex']) {
    assert.ok('covered' in report.heavyHookCoverage[kind]);
    assert.ok('total' in report.heavyHookCoverage[kind]);
    assert.ok('missing' in report.heavyHookCoverage[kind]);
    assert.ok(Array.isArray(report.heavyHookCoverage[kind].missing));
  }
});

test('mem-doctor text output includes heavy-job hook coverage', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'gx-hook-cov-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const write = (file, value) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  };

  const claudeFile = path.join(home, '.claude/settings.json');
  const codexFile = path.join(home, '.codex/hooks.json');

  write(claudeFile, {
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [
            { type: 'command', command: 'python3 /hook/skill_guard.py --heavy-only --rewrite' }
          ]
        }
      ]
    }
  });
  write(codexFile, {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'other-hook' }] }]
    }
  });

  // The python3 shim on this machine depends on the real HOME, so stub the diagnostics.
  const bin = path.join(home, 'stub-bin');
  mkdirSync(bin);
  const stub = path.join(bin, 'python3');
  writeFileSync(
    stub,
    `#!/bin/sh\necho '{"supported":false,"hostTotalBytes":1073741824,"availableBytes":1073741824,"reason":"stub"}'\n`
  );
  chmodSync(stub, 0o755);

  const result = run(['mem-doctor'], {
    ...process.env,
    HOME: home,
    PATH: `${bin}:${process.env.PATH}`
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Heavy-job hook: 1\/2 agent configs/);
  assert.match(result.stdout, /run gx mem-doctor --install-hooks/);
});

test('mem-doctor --install-hooks --quiet prints nothing when unchanged', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'gx-hook-cov-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const write = (file, value) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  };

  const source = path.join(home, 'skill_guard.py');
  writeFileSync(source, '# guard\n');

  const claudeFile = path.join(home, '.claude/settings.json');
  const hookCmd = 'python3 /hook/skill_guard.py --heavy-only --rewrite';
  write(claudeFile, {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: hookCmd }] }] }
  });

  // First install
  // --quiet: never reach the real user manager (the interactive form installs the hooks timer).
  const first = run(['mem-doctor', '--install-hooks', '--quiet'], { ...process.env, HOME: home });
  assert.equal(first.status, 0, first.stderr);

  // Second install with --quiet should print nothing (unchanged)
  const second = run(['mem-doctor', '--install-hooks', '--quiet'], { ...process.env, HOME: home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.trim(), '');
  assert.equal(second.stderr.trim(), '');
});

test('mem-doctor --install-hooks --quiet prints when something changes', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'gx-hook-cov-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const write = (file, value) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  };

  const source = path.join(home, 'skill_guard.py');
  writeFileSync(source, '# guard\n');

  const claudeFile = path.join(home, '.claude/settings.json');
  write(claudeFile, { model: 'opus' }); // no hook

  // First install with --quiet should print because it adds the hook
  const first = run(['mem-doctor', '--install-hooks', '--quiet'], { ...process.env, HOME: home });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /updated/);

  // Second install with --quiet should print nothing
  const second = run(['mem-doctor', '--install-hooks', '--quiet'], { ...process.env, HOME: home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.trim(), '');
});

function fakeSystemctl() {
  const calls = [];
  const systemctl = (...args) => {
    calls.push(args.join(' '));
    return { status: 0, stdout: '', stderr: '' };
  };
  return { calls, systemctl };
}

test('installMemoryGuard with hooksTimer writes and enables the gx-heavy-hooks units', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'gx-guard-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { calls, systemctl } = fakeSystemctl();

  const first = heavy.installMemoryGuard({ home, env: {}, systemctl, hooksTimer: true });
  const unitDir = path.join(home, '.config/systemd/user');
  const service = readFileSync(path.join(unitDir, 'gx-heavy-hooks.service'), 'utf8');
  const timer = readFileSync(path.join(unitDir, 'gx-heavy-hooks.timer'), 'utf8');

  assert.match(timer, /OnBootSec=2min/);
  assert.match(timer, /OnUnitActiveSec=15min/);
  assert.match(timer, /Unit=gx-heavy-hooks\.service/);
  assert.ok(service.includes(`ExecStart=${JSON.stringify(process.execPath)} "`), service);
  assert.match(service, /multiagent-safety\.js" mem-doctor --install-hooks --quiet\n/);
  assert.deepEqual(calls, [
    'daemon-reload',
    'enable --now gx-build-memory-guard.timer',
    'enable --now gx-heavy-hooks.timer'
  ]);
  assert.equal(first.results.filter(({ file }) => file.includes('gx-heavy-hooks')).length, 2);

  const second = heavy.installMemoryGuard({ home, env: {}, systemctl, hooksTimer: true });
  assert.ok(second.results.every(({ status }) => status === 'unchanged'));
});

test('gx-heavy-hooks service escapes % and $ in paths', () => {
  const { service } = heavy.hooksUnits('/opt/odd %h $X/bin/gx.js');
  assert.ok(service.includes('"/opt/odd %%h $$X/bin/gx.js" mem-doctor'), service);
});

test('installMemoryGuard leaves the heavy-hooks timer off unless asked', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'gx-guard-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { calls, systemctl } = fakeSystemctl();
  heavy.installMemoryGuard({ home, env: {}, systemctl });
  assert.deepEqual(calls, ['daemon-reload', 'enable --now gx-build-memory-guard.timer']);
});

test('gx-heavy-hooks service carries the shell config dirs into the user manager', () => {
  const { service } = heavy.hooksUnits('/opt/gx.js', {
    CLAUDE_CONFIG_DIR: '/cfg/claude',
    CODEX_HOME: '/cfg/codex',
    HOME: '/h'
  });
  assert.match(service, /^Environment="CLAUDE_CONFIG_DIR=\/cfg\/claude"$/m);
  assert.match(service, /^Environment="CODEX_HOME=\/cfg\/codex"$/m);
  assert.doesNotMatch(service, /XDG_CONFIG_HOME|HOME=\/h/);
  assert.doesNotMatch(heavy.hooksUnits('/opt/gx.js').service, /Environment=/);
});

test('installHooksTimer writes and enables the hooks units; --install-guard alone never does', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'gx-hooks-timer-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const systemctl = (...args) => {
    calls.push(args.join(' '));
    return { status: 0 };
  };
  const result = heavy.installHooksTimer({ home, env: {}, systemctl });
  assert.equal(result.error, undefined);
  assert.equal(result.results.length, 2);
  assert.deepEqual(calls, ['daemon-reload', 'enable --now gx-heavy-hooks.timer']);
  const failing = heavy.installHooksTimer({
    home,
    env: {},
    systemctl: () => ({ status: 1, stderr: 'no bus' })
  });
  assert.match(failing.error, /daemon-reload failed: no bus/);

  const guardHome = mkdtempSync(path.join(tmpdir(), 'gx-guard-only-'));
  t.after(() => rmSync(guardHome, { recursive: true, force: true }));
  const guardCalls = [];
  heavy.installMemoryGuard({
    home: guardHome,
    env: {},
    systemctl: (...args) => {
      guardCalls.push(args.join(' '));
      return { status: 0 };
    }
  });
  assert.ok(!guardCalls.some((c) => /gx-heavy-hooks/.test(c)), guardCalls.join('\n'));
});
