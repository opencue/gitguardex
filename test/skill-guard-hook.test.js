const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const hookPath = path.join(repoRoot, '.claude', 'hooks', 'skill_guard.py');

/**
 * Build an ephemeral git repo on a given branch so the hook's branch detection
 * resolves deterministically without depending on the harness checkout.
 */
function makeRepoOn(branchName) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-guard-'));
  // Test repositories must not inherit the operator's global GitGuardex hook.
  // Otherwise their protected-branch seed commit is blocked before the hook
  // under test even runs, making the suite host-configuration dependent.
  const run = (...args) => cp.spawnSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', ...args],
    { cwd: dir, encoding: 'utf8' },
  );
  assert.equal(run('init', '-q', '-b', branchName).status, 0);
  assert.equal(run('config', 'user.email', 'test@example.com').status, 0);
  assert.equal(run('config', 'user.name', 'Test').status, 0);
  // Disable signing locally: harness may set global commit.gpgsign=true
  // with a signing program that does not exist in the sandbox.
  assert.equal(run('config', 'commit.gpgsign', 'false').status, 0);
  assert.equal(run('config', 'tag.gpgsign', 'false').status, 0);
  fs.writeFileSync(path.join(dir, 'seed.txt'), 'seed\n');
  assert.equal(run('add', '.').status, 0);
  assert.equal(run('commit', '-q', '-m', 'seed').status, 0);
  // Make sure HEAD is on the requested branch (init -b sets the initial ref).
  return dir;
}

function invokeHook(cwd, payload, env = {}) {
  // Strip any guard override that the harness might have set so the hook
  // behaves deterministically. Tests opt back in by passing the var in env.
  const cleaned = { ...process.env };
  for (const key of [
    'ALLOW_BASH_ON_NON_AGENT_BRANCH',
    'ALLOW_CODE_EDIT_ON_PROTECTED_BRANCH',
    'ALLOW_CODE_EDIT_ON_PRIMARY_WORKTREE',
    'GUARDEX_AGENT_BRANCH_PREFIXES',
    'GUARDEX_PROTECTED_BRANCHES',
    'GUARDEX_WORKTREE_MODE',
    'GUARDEX_ADAPTIVE_SESSION_LEASE_SEC',
    'GUARDEX_HEAVY_REQUIRE_SCOPE',
    'GUARDEX_ON',
  ]) {
    delete cleaned[key];
  }
  return cp.spawnSync('python3', [hookPath], {
    cwd,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...cleaned, ...env },
  });
}

function invokeHookAsync(cwd, payload, env = {}) {
  const cleaned = { ...process.env };
  for (const key of [
    'ALLOW_BASH_ON_NON_AGENT_BRANCH',
    'ALLOW_CODE_EDIT_ON_PROTECTED_BRANCH',
    'ALLOW_CODE_EDIT_ON_PRIMARY_WORKTREE',
    'GUARDEX_AGENT_BRANCH_PREFIXES',
    'GUARDEX_PROTECTED_BRANCHES',
    'GUARDEX_WORKTREE_MODE',
    'GUARDEX_ADAPTIVE_SESSION_LEASE_SEC',
    'GUARDEX_HEAVY_REQUIRE_SCOPE',
    'GUARDEX_ON',
  ]) {
    delete cleaned[key];
  }
  return new Promise((resolve, reject) => {
    const child = cp.spawn('python3', [hookPath], {
      cwd,
      env: { ...cleaned, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

function bashPayload(cmd, cwd, sessionId = 'skill-guard-test') {
  return {
    session_id: sessionId,
    cwd,
    tool_name: 'Bash',
    tool_input: { command: cmd },
  };
}

test('heavy shell work must enter the queue when strict mode is configured', { skip: process.platform !== 'linux' }, (t) => {
  const cwd = makeRepoOn('agent/codex/heavy-guard');
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  const env = { GUARDEX_HEAVY_REQUIRE_SCOPE: '1' };
  for (const cmd of [
    'NODE_ENV=test npx jest', 'pnpm --filter api typecheck', 'npm run test:unit',
    'node --test', 'node scripts/build-site.mjs', 'pnpm exec next dev',
    'bash -lc "cd . && pnpm build"', 'true\npnpm build',
    'gx run-heavy -- pnpm test && pnpm build',
  ]) {
    const response = invokeHook(cwd, bashPayload(cmd, cwd), env);
    assert.equal(response.status, 2, cmd);
    assert.match(response.stderr, /gx run-heavy --/, cmd);
  }
  for (const cmd of [
    'gx run-heavy -- bash -c "pnpm test && pnpm build"',
    'rg "pnpm test" README.md', 'node --version',
  ]) {
    const response = invokeHook(cwd, bashPayload(cmd, cwd), env);
    assert.equal(response.status, 0, response.stderr);
  }
});

test('heavy shell guard respects command and argument boundaries', { skip: process.platform !== 'linux' }, () => {
  const cases = [
    ['true # comment\npnpm build', 2],
    ['true # pnpm build\ntrue', 0],
    ['printf "%s" ";" pnpm build', 0],
    ['printf "%s" \\; pnpm build', 0],
    ['printf "%s" ok; pnpm build', 2],
    ['bash script.sh -c "pnpm build"', 0],
    ['bash -c "true" -c "pnpm build"', 0],
    ['bash -- script.sh -c "pnpm build"', 0],
    ['bash -o errexit -lc "pnpm build"', 2],
    ['bash -c -e "pnpm build"', 2],
    ['bash -nc "pnpm build"', 0],
    ['bash -c -o noexec "pnpm build"', 0],
    ['bash -nc +n "pnpm build"', 2],
    ['bash -c -o errexit -- "pnpm test"', 2],
    ['bash -c -eo errexit "true" "pnpm build"', 0],
    ['bash -c -eo errexit "pnpm build"', 2],
    ['bash -coO errexit extglob "pnpm build"', 2],
    [String.raw`bash -c "echo \"\$(pnpm build)\""`, 2],
    ['bash -c "echo \\`pnpm build\\`"', 2],
    [String.raw`bash -c "echo \"\\\$(pnpm build)\""`, 0],
    ['npm run build -- --help', 2],
    ['npm run build --help', 0],
    ['npm t', 2],
    ['npm tst', 2],
    ['npm install-test', 2],
    ['npm it', 2],
    ['npm install-ci-test', 2],
    ['npm cit', 2],
    ['pnpm t', 2],
    ['pnpm tst', 2],
    ['pnpm run test --version', 2],
    ['pnpm run test -- --version', 2],
    ['npm --help run build', 0],
    ['node script.js --test scripts/build-site.mjs', 0],
    ['node --require scripts/build-site.mjs script.js', 0],
    ['node --require setup.js --test test.js', 2],
    ['node --inspect --inspect-port 9230 --test', 2],
    ['node --cpu-prof --cpu-prof-dir /tmp --test example.js', 2],
    ['node --cpu-prof --cpu-prof-name output.cpuprofile scripts/build-site.mjs', 2],
    ['node --cpu-prof-name scripts/build-site.mjs script.js', 0],
    ['node --heap-prof-dir /tmp --test example.js', 2],
    ['node -- scripts/build-site.mjs --help', 2],
    ['node --check scripts/build-site.mjs', 0],
    ['node -c scripts/build-site.mjs', 0],
    ['npm --cache /tmp/cache run build', 2],
    ['npm --cache /tmp/cache run lint', 0],
    ['npm exec --package vitest -- vitest', 2],
    ['npm exec --call "vitest run"', 2],
    ['npm exec --call="vite build"', 2],
    ['npm x --package vitest -c "vitest run"', 2],
    ['npm exec -c "echo build"', 0],
    ['npm exec -- echo -c "vitest run"', 0],
    ['npx -c "vitest run"', 2],
    ['npx --call="echo build"', 0],
    ['npm x --package vitest -- vitest', 2],
    ['npm x -- vitest --help', 0],
    ['pnpm recursive run build', 2],
    ['pnpm recursive --filter api run lint', 0],
    ['pnpm recursive --filter api run typecheck', 2],
    ['npx -p vitest vitest', 2],
    ['pnpm run --filter api build', 2],
    ['pnpm --filter-prod api build', 2],
    ['pnpm recursive --filter-prod api run typecheck', 2],
    ['pnpm --filter-prod build list', 0],
    ['pnpm -w build', 2],
    ['true # comment\npnpm -w build', 2],
    ['pnpm -w list', 0],
    ['npm -w shop run build', 2],
    ['env -u NODE_OPTIONS pnpm build', 2],
    ['env -iu NODE_OPTIONS pnpm build', 2],
    ['env --unset=NODE_OPTIONS -- pnpm list', 0],
    ['/usr/bin/time -o /tmp/time.log pnpm build', 2],
    ['/usr/bin/time -o /tmp/time.log pnpm list', 0],
    ['command -pv tsc', 0],
    ['command -pV tsc', 0],
    ['command -p tsc', 2],
    ["cat <<'EOF'\npnpm build\nEOF", 0],
    ["cat <<'EOF'\n'\nEOF\npnpm build", 2],
    ['cat <<"end\\$"\npnpm test\nend$\npnpm build', 2],
    ['cat <<"end\\$"\npnpm test\nend$\ntrue', 0],
    ['cat <<"end\\q"\npnpm test\nend\\q\npnpm build', 2],
    ["cat <<A <<-'B'\npnpm build\nA\n\tpnpm test\n\tB\ntrue", 0],
    ['args=(pnpm build)', 0],
    ['declare -a args+=(\npnpm build\n); pnpm test', 2],
    ['declare -a args+=(\npnpm build\n); true', 0],
    ['args=(\npnpm build\n); true', 0],
    ['args=($(pnpm build))', 2],
    ['printf "%s" $(( tsc ))', 0],
    ['(( tsc ))', 0],
    ['(( tsc )); pnpm build', 2],
    ['printf "%s" "$(( $(pnpm build) + 1 ))"', 2],
    ['case x in (tsc|vitest) true ;; esac', 0],
    ['case x in tsc) pnpm build ;; *) true ;; esac', 2],
    ['case x in tsc) true ;; vitest) true ;; esac; pnpm build', 2],
    ['printf "%s" $(true) tsc', 0],
    ['printf "%s" $(pnpm build) tsc', 2],
    ['printf "%s" "$(case x in x) true ;; esac)" tsc', 0],
    ['printf "%s" "before $(pnpm test) after"', 2],
    ['task() { pnpm build; }; printf "%s" "$(task)"', 2],
    ['task() { pnpm build; }; printf "%s" "`task`"', 2],
    ['task() { pnpm build; }; cat <<EOF\n$(task)\nEOF', 2],
    ['printf "%s" "$(task)"; task() { pnpm build; }', 0],
    ['pnpm build & wait', 0],
    ['(pnpm build) & wait', 0],
    ['{ pnpm build; } & wait', 0],
    ['pnpm build | cat & wait', 0],
    ['true && pnpm build & wait', 0],
    ['pnpm build |\ncat & wait', 0],
    ['pnpm build && [[ x == x ]]\necho ok & wait', 2],
    ['cat <<EOF |\n$(pnpm build)\nEOF\ncat', 2],
    ['cat <<EOF &\n$(pnpm build)\nEOF\nwait', 0],
    ['cat <<EOF; true &\n$(pnpm build)\nEOF\nwait', 2],
    ['{ cat <<EOF; } &\n$(pnpm build)\nEOF\nwait', 0],
    ['if pnpm build; then true; fi & wait', 0],
    ['pnpm test; { pnpm build; } & wait', 2],
    ['(pnpm build & wait)', 0],
    ['{ (pnpm build) & wait; pnpm test; }', 2],
    ['pnpm build & pnpm test', 2],
    ['printf "%s" "before $(printf "%s" "$(pnpm test)") after"', 2],
    ['printf "%s" "before \\$(pnpm test) after"', 0],
    ["printf '%s' '$(pnpm test)'", 0],
    ['printf "%s" `pnpm test`', 2],
    ['printf "%s" "`pnpm test`"', 2],
    ['cat <<EOF\n"$(pnpm test)"\nEOF', 2],
    ['cat <<EOF\n`pnpm test`\nEOF', 2],
    ['cat <<EOF\n\\$(pnpm test)\nEOF', 0],
    ["cat <<'EOF'\n$(pnpm test)\nEOF", 0],
    ['cat <<$(echo x)\n$(pnpm test)\n$(echo x)', 2],
    ['(pnpm build)', 2],
    ['(tsc() { true; }; tsc); tsc', 2],
    ['tsc() { true; }; (tsc)', 0],
    ['tsc() { true; }; (tsc() { pnpm build; }); tsc', 0],
    ['tsc() (true)', 0],
    ['vitest ( ) { true; }', 0],
    ['tsc() (pnpm build)', 0],
    ['tsc() (pnpm build); tsc', 2],
    ['tsc() (true); tsc', 0],
    ['if false; then tsc() { true; }; fi; tsc', 2],
    ['false && tsc() { true; }; tsc', 2],
    ['tsc() { true; }; unset -f tsc; tsc', 2],
    ['tsc() { pnpm build; }; if false; then unset -f tsc; fi; tsc', 2],
    ['{ tsc() { true; }; }; tsc', 0],
    ['{ tsc() { true; }; } & tsc', 2],
    ['tsc() { true; } | cat; tsc', 2],
    ['tsc() (true); command tsc', 2],
    ['tsc() (true); time -p tsc', 0],
    ['tsc() (true); "time" -p tsc', 2],
    ['task() { pnpm build; }; time -- task', 2],
    ['vue-tsc() { pnpm build; }; true', 0],
    ['task() { echo "$(pnpm build)"; }; true', 0],
    ['task() { echo "$(pnpm build)"; }; task', 2],
    ['function task { pnpm build; }; true', 0],
    ['function task { pnpm build; }; task', 2],
    ['function task() { { pnpm build; }; }; task', 2],
    ['task() { true; } >"$(pnpm build)"', 0],
    ['task() { true; } >"$(pnpm build)"; task', 2],
    ['task() { true; } >"$(output)"; output() { pnpm build; }; task', 2],
    ['task() { cat; } <<EOF\n$(pnpm build)\nEOF\ntrue', 0],
    ['task() { cat; } <<EOF\n$(output)\nEOF\noutput() { pnpm build; }; task', 2],
    ["task() { cat; } <<'EOF'\n$(pnpm build)\nEOF\ntask", 0],
    ['printf "%s" ${val:-x;pnpm build;}', 0],
    ['printf "%s" pre${val:-${other:-x;pnpm build;}}post', 0],
    ['printf "%s" ${val:-x;$(pnpm build);}', 2],
    ['printf "%s" ${val:-x;pnpm build;}; pnpm test', 2],
    ['[[ x == y || tsc == tsc ]]', 0],
    ['[[ ( x < y ) && vitest == vitest ]]', 0],
    ['if [[ ( x < y ) && vitest == vitest ]]; then pnpm build; fi', 2],
    ['[[ x == y || $(pnpm test) == tsc ]]', 2],
    ["$'tsc'", 2],
    ["$'t\\x73'c", 2],
    ["pnpm $'bui\\154d'", 2],
    ["pnpm $'build\\'notes'", 0],
    ["pnpm '$build'", 0],
    ["cat <<$'END\\x21'\n$(pnpm test)\nEND!\ntrue", 0],
    ["cat <<$'END\\x21'\npnpm test\nEND!\npnpm build", 2],
    ['tsc -h', 0],
    ['tsc -v', 0],
    ['tsc -b -v', 2],
    ['tsc -B -v', 2],
    ['node node_modules/typescript/bin/tsc --version', 0],
    ['node node_modules/typescript/bin/tsc -b -v', 2],
    ['node node_modules/typescript/lib/tsc.js --version', 0],
    ['node node_modules/vitest/vitest.mjs run --help', 0],
    ['node node_modules/vitest/vitest.mjs run -- --help', 2],
    ['vite build -h', 0],
    ['vite -v', 0],
    ['vite build -- -h', 2],
    ['vitest run -h', 0],
    ['vitest -v', 0],
    ['node --test -v', 0],
    ['node --title -h --test', 2],
    ['bun test --help', 0],
    ['bun test example --help', 0],
    ['bun test --bail --help', 0],
    ['bun test --test-name-pattern --help', 2],
    ['bun test -ut --help', 2],
    ['bun test -- --help', 2],
    ['bun build --help', 0],
    ['next -h', 0],
    ['next build -h', 0],
    ['nx reset', 0],
    ['nx show projects', 0],
    ['nx report', 0],
    ['turbo bin', 0],
    ['turbo ls', 0],
    ['nx run api:build', 2],
    ['turbo run build', 2],
    ['bun run test --help', 2],
    ['pnpm \\\nbuild', 2],
    ["printf '%s' 'literal\\\npnpm build'", 0],
    ['! pnpm test', 2],
    ['if pnpm test; then true; fi', 2],
    ['if true; then pnpm build; fi', 2],
    ['for item in x; do pnpm typecheck; done', 2],
    ["'if' pnpm build", 0],
    ['>/tmp/log pnpm build', 2],
    ['pnpm 2>&1 test', 2],
    ['pnpm build 2>/dev/null', 2],
    ['pnpm list >/tmp/build', 0],
    ['printf "%s" ">" pnpm build', 0],
    ['node --run build', 2],
    ['node --env-file=.env --run=test:unit --help', 2],
    ['node --run typecheck', 2],
    ['node --run dev', 2],
    ['node --run lint', 0],
    ['node script.js --run build', 0],
    ['yarn workspace api build', 2],
    ['yarn workspace api run test:unit', 2],
    ['yarn workspace api exec tsc', 2],
    ['yarn workspace build lint', 0],
    ['yarn workspaces run test --ci', 2],
    ['yarn workspaces foreach -A -p run build', 2],
    ['yarn workspaces foreach -R --from api -j 2 run test:unit', 2],
    ['yarn workspaces foreach -A -n run build', 0],
    ['yarn workspaces foreach -A --dry-run run build', 0],
    ['yarn workspaces foreach -A run lint', 0],
    ['yarn workspaces info --json', 0],
    ['gx run-heavy -- yarn workspaces foreach -A -p run build', 0],
  ];
  const failures = [];
  for (const [command, expected] of cases) {
    const response = cp.spawnSync('python3', [hookPath, '--heavy-only'], {
      input: JSON.stringify(bashPayload(command, repoRoot)),
      encoding: 'utf8',
    });
    if (response.status !== expected) {
      failures.push({ command, expected, actual: response.status, error: response.stderr });
    }
  }
  assert.deepEqual(failures, []);
});

test('heavy-only --rewrite queues Claude Bash work instead of rejecting it', { skip: process.platform !== 'linux' }, (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-guard-gx-'));
  t.after(() => fs.rmSync(bin, { force: true, recursive: true }));
  fs.writeFileSync(path.join(bin, 'gx'), '#!/bin/sh\n', { mode: 0o700 });
  const python = cp.execFileSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).trim();
  const hook = (payload, env = {}) => cp.spawnSync(python, [hookPath, '--heavy-only', '--rewrite'], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env },
  });

  const command = "cd app && node --test 'a b.test.mjs' | tail -5";
  const queued = hook({ ...bashPayload(command, repoRoot), tool_input: { command, timeout: 600000 } });
  assert.equal(queued.status, 0, queued.stderr);
  const { updatedInput } = JSON.parse(queued.stdout).hookSpecificOutput;
  assert.equal(updatedInput.timeout, 600000);
  assert.equal(
    updatedInput.command,
    `${path.join(bin, 'gx')} run-heavy -- bash -c 'cd app && node --test '"'"'a b.test.mjs'"'"' | tail -5'`,
  );
  // The rewritten command is already queued, so the hook leaves it alone.
  const again = hook(bashPayload(updatedInput.command, repoRoot));
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, '');

  assert.equal(hook(bashPayload('git status', repoRoot)).stdout, '');
  const background = hook({ ...bashPayload('pnpm test', repoRoot), tool_input: { command: 'pnpm test', run_in_background: true } });
  assert.equal(background.status, 2);
  const codex = hook({ ...bashPayload('pnpm test', repoRoot), tool_name: 'exec_command', tool_input: { cmd: 'pnpm test' } });
  assert.equal(codex.status, 2);
  const noGx = hook(bashPayload('pnpm test', repoRoot), { PATH: '/nonexistent' });
  assert.equal(noGx.status, 2);
});

function writePayload(filePath, cwd, sessionId = 'skill-guard-test') {
  return {
    session_id: sessionId,
    cwd,
    tool_name: 'Write',
    tool_input: { file_path: filePath, content: 'x\n' },
  };
}

test('Codex heavy hook rejects lookalike ancestors and limits project rules to the repo', { skip: process.platform !== 'linux' }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-policy-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const result = cp.spawnSync('python3', ['-c', `
import os, pwd, runpy, sys, types
from pathlib import Path
from unittest.mock import patch
guard = runpy.run_path(sys.argv[1])
session = guard["codex_parent_session"]
home = Path.cwd() / "home"
native = home / ".local/bin/codex"
with patch.object(pwd, "getpwuid", return_value=types.SimpleNamespace(pw_dir=str(home))), \\
     patch.object(Path, "read_bytes", return_value=b"HOME=/session"), \\
     patch.object(Path, "read_text", return_value="PPid: 42"):
    for name in ("codex", "codex-x86_64-fake", "codex-aarch64-fake"):
        with patch.object(Path, "resolve", side_effect=[Path.cwd() / name, native]):
            assert session() is None, name
    with patch.object(Path, "resolve", side_effect=[Path("/usr/bin/bash"), native]):
        assert session() == (native, {b"HOME": b"/session"})
    npm = home / ".nvm/versions/node/v22.22.0/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex"
    with patch.object(Path, "resolve", return_value=npm):
        assert session()[0] == npm

repo = Path.cwd() / "repo"
(repo / ".git").mkdir(parents=True)
app = repo / "app"
app.mkdir()
allow = guard["codex_rules_allow_heavy_rewrite"]
allow.__globals__["CODEX_SYSTEM_CONFIG"] = home / "system"
allow.__globals__["codex_parent_session"] = lambda: (native, {})
with patch.object(pwd, "getpwuid", return_value=types.SimpleNamespace(pw_dir=str(home))), \\
     patch("subprocess.run", return_value=types.SimpleNamespace(stdout='{"matchedRules":[]}')) as check:
    for directory in (Path.cwd(), repo):
        rule = directory / ".codex/rules/default.rules"
        rule.parent.mkdir(parents=True)
        rule.touch()
    assert allow("pnpm test", str(app))
    assert check.call_args.args[0] == [native, "execpolicy", "check", "--rules", str(rule), "--", "pnpm", "test"]
    rule.unlink()
    assert not allow("pnpm test", str(app))
    check.assert_called_once()
`, hookPath], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('Codex heavy hook rewrites direct foreground calls only', { skip: process.platform !== 'linux' }, (t) => {
  const bin = makeRepoOn('agent/codex/heavy-queue-fixture');
  t.after(() => fs.rmSync(bin, { force: true, recursive: true }));
  const trusted = fs.mkdtempSync(path.join(os.tmpdir(), 'trusted-gx-'));
  t.after(() => fs.rmSync(trusted, { force: true, recursive: true }));
  const gx = path.join(trusted, '.local', 'bin', 'gx');
  fs.writeFileSync(path.join(bin, 'gx'), '#!/bin/sh\n', { mode: 0o700 });
  fs.mkdirSync(path.dirname(gx), { recursive: true });
  fs.writeFileSync(gx, '#!/bin/sh\n', { mode: 0o700 });
  const codexHome = path.join(trusted, 'cue-profile', 'codex');
  fs.mkdirSync(path.dirname(codexHome), { recursive: true });
  const systemHome = path.join(bin, 'codex-system');
  const policyLog = path.join(bin, 'policy-argv');
  const protectedRepo = makeRepoOn('main');
  t.after(() => fs.rmSync(protectedRepo, { force: true, recursive: true }));
  const policyStub = path.join(bin, 'codex');
  fs.writeFileSync(policyStub, [
    '#!/bin/sh',
    'printf "%s\\n" "$@" > "$TEST_POLICY_LOG"',
    'printf "%s\\n" "$TEST_POLICY_REPORT"',
    '',
  ].join('\n'), { mode: 0o700 });
  // Isolate both the machine-level policy and the ancestor executable lookup.
  const driver = [
    'import os, pathlib, pwd, runpy, sys, types',
    'pwd.getpwuid = lambda uid: types.SimpleNamespace(pw_dir=os.environ["TEST_USER_HOME"])',
    'os.environ["HOME"] = os.getcwd()',
    'sys.argv.pop(0)',
    'main = runpy.run_path(sys.argv[0])["main"]',
    'main.__globals__["CODEX_SYSTEM_CONFIG"] = pathlib.Path(os.environ["TEST_SYSTEM_HOME"])',
    'main.__globals__["codex_parent_session"] = lambda: (pathlib.Path(os.environ["TEST_CODEX"]), {b"CODEX_HOME": os.fsencode(os.environ["TEST_PARENT_CODEX_HOME"])}) if os.environ["TEST_CODEX"] else None',
    'main()',
  ].join('; ');
  const run = (command, extra = {}, report = '{"matchedRules":[],"decision":"allow"}', env = {}) => cp.spawnSync('python3', [
    '-c', driver, hookPath, '--heavy-only', '--rewrite-codex',
  ], {
    cwd: bin,
    input: JSON.stringify({
      ...bashPayload(command, bin),
      hook_event_name: 'PreToolUse',
      tool_input: { command, workdir: bin, ...extra },
    }),
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `./:${process.env.PATH}`,
      TEST_CODEX: policyStub,
      TEST_USER_HOME: trusted,
      TEST_PARENT_CODEX_HOME: codexHome,
      CODEX_HOME: codexHome,
      ...env,
      TEST_SYSTEM_HOME: systemHome,
      TEST_POLICY_LOG: policyLog,
      TEST_POLICY_REPORT: report,
      ALLOW_BASH_ON_NON_AGENT_BRANCH: '0',
      ALLOW_CODE_EDIT_ON_PROTECTED_BRANCH: '0',
      GUARDEX_AGENT_BRANCH_PREFIXES: 'agent/',
      GUARDEX_PROTECTED_BRANCHES: 'main',
      GUARDEX_ON: '1',
      GUARDEX_WORKTREE_MODE: 'strict',
    },
  });

  const command = 'pnpm --filter web test src/nav.test.ts';
  const userRules = path.join(trusted, '.codex', 'rules', 'default.rules');
  fs.mkdirSync(path.dirname(userRules), { recursive: true });
  fs.writeFileSync(userRules, '# User rule fixture\n');
  const result = run(command);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).hookSpecificOutput, {
    hookEventName: 'PreToolUse',
    permissionDecision: 'allow',
    updatedInput: { command: `${gx} run-heavy -- ${command}`, workdir: bin },
  });
  assert.equal(run(`${gx} run-heavy -- ${command}`).stdout, '');
  fs.mkdirSync(path.join(trusted, 'child'));
  fs.symlinkSync(path.join(trusted, 'child'), path.join(bin, 'link'));
  const linked = run(command, {}, undefined, { PATH: `${bin}/link/..:${process.env.PATH}` });
  assert.equal(linked.stdout, result.stdout);
  fs.symlinkSync('loop', path.join(bin, 'loop'));
  assert.match(run(command, { workdir: 'loop' }).stderr, /Codex execution policy/);
  for (const root of [systemHome, codexHome, path.join(bin, '.codex')]) {
    fs.symlinkSync('missing', root);
    const denied = run(command);
    assert.equal(denied.status, 2, root);
    assert.match(denied.stderr, /Codex execution policy/);
    fs.unlinkSync(root);
  }
  assert.equal(run('git status').stdout, '');
  const background = run('pnpm dev &');
  assert.equal(background.status, 0);
  assert.equal(background.stdout, '');
  for (const [shell, extra] of [
    ['pnpm dev', { run_in_background: true }],
    ['pnpm test', { sandbox_permissions: 'require_escalated' }],
    ['pnpm test; echo done'],
    ['bash -c "pnpm test"'],
  ]) {
    const denied = run(shell, extra);
    assert.equal(denied.status, 2, shell);
    assert.equal(denied.stdout, '');
  }
  fs.rmSync(userRules);
  fs.rmSync(policyLog);
  assert.equal(run(command).status, 2);
  const rules = path.join(codexHome, 'rules', 'default.rules');
  fs.mkdirSync(path.dirname(rules), { recursive: true });
  fs.writeFileSync(rules, '# Native rule fixture\n');
  const unknown = run(command, {}, undefined, { TEST_CODEX: '' });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Codex execution policy/);
  assert.equal(fs.existsSync(policyLog), false);
  for (const CODEX_HOME of [undefined, path.join(bin, 'empty'), 'relative']) {
    const denied = run(command, {}, '{"matchedRules":[],"decision":"prompt"}', { CODEX_HOME });
    assert.equal(denied.status, 2, CODEX_HOME);
    assert.equal(denied.stdout, '');
    assert.match(denied.stderr, /Codex execution policy/);
  }
  assert.ok(fs.readFileSync(policyLog, 'utf8').split('\n').includes(rules));
  const subdir = path.join(bin, 'app');
  const projectRules = path.join(subdir, '.codex', 'rules', 'project.rules');
  fs.mkdirSync(path.dirname(projectRules), { recursive: true });
  fs.writeFileSync(projectRules, '# Project fixture\n');
  for (const report of [
    '{"matchedRules":[],"decision":"forbidden"}',
    '{"matchedRules":[],"decision":"prompt"}',
    '{"matchedRules":[{}]}',
    'invalid JSON',
  ]) {
    const denied = run(command, { workdir: 'app' }, report);
    assert.equal(denied.status, 2, report);
    assert.equal(denied.stdout, '');
    assert.match(denied.stderr, /Codex execution policy/);
    assert.deepEqual(fs.readFileSync(policyLog, 'utf8').trim().split('\n'), [
      'execpolicy', 'check', '--rules', rules, '--rules', projectRules, '--', ...command.split(' '),
    ]);
  }
  const nested = run(command, { workdir: 'app' }, '{"matchedRules":[]}');
  assert.equal(nested.status, 0, nested.stderr);
  assert.deepEqual(JSON.parse(nested.stdout).hookSpecificOutput.updatedInput, {
    command: `${gx} run-heavy -- ${command}`, workdir: 'app',
  });
  const protectedCommand = run(command, { workdir: protectedRepo });
  assert.equal(protectedCommand.status, 2, protectedCommand.stderr);
  assert.match(protectedCommand.stderr, /protected branch/);
  fs.mkdirSync(systemHome);
  const missing = path.join(systemHome, 'missing');
  for (const name of ['requirements.toml', 'rules']) {
    const dangling = path.join(systemHome, name);
    fs.symlinkSync(missing, dangling);
    const denied = run(command);
    assert.equal(denied.status, 2, name);
    assert.equal(denied.stdout, '');
    assert.match(denied.stderr, /Codex execution policy/);
    fs.unlinkSync(dangling);
  }
  fs.writeFileSync(policyStub, '#!/bin/sh\nexit 1\n');
  assert.match(run(command).stderr, /Codex execution policy/);
});

test('skill_guard ALLOWS writing a file OUTSIDE the repo on a protected branch (memory writes)', () => {
  const dir = makeRepoOn('main');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-guard-outside-'));
  try {
    // cwd is the repo (on main), but the target lives outside the repo working
    // tree — it can never touch the protected checkout, so it must be allowed.
    const result = invokeHook(dir, writePayload(path.join(outside, 'memory.md'), dir));
    assert.equal(result.status, 0, `out-of-repo write must be allowed: ${result.stderr || result.stdout}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('skill_guard ALLOWS writing into a DIFFERENT repo (also on main) than the cwd repo', () => {
  // The guard protects the repo you are working IN (cwd), not whichever repo the
  // target file happens to live in. A version-controlled ~/.claude memory dir is
  // its own git repo on its own `main` branch; editing it from the gitguardex
  // repo must not trip gitguardex's branch protection.
  const cwdRepo = makeRepoOn('main');       // the repo the session works in
  const otherRepo = makeRepoOn('main');     // a separate repo (e.g. the memory dir)
  try {
    const target = path.join(otherRepo, 'memory.md');
    const result = invokeHook(cwdRepo, writePayload(target, cwdRepo));
    assert.equal(result.status, 0, `cross-repo write must be allowed: ${result.stderr || result.stdout}`);
  } finally {
    fs.rmSync(cwdRepo, { recursive: true, force: true });
    fs.rmSync(otherRepo, { recursive: true, force: true });
  }
});

test('skill_guard BLOCKS a mixed patch (in-repo + out-of-repo targets) on main due to the in-repo edit', () => {
  // A cross-repo target in the same payload must not "launder" an in-repo edit:
  // containment filtering keeps the in-repo target, so the guard still fires.
  const dir = makeRepoOn('main');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-guard-mix-'));
  try {
    const patch = [
      '*** Begin Patch',
      `*** Update File: ${path.join(dir, 'src', 'foo.js')}`,
      '@@',
      '+x',
      `*** Add File: ${path.join(outside, 'memory.md')}`,
      '+y',
      '*** End Patch',
    ].join('\n');
    const result = invokeHook(dir, {
      session_id: 'skill-guard-test',
      cwd: dir,
      tool_name: 'ApplyPatch',
      tool_input: { content: patch },
    });
    assert.equal(result.status, 2, `in-repo edit in a mixed patch must still block: ${result.stderr}`);
    assert.match(result.stderr, /BLOCKED/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('skill_guard still BLOCKS writing a file INSIDE the repo on a protected branch', () => {
  const dir = makeRepoOn('main');
  try {
    const result = invokeHook(dir, writePayload(path.join(dir, 'src', 'foo.js'), dir));
    assert.equal(result.status, 2, `in-repo write on main must still be blocked: ${result.stderr}`);
    assert.match(result.stderr, /BLOCKED/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard adaptive mode allows bounded edits and allowlisted shell commands on protected main', () => {
  const dir = makeRepoOn('main');
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');
    let result = invokeHook(dir, writePayload(path.join(dir, 'src', 'foo.js'), dir));
    assert.equal(result.status, 0, result.stderr || result.stdout);

    for (const command of [
      'git add seed.txt',
      'git commit -m safe',
      "git commit -m 'fix $PATH handling'",
      'git commit -m fix\\$PATH',
      'git push origin main',
      'git status',
      'pytest -q',
    ]) {
      result = invokeHook(dir, bashPayload(command, dir));
      assert.equal(result.status, 0, `${command}: ${result.stderr || result.stdout}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard adaptive mode atomically gives one session exclusive direct-main ownership', async () => {
  const dir = makeRepoOn('main');
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');

    const attempts = await Promise.all([
      invokeHookAsync(
        dir,
        writePayload(path.join(dir, 'src', 'first.js'), dir, 'adaptive-owner-a'),
      ),
      invokeHookAsync(
        dir,
        writePayload(path.join(dir, 'src', 'second.js'), dir, 'adaptive-owner-b'),
      ),
    ]);
    assert.deepEqual(
      attempts.map((attempt) => attempt.status).sort(),
      [0, 2],
      attempts.map((attempt) => attempt.stderr || attempt.stdout).join('\n'),
    );
    const ownerSid = attempts[0].status === 0 ? 'adaptive-owner-a' : 'adaptive-owner-b';
    const competingSid = ownerSid === 'adaptive-owner-a' ? 'adaptive-owner-b' : 'adaptive-owner-a';
    const blockedAttempt = attempts.find((attempt) => attempt.status === 2);
    assert.match(blockedAttempt.stderr, /owned by another active agent session/);

    const competingCommit = invokeHook(
      dir,
      bashPayload('git commit -m blocked', dir, competingSid),
    );
    assert.equal(competingCommit.status, 2, competingCommit.stderr || competingCommit.stdout);
    assert.match(competingCommit.stderr, /owned by another active agent session/);

    const ownerContinues = invokeHook(
      dir,
      bashPayload('git add seed.txt', dir, ownerSid),
    );
    assert.equal(ownerContinues.status, 0, ownerContinues.stderr || ownerContinues.stdout);

    const competingLegacyCommand = invokeHook(
      dir,
      bashPayload('git pull --ff-only', dir, competingSid),
    );
    assert.equal(
      competingLegacyCommand.status,
      2,
      competingLegacyCommand.stderr || competingLegacyCommand.stdout,
    );
    assert.match(competingLegacyCommand.stderr, /Branch\/worktree mutation is unsafe/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard adaptive mode blocks a target claimed in the primary checkout registry', () => {
  const dir = makeRepoOn('main');
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');
    const stateDir = path.join(dir, '.omx', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'agent-file-locks.json'),
      `${JSON.stringify({ locks: { 'src/foo.js': { branch: 'agent/other/lane' } } })}\n`,
    );

    const result = invokeHook(
      dir,
      writePayload(path.join(dir, 'src', 'foo.js'), dir, 'adaptive-lock-contender'),
    );
    assert.equal(result.status, 2, result.stderr || result.stdout);
    assert.match(result.stderr, /target is claimed by another agent lane/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard adaptive mode preserves the final symlink name for lock checks', () => {
  const dir = makeRepoOn('main');
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');
    const stateDir = path.join(dir, '.omx', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'agent-file-locks.json'),
      `${JSON.stringify({ locks: { 'src/locked-link.js': { branch: 'agent/other/lane' } } })}\n`,
    );
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'target.js'), 'target\n');
    fs.symlinkSync('../target.js', path.join(dir, 'src', 'locked-link.js'));

    const result = invokeHook(
      dir,
      writePayload(path.join(dir, 'src', 'locked-link.js'), dir, 'adaptive-link-contender'),
    );
    assert.equal(result.status, 2, result.stderr || result.stdout);
    assert.match(result.stderr, /target is claimed by another agent lane/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard adaptive mode treats same-branch anonymous claims as foreign', () => {
  const dir = makeRepoOn('main');
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');
    const stateDir = path.join(dir, '.omx', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'agent-file-locks.json'),
      `${JSON.stringify({ locks: { 'src/legacy.js': { branch: 'main' } } })}\n`,
    );

    const result = invokeHook(
      dir,
      writePayload(path.join(dir, 'src', 'legacy.js'), dir, 'adaptive-lock-contender'),
    );
    assert.equal(result.status, 2, result.stderr || result.stdout);
    assert.match(result.stderr, /target is claimed by another agent lane/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard adaptive mode allows edits, adds, and commits for the current session claims', () => {
  const dir = makeRepoOn('main');
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');
    const stateDir = path.join(dir, '.omx', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'agent-file-locks.json'),
      `${JSON.stringify({ locks: { 'src/owned.js': { branch: 'main', agent: 'adaptive-owner' } } })}\n`,
    );
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'owned.js'), 'owned\n');
    assert.equal(cp.spawnSync('git', ['add', 'src/owned.js'], { cwd: dir }).status, 0);

    for (const payload of [
      writePayload(path.join(dir, 'src', 'owned.js'), dir, 'adaptive-owner'),
      bashPayload('git add src/owned.js', dir, 'adaptive-owner'),
      bashPayload('git add src', dir, 'adaptive-owner'),
      bashPayload('git commit -m owned', dir, 'adaptive-owner'),
    ]) {
      const result = invokeHook(dir, payload);
      assert.equal(result.status, 0, result.stderr || result.stdout);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard adaptive mode blocks git add and commit for claimed paths', () => {
  const dir = makeRepoOn('main');
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');
    const stateDir = path.join(dir, '.omx', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'agent-file-locks.json'),
      `${JSON.stringify({ locks: { 'src/locked.js': { branch: 'agent/other/lane' } } })}\n`,
    );
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'locked.js'), 'locked\n');

    for (const command of ['git add src/locked.js', 'git add src', 'git add -A']) {
      const result = invokeHook(dir, bashPayload(command, dir));
      assert.equal(result.status, 2, `${command}: ${result.stderr || result.stdout}`);
      assert.match(result.stderr, /git add target is claimed by another agent lane/);
    }

    assert.equal(cp.spawnSync('git', ['add', 'src/locked.js'], { cwd: dir }).status, 0);
    const commit = invokeHook(dir, bashPayload('git commit -m blocked', dir));
    assert.equal(commit.status, 2, commit.stderr || commit.stdout);
    assert.match(commit.stderr, /commit includes a file claimed by another agent lane/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard adaptive mode honors directory claims and commit path options', () => {
  const dir = makeRepoOn('main');
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');
    const stateDir = path.join(dir, '.omx', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'agent-file-locks.json'),
      `${JSON.stringify({ locks: { src: { branch: 'agent/other/lane' } } })}\n`,
    );
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'locked.js'), 'baseline\n');
    assert.equal(
      cp.spawnSync('git', ['-c', 'core.hooksPath=/dev/null', 'add', 'src/locked.js'], { cwd: dir }).status,
      0,
    );
    assert.equal(
      cp.spawnSync(
        'git',
        ['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'add tracked lock target'],
        { cwd: dir },
      ).status,
      0,
    );
    fs.writeFileSync(path.join(dir, 'src', 'locked.js'), 'changed\n');

    const edit = invokeHook(
      dir,
      writePayload(path.join(dir, 'src', 'locked.js'), dir, 'adaptive-dir-lock-contender'),
    );
    assert.equal(edit.status, 2, edit.stderr || edit.stdout);
    assert.match(edit.stderr, /target is claimed by another agent lane/);

    for (const command of [
      'git commit -a -m blocked',
      'git commit -amblocked',
      'git commit --include src/locked.js -m blocked',
      'git commit --only src/locked.js -m blocked',
      'git commit --gpg-sign src/locked.js',
    ]) {
      const result = invokeHook(dir, bashPayload(command, dir));
      assert.equal(result.status, 2, `${command}: ${result.stderr || result.stdout}`);
      assert.match(result.stderr, /commit includes a file claimed by another agent lane/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard adaptive direct-main ownership expires after the configured lease TTL', () => {
  const dir = makeRepoOn('main');
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');
    const leaseEnv = { GUARDEX_ADAPTIVE_SESSION_LEASE_SEC: '0.01' };

    const first = invokeHook(
      dir,
      writePayload(path.join(dir, 'src', 'first.js'), dir, 'adaptive-stale-a'),
      leaseEnv,
    );
    assert.equal(first.status, 0, first.stderr || first.stdout);

    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
    const reclaimed = invokeHook(
      dir,
      writePayload(path.join(dir, 'src', 'second.js'), dir, 'adaptive-stale-b'),
      leaseEnv,
    );
    assert.equal(reclaimed.status, 0, reclaimed.stderr || reclaimed.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard keeps adaptive direct-main ownership while an allowed command is active', async () => {
  const dir = makeRepoOn('main');
  const releasePath = path.join(dir, 'command-release');
  let activeDone;
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');
    const leaseEnv = { GUARDEX_ADAPTIVE_SESSION_LEASE_SEC: '0.01' };
    const first = invokeHook(
      dir,
      bashPayload('pytest -q', dir, 'adaptive-active-a'),
      leaseEnv,
    );
    assert.equal(first.status, 0, first.stderr || first.stdout);
    const hookOutput = JSON.parse(first.stdout);
    assert.match(
      hookOutput.hookSpecificOutput.updatedInput.command,
      /--adaptive-command-lock/,
    );

    const lockPath = path.join(dir, '.git', 'gitguardex', 'adaptive-direct-session.lock');
    const leasePath = path.join(dir, '.git', 'gitguardex', 'adaptive-direct-session.json');
    const markerPath = path.join(dir, 'command-active');
    // Keep the command alive until the denial has been checked, even on a busy
    // machine. A bounded deadline still prevents a failed test leaking a child.
    const command = `python3 -c 'from pathlib import Path; import time
Path("${markerPath}").write_text("active")
release = Path("${releasePath}")
deadline = time.monotonic() + 10
while not release.exists() and time.monotonic() < deadline: time.sleep(0.01)
assert release.exists(), "test did not release command"'`;
    const active = cp.spawn(
      'python3',
      [
        hookPath,
        '--adaptive-command-lock',
        lockPath,
        leasePath,
        'adaptive-active-a',
        command,
      ],
      { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    activeDone = new Promise((resolve, reject) => {
      active.on('error', reject);
      active.on('close', resolve);
    });
    for (let attempt = 0; attempt < 100 && !fs.existsSync(markerPath); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(fs.existsSync(markerPath), true, 'locked command did not start');

    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    const blocked = await invokeHookAsync(
      dir,
      writePayload(path.join(dir, 'src', 'second.js'), dir, 'adaptive-active-b'),
      leaseEnv,
    );
    assert.equal(blocked.status, 2, blocked.stderr || blocked.stdout);
    assert.match(blocked.stderr, /owned by another active agent session/);

    fs.writeFileSync(releasePath, 'done');
    const activeStatus = await activeDone;
    assert.equal(activeStatus, 0);
    const reclaimed = await invokeHookAsync(
      dir,
      writePayload(path.join(dir, 'src', 'third.js'), dir, 'adaptive-active-b'),
      leaseEnv,
    );
    assert.equal(reclaimed.status, 0, reclaimed.stderr || reclaimed.stdout);
  } finally {
    if (activeDone) {
      fs.writeFileSync(releasePath, 'done');
      await activeDone;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard adaptive direct-main ownership rejects non-finite lease TTLs', () => {
  const dir = makeRepoOn('main');
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');
    for (const ttl of ['nan', 'inf']) {
      const result = invokeHook(
        dir,
        writePayload(path.join(dir, 'src', `${ttl}.js`), dir, `adaptive-${ttl}`),
        { GUARDEX_ADAPTIVE_SESSION_LEASE_SEC: ttl },
      );
      assert.equal(result.status, 2, result.stderr || result.stdout);
      assert.match(result.stderr, /lease TTL must be positive and finite/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard ordinary commit ignores unrelated unstaged claimed files', () => {
  const dir = makeRepoOn('main');
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');
    const stateDir = path.join(dir, '.omx', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'agent-file-locks.json'),
      `${JSON.stringify({ locks: { 'src/locked.js': { branch: 'agent/other/lane' } } })}\n`,
    );
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'locked.js'), 'baseline\n');
    fs.writeFileSync(path.join(dir, 'safe.js'), 'safe\n');
    assert.equal(cp.spawnSync('git', ['add', 'src/locked.js', 'safe.js'], { cwd: dir }).status, 0);
    assert.equal(
      cp.spawnSync(
        'git',
        ['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'track files'],
        { cwd: dir },
      ).status,
      0,
    );
    fs.writeFileSync(path.join(dir, 'src', 'locked.js'), 'unstaged claimed change\n');
    fs.writeFileSync(path.join(dir, 'safe.js'), 'staged safe change\n');
    assert.equal(cp.spawnSync('git', ['add', 'safe.js'], { cwd: dir }).status, 0);

    const result = invokeHook(dir, bashPayload('git commit -m safe', dir, 'adaptive-safe-owner'));
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard path-scoped commit ignores unrelated staged claimed files', () => {
  const dir = makeRepoOn('main');
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');
    const stateDir = path.join(dir, '.omx', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'agent-file-locks.json'),
      `${JSON.stringify({ locks: { 'src/locked.js': { branch: 'agent/other/lane' } } })}\n`,
    );
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'locked.js'), 'baseline\n');
    fs.writeFileSync(path.join(dir, 'safe.js'), 'baseline\n');
    assert.equal(cp.spawnSync('git', ['add', 'src/locked.js', 'safe.js'], { cwd: dir }).status, 0);
    assert.equal(
      cp.spawnSync(
        'git',
        ['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'track files'],
        { cwd: dir },
      ).status,
      0,
    );
    fs.writeFileSync(path.join(dir, 'src', 'locked.js'), 'unrelated staged claimed change\n');
    fs.writeFileSync(path.join(dir, 'safe.js'), 'scoped safe change\n');
    assert.equal(cp.spawnSync('git', ['add', 'src/locked.js'], { cwd: dir }).status, 0);

    for (const command of [
      'git commit --only safe.js -m safe',
      'git commit --only=safe.js -m safe',
      'git commit -osafe.js -m safe',
      'git commit -- safe.js',
    ]) {
      const result = invokeHook(dir, bashPayload(command, dir, 'adaptive-path-owner'));
      assert.equal(result.status, 0, `${command}: ${result.stderr || result.stdout}`);
    }
    const include = invokeHook(
      dir,
      bashPayload('git commit --include safe.js -m unsafe', dir, 'adaptive-path-owner'),
    );
    assert.equal(include.status, 2, include.stderr || include.stdout);
    assert.match(include.stderr, /commit includes a file claimed by another agent lane/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard adaptive mode blocks protected-checkout Git mutations with global options', () => {
  const dir = makeRepoOn('main');
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');
    const aliasResult = cp.spawnSync('git', ['config', 'alias.co', 'switch'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(aliasResult.status, 0, aliasResult.stderr);
    for (const command of [
      'git co other-branch',
      'git -c alias.x=switch x other-branch',
      'git -c include.path=aliases.inc x other-branch',
      'git reset --soft HEAD~1',
      'git reset HEAD~1',
      'git rebase HEAD~1',
      'git cherry-pick HEAD~1',
      'git pull --ff-only',
      'git commit --amend --no-edit',
      'git commit --amen --no-edit',
      'git commit --no-verify -m unsafe',
      'git commit -n -m unsafe',
      'git commit -an -m unsafe',
      'git commit -anSkey -m unsafe',
      'git push --force origin main',
      'git push --force-with-lease origin main',
      'git push --delete origin feature',
      'git push --no-verify origin main',
      'git push origin +main',
      'git push origin feature',
      'git update-ref refs/heads/main HEAD~1',
      'git symbolic-ref HEAD refs/heads/other',
      'git restore --source=HEAD~1 -- seed.txt',
      'git branch other-branch',
      'git branch -mnew-name',
      'git branch --set-upstream-to=origin/main',
      '/usr/bin/git switch other-branch',
      'command git reset --hard',
      'env git checkout other-branch',
      'env TEST_MODE=1 /usr/bin/git restore seed.txt',
      '/usr/bin/env -u TEST_MODE git reset --hard',
      'env --unset=TEST_MODE /usr/bin/git switch other-branch',
      'git worktree lock .',
      'git worktree unlock .',
      'git worktree repair .',
      "bash -c 'git switch other-branch'",
      "sh -lc 'git reset --hard'",
      "eval 'git checkout other-branch'",
      'git --no-pager switch other-branch',
      'git -C. checkout HEAD~1',
      'git -C /other/repo add seed.txt',
      'git --config-env=x=Y clean -fd',
      'git -C . switch other-branch',
      'git -c advice.detachedHead=false checkout HEAD~1',
      'git -c core.hooksPath=/tmp/hooks commit -m unsafe',
      'git --git-dir=.git add seed.txt',
      'git --git-dir=.git reset --hard',
      'git --work-tree=. clean -fd',
    ]) {
      const result = invokeHook(dir, bashPayload(command, dir));
      assert.equal(result.status, 2, `command must be blocked: ${command}\n${result.stderr}`);
      assert.match(result.stderr, /Branch\/worktree mutation is unsafe/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard adaptive mode ignores aliases named after supported Git built-ins', () => {
  const dir = makeRepoOn('main');
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');
    for (const subcommand of ['add', 'commit', 'push']) {
      const configured = cp.spawnSync('git', ['config', `alias.${subcommand}`, 'status'], {
        cwd: dir,
        encoding: 'utf8',
      });
      assert.equal(configured.status, 0, configured.stderr);
    }

    for (const command of ['git add seed.txt', 'git commit -m safe', 'git push origin main']) {
      const result = invokeHook(dir, bashPayload(command, dir, 'adaptive-built-in-alias'));
      assert.equal(result.status, 0, `${command}: ${result.stderr || result.stdout}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard adaptive mode blocks non-allowlisted command executors on protected main', () => {
  const dir = makeRepoOn('main');
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');
    for (const command of [
      'git commit -p',
      'git commit --patch',
      'git commit -i',
      'git commit --interactive',
      'git commit -m message -p',
      'git commit -m message --interactive',
      'git commit -pm message',
      'git commit -ip',
      "python -c 'import subprocess; subprocess.run([\"git\", \"reset\", \"--hard\"])'",
      "printf 'HEAD~1' | xargs git reset",
      'nice git switch other-branch',
      'bash scripts/custom-task.sh',
      'npm test',
      'npm run build',
      'pnpm run lint',
      'yarn test',
      'bun test',
      'ruff --fix',
      'python -m ruff --fix',
      'eslint --fix',
      'biome format --write',
      'cargo fmt',
      'pytest $(git reset --hard)',
      'git add <(git reset --hard)',
      'bun test `git reset --hard`',
      'git ${ACTION:-reset} --hard',
      "git $'reset' --hard",
      'git r?set --hard',
    ]) {
      const result = invokeHook(dir, bashPayload(command, dir));
      assert.equal(result.status, 2, `command must be blocked: ${command}\n${result.stderr}`);
      assert.match(result.stderr, /outside the bounded adaptive allowlist/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard adaptive mode ignores stale remote branches but blocks shared lock refs', () => {
  const dir = makeRepoOn('main');
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-guard-shared-'));
  try {
    assert.equal(cp.spawnSync('git', ['init', '--bare', '-q'], { cwd: remote }).status, 0);
    assert.equal(cp.spawnSync('git', ['remote', 'add', 'shared', remote], { cwd: dir }).status, 0);
    assert.equal(cp.spawnSync('git', ['config', 'multiagent.sharedState', 'git'], { cwd: dir }).status, 0);
    assert.equal(cp.spawnSync('git', ['config', 'multiagent.sharedStateRemote', 'shared'], { cwd: dir }).status, 0);
    assert.equal(
      cp.spawnSync('git', ['push', '-q', 'shared', 'HEAD:refs/heads/agent/remote/lane'], { cwd: dir }).status,
      0,
    );
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');

    const staleBranch = invokeHook(dir, writePayload(path.join(dir, 'src', 'stale-ok.js'), dir));
    assert.equal(staleBranch.status, 0, staleBranch.stderr || staleBranch.stdout);

    assert.equal(
      cp.spawnSync('git', ['push', '-q', 'shared', 'HEAD:refs/gitguardex/locks/remote-lane'], { cwd: dir }).status,
      0,
    );
    const liveLock = invokeHook(dir, writePayload(path.join(dir, 'src', 'blocked.js'), dir));
    assert.equal(liveLock.status, 2, `remote shared lock must force isolation: ${liveLock.stderr}`);
    assert.match(liveLock.stderr, /Adaptive direct work blocked: another agent lane has dirty files or locks\./);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(remote, { recursive: true, force: true });
  }
});

test('skill_guard allows writing a file INSIDE the repo on an agent/* branch', () => {
  const dir = makeRepoOn('agent/test/lane');
  try {
    const result = invokeHook(dir, writePayload(path.join(dir, 'src', 'foo.js'), dir));
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard exit code is 0 (allow) for read-only command on protected branch', () => {
  const dir = makeRepoOn('main');
  try {
    const result = invokeHook(dir, bashPayload('git status', dir));
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard allows ls / pwd / cat on protected branch', () => {
  const dir = makeRepoOn('main');
  try {
    for (const cmd of ['ls -la', 'pwd', 'cat seed.txt', 'git diff', 'git log -n 1', 'gh pr view 1', 'node --version']) {
      const result = invokeHook(dir, bashPayload(cmd, dir));
      assert.equal(result.status, 0, `cmd=${cmd}: ${result.stderr}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard blocks mutating git on protected branch', () => {
  const dir = makeRepoOn('main');
  try {
    const result = invokeHook(dir, bashPayload('git checkout main', dir));
    assert.equal(result.status, 2, `expected block, got status=${result.status} stderr=${result.stderr}`);
    assert.match(result.stderr, /BLOCKED/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard blocks rm on protected branch', () => {
  const dir = makeRepoOn('main');
  try {
    const result = invokeHook(dir, bashPayload('rm seed.txt', dir));
    assert.equal(result.status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard allows arbitrary shell on agent/* branch', () => {
  const dir = makeRepoOn('agent/test/lane');
  try {
    // Even something normally blocked should pass on an agent branch.
    const result = invokeHook(dir, bashPayload('rm seed.txt', dir));
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard recognizes claude/* by default (Claude Code branch namespace)', () => {
  const dir = makeRepoOn('claude/improve-codebase-VctLa');
  try {
    const result = invokeHook(dir, bashPayload('rm seed.txt', dir));
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard recognizes codex/* and cursor/* by default', () => {
  for (const branch of ['codex/lane-a', 'cursor/refactor-1']) {
    const dir = makeRepoOn(branch);
    try {
      const result = invokeHook(dir, bashPayload('rm seed.txt', dir));
      assert.equal(result.status, 0, `expected allow on ${branch}: ${result.stderr || result.stdout}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('GUARDEX_AGENT_BRANCH_PREFIXES_ONLY=1 drops defaults', () => {
  const dir = makeRepoOn('claude/foo-bar');
  try {
    // Claude prefix is in defaults, but exclusive mode + an unrelated prefix
    // should block edits on a claude/* branch.
    const result = invokeHook(dir, bashPayload('rm seed.txt', dir), {
      GUARDEX_AGENT_BRANCH_PREFIXES_ONLY: '1',
      GUARDEX_AGENT_BRANCH_PREFIXES: 'agent/',
    });
    assert.equal(result.status, 2, 'exclusive mode should block non-listed prefixes');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard recognizes claude/* when GUARDEX_AGENT_BRANCH_PREFIXES is set', () => {
  // Still works via env (additive on top of defaults).
  const dir = makeRepoOn('claude/improve-codebase-VctLa');
  try {
    const result = invokeHook(dir, bashPayload('rm seed.txt', dir), {
      GUARDEX_AGENT_BRANCH_PREFIXES: 'claude/',
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lockdown mode honors prefix boundary (comma-separated, missing slash)', () => {
  // In lockdown mode prefixes gate: the env parser appends "/", so a bare
  // branch lacking that boundary does not match and stays blocked.
  const dir = makeRepoOn('codex-rebuild-pipeline');
  try {
    const blocked = invokeHook(dir, bashPayload('rm seed.txt', dir), {
      GUARDEX_AGENT_BRANCH_PREFIXES_ONLY: '1',
      GUARDEX_AGENT_BRANCH_PREFIXES: 'codex/,claude/',
    });
    assert.equal(blocked.status, 2, 'bare branch should be blocked in lockdown mode');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const dir2 = makeRepoOn('codex/lane-a');
  try {
    const allowed = invokeHook(dir2, bashPayload('rm seed.txt', dir2), {
      GUARDEX_AGENT_BRANCH_PREFIXES_ONLY: '1',
      GUARDEX_AGENT_BRANCH_PREFIXES: 'codex,claude',
    });
    assert.equal(allowed.status, 0, allowed.stderr || allowed.stdout);
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('skill_guard allows any non-protected branch name by default (vendor/, feat/, bare)', () => {
  for (const branch of ['vendor/acme-sdk', 'feat/new-thing', 'random-experiment']) {
    const dir = makeRepoOn(branch);
    try {
      // Editing a file and running an otherwise-blocked shell command both pass:
      // the only load-bearing rule is being OFF a protected base.
      const wrote = invokeHook(dir, writePayload(path.join(dir, 'src', 'foo.js'), dir));
      assert.equal(wrote.status, 0, `expected write allow on ${branch}: ${wrote.stderr || wrote.stdout}`);
      const ran = invokeHook(dir, bashPayload('rm seed.txt', dir));
      assert.equal(ran.status, 0, `expected shell allow on ${branch}: ${ran.stderr || ran.stdout}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('lockdown mode blocks an ad-hoc branch name that the default policy allows', () => {
  // vendor/* is allowed by default but not in the lockdown allowlist.
  const dir = makeRepoOn('vendor/acme-sdk');
  try {
    const result = invokeHook(dir, bashPayload('rm seed.txt', dir), {
      GUARDEX_AGENT_BRANCH_PREFIXES_ONLY: '1',
      GUARDEX_AGENT_BRANCH_PREFIXES: 'agent/',
    });
    assert.equal(result.status, 2, 'lockdown mode should block vendor/* when not listed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard still blocks a repo-configured protected branch (default policy)', () => {
  // The default "any non-protected branch" policy must honor repo-configured
  // protected bases, not just the static main/dev/master.
  const dir = makeRepoOn('release');
  try {
    const result = invokeHook(dir, bashPayload('rm seed.txt', dir), {
      GUARDEX_PROTECTED_BRANCHES: 'release',
    });
    assert.equal(result.status, 2, 'configured protected branch must stay blocked');
    assert.match(result.stderr, /BLOCKED/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('.codex/hooks symlinks resolve to .claude/hooks canonical files', () => {
  for (const name of ['post_edit_tracker.py', 'skill_activation.py', 'skill_guard.py', 'skill_tracker.py']) {
    const codexPath = path.join(repoRoot, '.codex', 'hooks', name);
    const claudePath = path.join(repoRoot, '.claude', 'hooks', name);
    const stat = fs.lstatSync(codexPath);
    assert.ok(stat.isSymbolicLink(), `${codexPath} must be a symlink`);
    assert.equal(fs.realpathSync(codexPath), fs.realpathSync(claudePath));
  }
});

/**
 * Build a main checkout on a protected branch plus a linked agent worktree
 * NESTED under it (mirrors gitguardex's own .omc/agent-worktrees/ layout). The
 * nested worktree is physically inside the protected checkout but is on its own
 * agent branch — editing it is safe even when the session cwd sits on main.
 */
function makeRepoWithNestedAgentWorktree() {
  const dir = makeRepoOn('main');
  // Test repositories must not inherit the operator's global GitGuardex hook.
  // Otherwise their protected-branch seed commit is blocked before the hook
  // under test even runs, making the suite host-configuration dependent.
  const run = (...args) => cp.spawnSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', ...args],
    { cwd: dir, encoding: 'utf8' },
  );
  const wt = path.join(dir, '.omc', 'agent-worktrees', 'lane');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  assert.equal(
    run('worktree', 'add', '-q', '-b', 'agent/test/lane', wt).status,
    0,
    'git worktree add must succeed',
  );
  return { dir, wt };
}

test('skill_guard ALLOWS editing a file in a NESTED agent worktree while the session is on a protected branch', () => {
  const { dir, wt } = makeRepoWithNestedAgentWorktree();
  try {
    // session cwd is the main checkout (on main); the target lives in an
    // agent/* worktree nested under it. The edit cannot touch the protected
    // branch, so it must be allowed.
    const result = invokeHook(dir, writePayload(path.join(wt, 'src', 'foo.js'), dir));
    assert.equal(
      result.status,
      0,
      `nested agent-worktree write must be allowed: ${result.stderr || result.stdout}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard STILL BLOCKS editing the main checkout itself while a nested agent worktree exists', () => {
  // The carve-out is per-target: a file in the protected checkout stays blocked
  // even though a sibling agent worktree exists under it.
  const { dir } = makeRepoWithNestedAgentWorktree();
  try {
    const result = invokeHook(dir, writePayload(path.join(dir, 'src', 'foo.js'), dir));
    assert.equal(result.status, 2, `main-checkout write must still block: ${result.stderr}`);
    assert.match(result.stderr, /BLOCKED/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard adaptive mode blocks main edits while a sibling lane has dirty work', () => {
  const { dir, wt } = makeRepoWithNestedAgentWorktree();
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');
    fs.writeFileSync(path.join(wt, 'in-progress.txt'), 'dirty\n');
    const result = invokeHook(dir, writePayload(path.join(dir, 'src', 'foo.js'), dir));
    assert.equal(result.status, 2, `dirty sibling lane must force isolation: ${result.stderr}`);
    assert.match(result.stderr, /Adaptive direct work blocked: another agent lane has dirty files or locks\./);
    assert.match(result.stderr, /gx branch start --new --no-transfer/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard adaptive mode fails closed on malformed sibling lock state', () => {
  const { dir, wt } = makeRepoWithNestedAgentWorktree();
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'GUARDEX_WORKTREE_MODE=adaptive\n');
    const stateDir = path.join(wt, '.omx', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    for (const lockState of ['[]\n', '{"locks":[]}\n']) {
      fs.writeFileSync(path.join(stateDir, 'agent-file-locks.json'), lockState);
      const result = invokeHook(dir, writePayload(path.join(dir, 'src', 'foo.js'), dir));
      assert.equal(result.status, 2, `invalid sibling lock state must force isolation: ${result.stderr}`);
      assert.match(result.stderr, /Adaptive direct work blocked: another agent lane has dirty files or locks\./);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skill_guard ALLOWS editing a nested INDEPENDENT repo on main from an agent-branch session', () => {
  // A separate git repo (e.g. a submodule / vendored repo) living inside the
  // session checkout, on its own `main`, must NOT be blocked: the guard judges
  // by the session repo (on an agent branch), not the foreign nested repo.
  const dir = makeRepoOn('agent/sess/x');
  const gitRun = (cwd, ...args) => cp.spawnSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, encoding: 'utf8' },
  );
  const nested = path.join(dir, 'vendor', 'sub');
  fs.mkdirSync(nested, { recursive: true });
  assert.equal(gitRun(nested, 'init', '-q', '-b', 'main').status, 0);
  assert.equal(gitRun(nested, 'config', 'user.email', 't@e.com').status, 0);
  assert.equal(gitRun(nested, 'config', 'user.name', 'T').status, 0);
  assert.equal(gitRun(nested, 'config', 'commit.gpgsign', 'false').status, 0);
  fs.writeFileSync(path.join(nested, 'seed.txt'), 'seed\n');
  assert.equal(gitRun(nested, 'add', '.').status, 0);
  assert.equal(gitRun(nested, 'commit', '-q', '-m', 'seed').status, 0);
  try {
    const result = invokeHook(dir, writePayload(path.join(nested, 'note.md'), dir));
    assert.equal(result.status, 0, `nested independent repo edit must be allowed: ${result.stderr || result.stdout}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
