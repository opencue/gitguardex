const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const root = path.join(__dirname, '..');
const cli = path.join(root, 'package/gitguardex/bin/multiagent-safety.js');
const heavy = require('../package/gitguardex/src/heavy');

function run(args, env = process.env) {
  return spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', env, timeout: 10000 });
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
  write(codexMissing, { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'other-hook' }] }] });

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

test('mem-doctor --json includes heavyHookCoverage', () => {
  const result = run(['mem-doctor', '--json']);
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

  write(claudeFile, { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'python3 /hook/skill_guard.py --heavy-only --rewrite' }] }] } });
  write(codexFile, { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'other-hook' }] }] } });

  const result = run(['mem-doctor'], { ...process.env, HOME: home });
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
  write(claudeFile, { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: hookCmd }] }] } });

  // First install
  const first = run(['mem-doctor', '--install-hooks'], { ...process.env, HOME: home });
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

test('installMemoryGuard creates gx-heavy-hooks timer and service units', (t) => {
  const { installMemoryGuard } = heavy;
  const home = mkdtempSync(path.join(tmpdir(), 'gx-guard-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const calls = [];
  const systemctl = (...args) => {
    calls.push(args.join(' '));
    return { status: 0, stdout: '', stderr: '' };
  };

  const result = installMemoryGuard({ home, env: {}, systemctl });

  // Check that both timer/service pairs were created
  const unitDir = path.join(home, '.config/systemd/user');
  const guardService = path.join(unitDir, 'gx-build-memory-guard.service');
  const guardTimer = path.join(unitDir, 'gx-build-memory-guard.timer');
  const hooksService = path.join(unitDir, 'gx-heavy-hooks.service');
  const hooksTimer = path.join(unitDir, 'gx-heavy-hooks.timer');

  assert.ok(readFileSync(guardService, 'utf8').includes('ExecStart='));
  assert.ok(readFileSync(guardTimer, 'utf8').includes('OnUnitInactiveSec=5s'));
  assert.ok(readFileSync(hooksService, 'utf8').includes('ExecStart='));
  assert.ok(readFileSync(hooksTimer, 'utf8').includes('OnBootSec=2min'));
  assert.ok(readFileSync(hooksTimer, 'utf8').includes('OnUnitActiveSec=15min'));

  // Check that the hooks service runs the gx CLI with mem-doctor --install-hooks --quiet
  const hooksServiceContent = readFileSync(hooksService, 'utf8');
  assert.ok(hooksServiceContent.includes('mem-doctor --install-hooks --quiet'), hooksServiceContent);
  assert.ok(hooksServiceContent.includes('multiagent-safety.js') || hooksServiceContent.includes('gx'), hooksServiceContent);

  // Check systemctl calls include both timers
  assert.ok(calls.includes('daemon-reload'));
  assert.ok(calls.includes('enable --now gx-build-memory-guard.timer'));
  assert.ok(calls.includes('enable --now gx-heavy-hooks.timer'));

  // Check idempotence
  const second = installMemoryGuard({ home, env: {}, systemctl });
  assert.ok(second.results.every(({ status }) => status === 'unchanged'));
});

test('installMemoryGuard escapes % and $ in gx-heavy-hooks units like guardUnits does', (t) => {
  const { installMemoryGuard } = heavy;
  const odd = path.join(tmpdir(), 'gx-odd-%h-$X');
  rmSync(odd, { recursive: true, force: true });
  t.after(() => rmSync(odd, { recursive: true, force: true }));

  const calls = [];
  const systemctl = (...args) => {
    calls.push(args.join(' '));
    return { status: 0, stdout: '', stderr: '' };
  };

  installMemoryGuard({
    home: odd,
    env: { XDG_CONFIG_HOME: path.join(odd, 'cfg') },
    systemctl
  });

  const hooksService = readFileSync(path.join(odd, 'cfg/systemd/user/gx-heavy-hooks.service'), 'utf8');
  const hooksTimer = readFileSync(path.join(odd, 'cfg/systemd/user/gx-heavy-hooks.timer'), 'utf8');

  // Check that % and $ are escaped (%% and $$$$)
  assert.ok(hooksService.includes('%%h') && hooksService.includes('$$$$X'), hooksService);
  assert.ok(hooksTimer.includes('%%h') && hooksTimer.includes('$$$$X'), hooksTimer);
});

test('installMemoryGuard install message mentions the heavy-hooks timer', (t) => {
  const { installMemoryGuard } = heavy;
  const home = mkdtempSync(path.join(tmpdir(), 'gx-guard-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const logs = [];
  const systemctl = (...args) => {
    logs.push(args.join(' '));
    return { status: 0, stdout: '', stderr: '' };
  };

  // Capture console.log
  const originalLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    installMemoryGuard({ home, env: {}, systemctl });
  } finally {
    console.log = originalLog;
  }

  const output = logs.join('\n');
  assert.match(output, /gx-heavy-hooks/);
});
