const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const root = path.join(__dirname, '..');
const cli = path.join(root, 'package/gitguardex/bin/multiagent-safety.js');
const runner = path.join(root, 'package/gitguardex/src/heavy/run.py');
const linux = process.platform === 'linux' && spawnSync('python3', ['--version']).status === 0;

function run(args, env = process.env) {
  return spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', env, timeout: 7000 });
}

test('install probes RAM; mem-doctor and command help are available without a repository', () => {
  const install = run(['-e', "require('./package/gitguardex/src/heavy').installReport()"]);
  assert.equal(install.status, 0, install.stderr);
  assert.match(install.stdout, /Detected .* GiB RAM/);
  const doctor = run([cli, 'mem-doctor', '--json']);
  assert.equal(doctor.status, 0, doctor.stderr);
  const report = JSON.parse(doctor.stdout);
  assert.ok(report.hostTotalBytes > 0);
  if (linux) {
    assert.ok(report.supported);
    assert.ok(report.totalBytes <= report.hostTotalBytes);
    assert.ok(report.availableBytes <= report.totalBytes);
    assert.ok(report.maxJobs >= 1 && report.maxJobs <= 4);
  }
  assert.match(run([cli, 'run-heavy', '--help']).stdout, /gx run-heavy --/);
  const command = run([cli, 'run-heavy', '--', process.execPath, '--help'], {
    ...process.env,
    GUARDEX_HEAVY_QUEUE: '0'
  });
  assert.equal(command.status, 0, command.stderr);
  assert.match(command.stdout, /Usage: node/);
});

const fixture = `
import os, pwd, runpy, signal, subprocess, sys
from pathlib import Path
from types import SimpleNamespace
ns = runpy.run_path(sys.argv[1])
impl = ns["run"].__globals__
root = Path(sys.argv[2])
gib = impl["GIB"]
impl["queue_dir"] = lambda: root / "slots"
impl["worker_slice"] = lambda: None
impl["cpu_count"] = lambda: 32
def snapshot(active):
    available = int((root / "ram").read_text()) * gib
    return {"availableBytes": available, **ns["policy"](8 * gib, available, active)}
impl["snapshot"] = snapshot
if sys.argv[3] == "policy":
    assert ns["policy"](8*gib, 8*gib, 0)["maxJobs"] == 1
    assert ns["policy"](32*gib, 32*gib, 0)["maxJobs"] == 4
    assert ns["policy"](32*gib, 32*gib, 0)["cpuQuotaPercent"] == 800
    impl["cpu_count"] = lambda: 8
    assert ns["policy"](32*gib, 32*gib, 0)["maxJobs"] == 2
    assert ns["policy"](32*gib, 32*gib, 0)["cpuQuotaPercent"] == 400
    impl["cpu_count"] = lambda: 2
    assert ns["policy"](32*gib, 32*gib, 0)["maxJobs"] == 1
    assert ns["policy"](32*gib, 32*gib, 0)["cpuQuotaPercent"] == 200
    os.environ["GUARDEX_HEAVY_CPU_PERCENT"] = "150"
    assert ns["policy"](32*gib, 32*gib, 0)["cpuQuotaPercent"] == 150
    del os.environ["GUARDEX_HEAVY_CPU_PERCENT"]
    impl["cpu_count"] = lambda: 32
    assert ns["policy"](32*gib, 3*gib, 0)["admissibleJobs"] == 0
    assert ns["policy"](32*gib, 8*gib, 1)["admissibleJobs"] == 1
    os.environ["GUARDEX_HEAVY_MAX_JOBS"] = "2"
    assert ns["policy"](32*gib, 32*gib, 2)["admissibleJobs"] == 0
    del os.environ["GUARDEX_HEAVY_MAX_JOBS"]
    impl["CGROUP"] = root
    impl["read"] = lambda path: "0::/limited/child\\n" if path == "/proc/self/cgroup" else ns["read"](path)
    (root / "limited" / "child").mkdir(parents=True)
    (root / "limited" / "memory.max").write_text(str(8*gib))
    (root / "limited" / "memory.current").write_text(str(6*gib))
    assert ns["cgroup_headroom"](32*gib, 12*gib) == (8*gib, 2*gib)
elif sys.argv[3] == "cgroup-v1":
    mount = root / "memory controller"
    (mount / "project" / "child").mkdir(parents=True)
    files = {
        "/proc/self/cgroup": "0::/\\n5:memory:/container/project/child\\n",
        "/proc/self/mountinfo": f"21 20 0:19 /container {str(mount).replace(' ', chr(92) + '040')} rw - cgroup cgroup rw,memory\\n",
    }
    impl["read"] = lambda path: files.get(str(path), ns["read"](path))
    for directory, limit, usage in [(mount / "project" / "child", 8, 4), (mount / "project", 10, 9)]:
        (directory / "memory.limit_in_bytes").write_text(str(limit * gib))
        (directory / "memory.usage_in_bytes").write_text(str(usage * gib))
        (directory / "memory.use_hierarchy").write_text("1")
    assert ns["cgroup_headroom"](32*gib, 12*gib) == (8*gib, gib)
    (mount / "project" / "memory.use_hierarchy").write_text("0")
    assert ns["cgroup_headroom"](32*gib, 12*gib) == (8*gib, 4*gib)
elif sys.argv[3] == "queue-path":
    impl["check_directory"] = lambda path: False
    login_home = root / "login-home"
    login_home.mkdir(mode=0o700)
    pwd.getpwuid = lambda uid: SimpleNamespace(pw_dir=str(login_home))
    os.environ["HOME"] = str(root / "first")
    first = ns["queue_dir"]()
    assert first == login_home / ".cache" / "gitguardex-heavy"
    os.environ["HOME"] = str(root / "second")
    os.environ["TMPDIR"] = str(root / "other-temp")
    assert ns["queue_dir"]() == first
    def missing_account(uid):
        raise KeyError(uid)
    pwd.getpwuid = missing_account
    assert ns["queue_dir"]() == Path(f"/tmp/gitguardex-heavy-{os.getuid()}")
elif sys.argv[3] == "sigpipe":
    read, write = os.pipe()
    os.close(read)
    with os.fdopen(write, "wb") as out:
        status = subprocess.run([sys.executable, sys.argv[1], "--", "yes"],
                                stdout=out, env={**os.environ, "GUARDEX_HEAVY_QUEUE": "0"}).returncode
    assert status == -signal.SIGPIPE, status
else:
    args = sys.argv[3:]
    if args[0] in ("scope", "strict-scope"):
        impl["worker_slice"] = lambda: Path("app-gxheavy.slice")
        os.environ["PATH"] = f"{root}:{os.environ['PATH']}"
        if args[0] == "strict-scope":
            os.environ["GUARDEX_HEAVY_REQUIRE_SCOPE"] = "1"
        args = args[1:]
    elif args[0] in ("strict", "strict-disabled", "strict-nested"):
        os.environ["GUARDEX_HEAVY_REQUIRE_SCOPE"] = "1"
        if args[0] == "strict-disabled":
            os.environ["GUARDEX_HEAVY_QUEUE"] = "0"
        if args[0] == "strict-nested":
            os.environ["GUARDEX_HEAVY_ACTIVE"] = "1"
        impl["CGROUP"] = root
        args = args[1:]
    elif args[0] in ("strict-scope-member", "scoped-worker"):
        scoped_worker = args[0] == "scoped-worker"
        if not scoped_worker:
            os.environ["GUARDEX_HEAVY_REQUIRE_SCOPE"] = "1"
            os.environ["GUARDEX_HEAVY_ACTIVE"] = "1"
        impl["CGROUP"] = root
        slice_name, limit, swap, member = args[1:5]
        scope = ns["user_manager_group"]() / "app.slice" / slice_name / "worker.scope"
        group = scope / member
        group.mkdir(parents=True, exist_ok=True)
        (scope / "memory.max").write_text(limit)
        if swap:
            (scope / "memory.swap.max").write_text(swap)
        if group != scope:
            (group / "memory.max").write_text(str(gib))
        impl["read"] = lambda path: (
            f"0::/{group.relative_to(root)}\\n" if path == "/proc/self/cgroup" else ns["read"](path)
        )
        args = args[5:]
        if scoped_worker:
            sys.exit(ns["main"](args))
    sys.exit(ns["main"](args if args[0] == "--run-timeout" else ["--", *args]))
`;

function sandbox(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'gx-heavy-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const ram = path.join(cwd, 'ram');
  writeFileSync(ram, '8');
  const env = { ...process.env, GUARDEX_HEAVY_QUEUE: '1', GUARDEX_HEAVY_WAIT_SECONDS: '0' };
  delete env.GUARDEX_HEAVY_ACTIVE;
  delete env.GUARDEX_HEAVY_REQUIRE_SCOPE;
  delete env.GUARDEX_HEAVY_MAX_JOBS;
  delete env.GUARDEX_HEAVY_MEMORY_MAX_BYTES;
  delete env.GUARDEX_HEAVY_SWAP_MAX_BYTES;
  const start = (args, wait = '0') =>
    spawn('python3', ['-c', fixture, runner, cwd, ...args], {
      cwd,
      env: { ...env, GUARDEX_HEAVY_WAIT_SECONDS: wait },
      stdio: ['ignore', 'pipe', 'pipe']
    });
  const execute = (...args) =>
    spawnSync('python3', ['-c', fixture, runner, cwd, ...args], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 5000
    });
  return { cwd, ram, env, start, execute };
}

for (const [name, kind] of [
  ['cgroup v1 memory limits include the hierarchical parent', 'cgroup-v1'],
  ['queue fallback is independent of HOME and TMPDIR', 'queue-path'],
  ['untimed commands start with the default SIGPIPE disposition', 'sigpipe']
]) {
  test(name, { skip: !linux }, (t) => {
    const result = sandbox(t).execute(kind);
    assert.equal(result.status, 0, result.stderr);
  });
}

test(
  'unavailable scopes fall back once, but a failing scoped command is not retried',
  { skip: !linux },
  (t) => {
    const { cwd, execute } = sandbox(t);
    writeFileSync(
      path.join(cwd, 'systemd-run'),
      '#!/bin/sh\n[ ! -f deny ] || exit 42\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n',
      { mode: 0o700 }
    );
    const calls = path.join(cwd, 'calls');
    const command = ['python3', '-c', 'open("calls", "a").write("x"); raise SystemExit(42)'];
    const run = (...args) => {
      const result = execute('scope', ...args, ...command);
      assert.equal(result.status, 42, result.stderr);
    };
    run();
    run('--run-timeout', '2', '--');
    assert.equal(readFileSync(calls, 'utf8'), 'xx', 'scoped command must not be retried');
    writeFileSync(path.join(cwd, 'deny'), '');
    run();
    run('--run-timeout', '2', '--');
    assert.equal(readFileSync(calls, 'utf8'), 'xxxx', 'scope setup failure must fall back');
  }
);

test('scope startup preserves memory limits when supported and keeps MemoryHigh on optional fallback', { skip: !linux }, (t) => {
  const { cwd, env, execute } = sandbox(t);
  writeFileSync(
    path.join(cwd, 'systemd-run'),
    `#!/bin/sh
printf '%s\\n' "$*" >> attempts
for arg do
  case "$arg" in
    OOMPolicy=kill) echo 'Unknown assignment: OOMPolicy=kill' >&2; exit 1 ;;
    MemoryMax=*|MemorySwapMax=*)
      if [ -f reject ] && [ "\${arg%%=*}" = "$(cat reject)" ]; then
        echo "Rejected $arg" >&2
        exit 1
      fi ;;
    --) break ;;
  esac
done
while [ "$1" != -- ]; do shift; done
shift
export IN_TEST_SCOPE=1
exec "$@"
`,
    { mode: 0o700 }
  );
  env.NODE_OPTIONS = '--enable-source-maps';
  const command = ['sh', '-c', 'echo "${IN_TEST_SCOPE:-unscoped}:$NODE_OPTIONS"'];
  const runScoped = () => {
    const result = execute('scope', ...command);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '1:--enable-source-maps --max-old-space-size=4096\n');
  };
  runScoped();
  env.GUARDEX_HEAVY_MEMORY_MAX_BYTES = String(8 * 1024 ** 3);
  env.GUARDEX_HEAVY_SWAP_MAX_BYTES = '0';
  runScoped();
  for (const property of ['MemoryMax', 'MemorySwapMax']) {
    writeFileSync(path.join(cwd, 'reject'), property);
    runScoped();
  }
  const denied = execute('strict-scope', ...command);
  assert.equal(denied.status, 75, denied.stderr);
  assert.equal(denied.stdout, '');
  assert.match(denied.stderr, /Rejected MemorySwapMax/);

  const attempts = readFileSync(path.join(cwd, 'attempts'), 'utf8').trim().split('\n');
  assert.equal(attempts.length, 12);
  for (const [index, attempt] of attempts.entries()) {
    assert.match(attempt, /MemoryHigh=4294967296\b/);
    assert.match(attempt, /CPUQuota=\d+% /);
    if ([6, 9].includes(index)) {
      assert.doesNotMatch(attempt, /Memory(?:Swap)?Max=/);
    } else {
      const max = index < 2 ? 6442450944 : 8589934592;
      const swap = index < 2 ? 1073741824 : 0;
      assert.ok(attempt.includes(`MemoryMax=${max} `), attempt);
      assert.ok(attempt.includes(`MemorySwapMax=${swap} `), attempt);
    }
    assert.equal(attempt.includes('OOMPolicy=kill'), [0, 2, 4, 7, 10].includes(index));
  }
});

function firstOutput(stream, finished) {
  return Promise.race([
    once(stream, 'data').then(([chunk]) => String(chunk)),
    finished.then(([code, signal]) => {
      throw new Error(`Fixture exited before startup: ${signal ?? code}`);
    })
  ]);
}

test(
  'live pressure defers admission and recovers without restarting the queued caller',
  { skip: !linux, timeout: 8000 },
  async (t) => {
    const { cwd, ram, start, execute } = sandbox(t);
    const marker = path.join(cwd, 'started');
    const command = ['python3', '-c', 'from pathlib import Path; Path("started").write_text("ok")'];
    assert.equal(execute('policy').status, 0);
    writeFileSync(ram, '2');
    const exhausted = execute(...command);
    assert.equal(exhausted.status, 75, exhausted.stderr);
    assert.match(exhausted.stderr, /not started/);
    assert.match(exhausted.stderr, /1\.0 GiB more available RAM/);
    assert.ok(!existsSync(marker));

    const child = start(command, '5');
    t.after(() => child.kill('SIGKILL'));
    const finished = once(child, 'close');
    assert.match(await firstOutput(child.stderr, finished), /Waiting/);
    assert.ok(!existsSync(marker));
    writeFileSync(ram, '8');
    assert.deepEqual(await finished, [0, null]);
    assert.equal(readFileSync(marker, 'utf8'), 'ok');
  }
);

test(
  'command timeout starts only after admission and releases the slot on expiry',
  { skip: !linux, timeout: 12000 },
  async (t) => {
    const { ram, start, execute } = sandbox(t);
    writeFileSync(ram, '2');
    const child = start(['--run-timeout', '1', '--', 'python3', '-c', 'print("started")'], '8');
    t.after(() => child.kill('SIGKILL'));
    const finished = once(child, 'close');
    assert.match(await firstOutput(child.stderr, finished), /Waiting/);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    writeFileSync(ram, '8');
    assert.deepEqual(await finished, [0, null]);

    const expired = execute(
      '--run-timeout',
      '1',
      '--',
      'python3',
      '-c',
      'import time; time.sleep(30)'
    );
    assert.equal(expired.status, 124, expired.stderr);
    assert.match(expired.stderr, /timed out after 1s of execution/);
    assert.equal(execute('python3', '-c', 'pass').status, 0);
  }
);

test(
  'a timed job holds its slot after its supervisor is killed',
  { skip: !linux, timeout: 8000 },
  async (t) => {
    const { start, execute } = sandbox(t);
    const supervisor = start([
      '--run-timeout',
      '30',
      '--',
      'python3',
      '-uc',
      'import os, time; print(os.getpid()); time.sleep(30)'
    ]);
    t.after(() => supervisor.kill('SIGKILL'));
    const exited = once(supervisor, 'exit');
    const finished = once(supervisor, 'close');
    const worker = Number(await firstOutput(supervisor.stdout, finished));
    assert.ok(Number.isInteger(worker) && worker > 0);
    supervisor.kill('SIGKILL');
    try {
      assert.deepEqual(await exited, [null, 'SIGKILL']);
      assert.equal(execute('python3', '-c', 'pass').status, 75);
    } finally {
      process.kill(worker, 'SIGKILL');
      await finished;
    }
    assert.equal(execute('python3', '-c', 'pass').status, 0);
  }
);

test(
  'two processes share a kernel slot; a killed job releases it and the next exits unchanged',
  { skip: !linux, timeout: 8000 },
  async (t) => {
    const { start, execute } = sandbox(t);
    const first = start(['python3', '-uc', 'import time; print("ready"); time.sleep(30)']);
    t.after(() => first.kill('SIGKILL'));
    const finished = once(first, 'close');
    assert.match(await firstOutput(first.stdout, finished), /ready/);
    assert.equal(execute('python3', '-c', 'raise SystemExit(42)').status, 75);
    first.kill('SIGKILL');
    assert.deepEqual(await finished, [null, 'SIGKILL']);
    assert.equal(execute('python3', '-c', 'raise SystemExit(42)').status, 42);
  }
);

test('strict scope does not launch a job if containment is unavailable', { skip: !linux }, (t) => {
  const { cwd, execute } = sandbox(t);
  for (const kind of ['strict', 'strict-disabled', 'strict-nested']) {
    const result = execute(kind, 'sh', '-c', 'echo launched');
    assert.equal(result.status, 75, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /not started.*memory scope/i);
  }
  writeFileSync(path.join(cwd, 'systemd-run'), '#!/bin/sh\nprintf "%s\\n" "$@" >&2\nexit 1\n', { mode: 0o700 });
  const failedScope = execute('strict-scope', 'sh', '-c', 'echo launched');
  assert.equal(failedScope.status, 75, failedScope.stderr);
  assert.equal(failedScope.stdout, '');
  assert.match(failedScope.stderr, /MemoryHigh=4294967296\b/);
  assert.match(failedScope.stderr, /MemoryMax=6442450944\b/);
  assert.match(failedScope.stderr, /MemorySwapMax=1073741824\b/);
  assert.match(failedScope.stderr, /OOMPolicy=kill\b/);
});

test('strict nested jobs inherit the heavy scope RAM and swap limits', { skip: !linux }, (t) => {
  const { execute } = sandbox(t);
  for (const [slice, limit, swap, member, status] of [
    ['session-gxheavy.slice', '1073741824', '', 'missing-swap', 75],
    ['app-gxheavy.slice', '1073741824', '1073741824', '', 42],
    ['app-gxheavy.slice', '1073741824', 'max', 'unlimited-swap', 75],
    ['app-gxheavy.slice', '1073741824', '0', 'one/two', 42],
    ['app-gxheavy.slice', 'max', '0', 'other/child', 75],
    ['unrelated.slice', '1073741824', '0', 'child', 75],
  ]) {
    const result = execute('strict-scope-member', slice, limit, swap, member, 'sh', '-c', 'exit 42');
    assert.equal(result.status, status, result.stderr);
  }
});

test('fresh strict scopes attest the applied limits before launching', { skip: !linux }, (t) => {
  const { cwd, env, execute } = sandbox(t);
  writeFileSync(path.join(cwd, 'fixture.py'), fixture);
  writeFileSync(path.join(cwd, 'systemd-run'), `#!/bin/sh
while [ "$1" != -- ]; do
  case "$1" in
    MemoryMax=*) memory=\${1#*=} ;;
    MemorySwapMax=*) swap=\${1#*=} ;;
  esac
  shift
done
shift
python=$1 runner=$2
shift 2
exec "$python" fixture.py "$runner" "$PWD" scoped-worker app-gxheavy.slice "$memory" "\${FIXTURE_SWAP_LIMIT:-$swap}" "" "$@"
`, { mode: 0o700 });
  const command = ['sh', '-c', 'echo launched; exit 42'];
  const accepted = execute('strict-scope', ...command);
  assert.equal(accepted.status, 42, accepted.stderr);
  assert.equal(accepted.stdout, 'launched\n');

  env.FIXTURE_SWAP_LIMIT = 'max';
  const refused = execute('strict-scope', ...command);
  assert.equal(refused.status, 75, refused.stderr);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /not started.*memory scope/i);
  assert.doesNotMatch(refused.stderr, /Traceback|FileExistsError/);
});

test('scoped jobs keep a Node heap ceiling equal to MemoryHigh', { skip: !linux }, () => {
  const probe = (current, high) =>
    spawnSync('python3', ['-c', `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("run", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(repr(m.node_heap_options(sys.argv[2] or None, int(sys.argv[3]) if len(sys.argv) > 3 else 4 * 1024 ** 3)))
`, path.join(__dirname, '..', 'package/gitguardex/src', 'heavy', 'run.py'), current, ...(high ? [String(high)] : [])], { encoding: 'utf8' }).stdout.trim();
  assert.equal(probe(''), "'--max-old-space-size=4096'");
  assert.equal(probe('--enable-source-maps'), "'--enable-source-maps --max-old-space-size=4096'");
  assert.equal(probe('--max-old-space-size=8192'), 'None');
  assert.equal(probe('--max_old_space_size=512'), 'None');
  assert.equal(probe('', 512 * 1024 ** 2), "'--max-old-space-size=512'");
});

test('install-hooks registers the heavy guard in every Claude and Codex config once', (t) => {
  const { installHeavyHooks } = require('../package/gitguardex/src/heavy');
  const { mkdirSync } = require('node:fs');
  const home = mkdtempSync(path.join(tmpdir(), 'gx-heavy-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const write = (file, value) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  };
  const other = { type: 'command', command: 'other-hook' };
  const claude = path.join(home, '.config/cue/runtime/core/claude/settings.json');
  const legacy = path.join(home, '.config/cue/runtime/core@claude4/claude/settings.json');
  const codex = path.join(home, '.config/cue/runtime/core/codex/hooks.json');
  const broken = path.join(home, '.claude/settings.json');
  write(claude, { model: 'x', hooks: { PreToolUse: [{ matcher: 'Read', hooks: [other] }] } });
  write(legacy, {
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/bin/python3 /old/skill_guard.py --heavy-only' }] },
      ],
    },
  });
  write(codex, { hooks: {} });
  mkdirSync(path.dirname(broken), { recursive: true });
  writeFileSync(broken, '{not json');
  const source = path.join(home, 'skill_guard.py');
  writeFileSync(source, '# guard\n');

  const first = installHeavyHooks({ home, env: {}, source });
  const status = Object.fromEntries(first.results.map(({ file, status }) => [file, status]));
  assert.equal(status[claude], 'updated');
  assert.equal(status[legacy], 'updated');
  assert.equal(status[codex], 'updated');
  assert.equal(status[broken], 'skipped');
  assert.equal(readFileSync(first.hook, 'utf8'), '# guard\n');

  const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
  const guards = (file) =>
    read(file).hooks.PreToolUse.flatMap((group) => group.hooks).filter((hook) => /--heavy-only/.test(hook.command));
  assert.equal(read(claude).model, 'x');
  assert.deepEqual(read(claude).hooks.PreToolUse[1], { matcher: 'Read', hooks: [other] });
  for (const file of [claude, legacy]) {
    assert.equal(guards(file).length, 1);
    assert.match(guards(file)[0].command, /--heavy-only --rewrite$/);
  }
  assert.equal(read(legacy).hooks.PreToolUse.length, 1);
  assert.match(guards(codex)[0].command, /--heavy-only$/);

  const second = installHeavyHooks({ home, env: {}, source });
  assert.ok(second.results.filter(({ file }) => file !== broken).every(({ status }) => status === 'unchanged'));
});

test('install-guard writes the memory guard and its timer once and enables it', { skip: !linux }, (t) => {
  const { installMemoryGuard } = require('../package/gitguardex/src/heavy');
  const home = mkdtempSync(path.join(tmpdir(), 'gx guard %h-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const systemctl = (...args) => {
    calls.push(args.join(' '));
    return { status: 0, stdout: '', stderr: '' };
  };
  const unavailable = path.join(home, 'unavailable.sh');
  writeFileSync(unavailable, 'echo "pidfd probe failed"; exit 2\n');
  assert.throws(() => installMemoryGuard({ home, systemctl, source: unavailable }), /pidfd probe failed/);
  assert.deepEqual(calls, []);
  const first = installMemoryGuard({ home, env: {}, systemctl });
  assert.deepEqual(first.results.map(({ status }) => status), ['created', 'created', 'created']);
  assert.deepEqual(calls, ['daemon-reload', 'enable --now gx-build-memory-guard.timer']);
  const service = readFileSync(path.join(home, '.config/systemd/user/gx-build-memory-guard.service'), 'utf8');
  assert.ok(service.includes(`ExecStart=/usr/bin/env bash ${JSON.stringify(first.script.replace('%h', '%%h'))}`));
  assert.doesNotMatch(service, /^Nice=-/m);
  assert.match(readFileSync(path.join(home, '.config/systemd/user/gx-build-memory-guard.timer'), 'utf8'), /OnUnitInactiveSec=5s/);
  const second = installMemoryGuard({ home, env: {}, systemctl });
  assert.ok(second.results.every(({ status }) => status === 'unchanged'));
  const configHome = path.join(home, 'alternate config');
  const alternate = installMemoryGuard({ home, env: { XDG_CONFIG_HOME: configHome }, systemctl });
  assert.deepEqual(alternate.results.map(({ status }) => status), ['unchanged', 'created', 'created']);
  assert.ok(existsSync(path.join(configHome, 'systemd/user/gx-build-memory-guard.timer')));
  assert.throws(
    () => installMemoryGuard({ home, env: {}, systemctl: () => ({ status: 1, stderr: 'no user bus' }) }),
    /daemon-reload failed: no user bus/
  );
});

const guardScript = path.join(root, 'package/gitguardex/src/heavy/memory-guard.sh');

function guardFixture(t) {
  const { mkdirSync } = require('node:fs');
  const dir = mkdtempSync(path.join(tmpdir(), 'gx-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  const env = {
    ...process.env,
    PATH: bin + ':' + process.env.PATH,
    XDG_RUNTIME_DIR: dir,
    GX_GUARD_LOG: path.join(dir, 'state/guard.log'),
    GX_GUARD_MEMINFO: path.join(dir, 'meminfo'),
    GX_GUARD_PRESSURE: path.join(dir, 'pressure'),
    GX_GUARD_CGROUP_MANAGER: path.join(dir, 'cgroups'),
    GX_GUARD_PROC: path.join(dir, 'proc'),
    GX_BUILD_GUARD_AVAILABLE_MIB: '7168',
    GX_GUARD_CRITICAL_MIB: '3584',
    GX_GUARD_NOTIFY_MIB: '5120',
  };
  const stub = (name, body) => writeFileSync(path.join(bin, name), '#!/bin/sh\n' + body, { mode: 0o755 });
  const guard = (available, args = ['--dry-run'], status = 0) => {
    writeFileSync(env.GX_GUARD_MEMINFO, typeof available === 'string' ? available :
      'MemTotal: 32768000 kB\nMemAvailable: ' + available * 1024 + ' kB\n');
    const result = spawnSync('bash', [guardScript, ...args], { cwd: dir, encoding: 'utf8', env, timeout: 5000 });
    assert.equal(result.status, status, result.stderr || result.stdout || String(result.error));
    return result.stdout;
  };
  return { dir, env, guard, stub, mkdirSync };
}

test('memory guard ranks eligible unqueued trees by tier then size and keeps arguments private', { skip: !linux }, (t) => {
  const { env, guard, stub, mkdirSync } = guardFixture(t);
  const uid = process.geteuid();
  const pageSize = Number(spawnSync('getconf', ['PAGESIZE'], { encoding: 'utf8' }).stdout);
  const queued = '/user.slice/user-' + uid + '.slice/user@' + uid +
    '.service/app.slice/app-gxheavy.slice/run-small.scope/worker';
  const scope = path.join(env.GX_GUARD_CGROUP_MANAGER, 'app.slice/app-gxheavy.slice/run-small.scope');
  mkdirSync(scope, { recursive: true });
  writeFileSync(path.join(scope, 'memory.current'), String(480 * 1024 * 1024) + '\n');
  writeFileSync(path.join(scope, 'memory.max'), '2147483648\n');
  stub('systemctl', 'printf "GitGuardex heavy job\\n"\n');
  const proc = (pid, parent, rss, comm, argv, { owner = uid, group = '/' } = {}) => {
    const dir = path.join(env.GX_GUARD_PROC, String(pid));
    mkdirSync(dir, { recursive: true });
    const stat = ['S', parent, ...Array(17).fill(0), pid, 0, rss * 1024 * 1024 / pageSize];
    writeFileSync(path.join(dir, 'stat'), pid + ' (' + comm + ') ' + stat.join(' '));
    writeFileSync(path.join(dir, 'status'), 'Uid:\t' + owner + '\t' + owner + '\t' + owner + '\t' + owner);
    writeFileSync(path.join(dir, 'cmdline'), argv.join('\0') + '\0');
    writeFileSync(path.join(dir, 'cgroup'), '0::' + group + '\n');
  };
  stub('ps', 'test "$*" = "-eo pid=,rss=,comm= --sort=-rss" || exit 1\nprintf "400 3072000 postgres\\n"\n');
  proc(100, 1, 900, 'node', ['node', '/lib/@anthropic-ai/claude-code/cli.js']);
  proc(200, 100, 5, 'bash', ['bash', '-c', 'npm test']);
  proc(210, 200, 60, 'node', ['node', '--test', 'test/', '--key=private-value']);
  proc(220, 210, 40, 'node', ['node', 'scripts/site.test.mjs']);
  proc(230, 225, 70, 'esbuild', ['esbuild', 'site.ts', '--bundle']);
  proc(240, 1, 160, 'node', ['node', 'node_modules/.bin/vitest', 'run', 'site.test.mjs']);
  proc(245, 240, 2000, 'node', ['node', 'dev-server.js']);
  proc(246, 240, 2000, 'codex', ['codex', '--enable', 'feature', 'mcp-server']);
  proc(247, 240, 2000, 'codex', ['codex', 'exec']);
  proc(300, 1, 1500, 'node', ['node', '/usr/bin/codex', '--yolo']);
  proc(310, 1, 80, 'codex', ['codex', '-c', 'key=value', 'exec']);
  proc(400, 210, 3000, 'postgres', ['postgres: writer']);
  proc(410, 210, 3000, 'claude', ['claude', '--key=private-value']);
  proc(225, 210, 3000, 'bash', ['bash']);
  proc(500, 1, 9000, 'node', ['node', 'server.js', '--test', 'fixtures/site.test.mjs']);
  proc(510, 1, 4000, 'editor', ['editor', 'site.test.mjs', 'vitest']);
  proc(520, 1, 5000, 'node', ['node', '--test'], { owner: uid + 1 });
  proc(530, 1, 480, 'node', ['node', '--test'], { group: queued });
  proc(540, 500, 300, 'esbuild', ['esbuild', '--service=0.25.0', '--ping']);
  proc(550, 1, 600, 'node', ['node', '/bin/playwright', 'show-report']);
  proc(560, 1, 700, 'cargo', ['cargo', 'metadata']);
  proc(570, 1, 50, 'cargo', ['cargo', '+stable', 'test']);
  proc(580, 1, 40, 'npx', ['npx', 'playwright', 'test']);
  proc(590, 1, 600, 'npx', ['npx', 'playwright', 'show-report']);
  proc(600, 1, 500, 'node', ['node', '/bin/tsc', '--watch']);

  const critical = guard(1000);
  assert.match(critical, /run-small\.scope uses 480 MiB/);
  assert.match(critical, /^Top RAM: pid 400 3000 postgres$/m);
  assert.doesNotMatch(critical, /postgres: writer/);
  assert.equal(guard(20000), '', 'a large steady process must be left alone with healthy headroom');

  writeFileSync(env.GX_GUARD_PRESSURE, 'some avg10=90.00 avg60=90.00 avg300=0.00 total=0\n');
  assert.equal(guard(20000), '', 'a PSI file without a full record must fail closed');
  writeFileSync(env.GX_GUARD_PRESSURE, 'full avg10=90.00 avg60=19.99 avg300=0.00 total=0\n');
  assert.equal(guard(20000), '', 'both sustained-stall thresholds must be met');
  writeFileSync(env.GX_GUARD_PRESSURE, 'full avg10=35.00 avg60=20.00 avg300=0.00 total=0\n');
  const stalled = guard(20000);
  assert.match(stalled, /stopping build\/test tree pid 210 \(170 MiB\)/);
  assert.doesNotMatch(stalled, /private-value|scripts\/site|run-small\.scope/);
  rmSync(path.join(env.GX_GUARD_PROC, '247'), { recursive: true });
  for (const pid of [210, 220, 230]) rmSync(path.join(env.GX_GUARD_PROC, String(pid)), { recursive: true });
  assert.match(guard(20000), /stopping build\/test tree pid 240 \(160 MiB\)/);
  rmSync(path.join(env.GX_GUARD_PROC, '240'), { recursive: true });
  assert.match(guard(20000), /stopping build\/test tree pid 570 \(50 MiB\)/);
  rmSync(path.join(env.GX_GUARD_PROC, '570'), { recursive: true });
  assert.match(guard(20000), /stopping build\/test tree pid 580 \(40 MiB\)/);
  rmSync(path.join(env.GX_GUARD_PROC, '580'), { recursive: true });
  assert.match(guard(20000), /stopping Codex worker tree pid 310 \(80 MiB\)/);
  rmSync(path.join(env.GX_GUARD_PROC, '310'), { recursive: true });
  assert.match(guard(20000), /stopping interactive Codex tree pid 300 \(1500 MiB\)/);
  rmSync(path.join(env.GX_GUARD_PROC, '300'), { recursive: true });
  assert.match(guard(20000), /no build\/test\/Codex tree to stop/);
  env.GX_GUARD_PROC = path.join(env.GX_GUARD_PROC, 'missing');
  assert.match(guard(20000, ['--dry-run'], 1), /unqueued scan failed/);
});

test('memory guard retries failed roots and signals only observed, eligible job members under pressure', { skip: !linux }, () => {
  const result = spawnSync('python3', ['-c', String.raw`
import contextlib
import io
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

script = Path(sys.argv[1]).read_text()
source = script.split("<<'PY'\n", 1)[1].split("\nPY\n", 1)[0]
sys.argv[1] = "0"
guard = {}
exec(source, guard)
guard["original_probe"] = guard["probe_signaling"]
guard["original_read_process"] = guard["read_process"]
guard["original_pressure"] = guard["under_pressure"]
process = guard["Process"]
parent = process(9, 1, 9, 1000, 1)
root = process(10, 9, 10, 60, 1)
wrapper = process(13, 10, 11, 5000, None)
old = process(11, 13, 11, 50, 1)
reused = process(11, 1, 14, 50, 1)
late = process(12, 13, 13, 30, 1)
sibling = process(14, 9, 15, 30, 1)
server = process(15, 10, 16, 3000, 0)
codex = process(16, 1, 17, 1000, 2)

def check(fail_kill=False, parent_exits=False, pressure=True):
    current = {p.pid: p for p in (parent, root, wrapper, old, sibling, server, codex)}
    events = []

    def snapshot():
        children = guard["defaultdict"](list)
        for item in current.values():
            children[item.parent].append(item)
        return current.copy(), children

    def send(fd, sig):
        events.append((fd, sig))
        if fd == 9 and parent_exits:
            del current[9]
            raise ProcessLookupError()
        if fd == 9 or (fd == 12 and sig == 9 and fail_kill):
            raise PermissionError()

    def sleep(_):
        current.pop(10, None)
        current.update({11: reused, 12: late})

    guard.update(snapshot=snapshot, read_process=current.get, probe_signaling=lambda: True,
                 under_pressure=lambda: pressure)
    with patch("os.pidfd_open", side_effect=lambda pid: pid, create=True), patch("os.close"), \
         patch("signal.pidfd_send_signal", side_effect=send, create=True), patch("time.sleep", side_effect=sleep), \
         patch("time.monotonic", side_effect=[0, 0, 3]), contextlib.redirect_stdout(io.StringIO()) as output:
        assert guard["main"]() == (4 if fail_kill else 0)
    expected = [(9, 15), (10, 15), (11, 15)]
    if pressure:
        expected += [(12, 15), (12, 9)]
    assert events == expected, events
    assert output.getvalue().startswith("incomplete stop for tree pid 10" if fail_kill else "10 "), output.getvalue()

check()
check(fail_kill=True)
check(parent_exits=True)
check(pressure=False)
with patch.object(Path, "read_text", side_effect=PermissionError()):
    assert guard["original_read_process"](99) is None

with TemporaryDirectory() as directory:
    meminfo, psi = Path(directory) / "meminfo", Path(directory) / "pressure"
    helpers = script[script.index("host_available_mib()"):script.index("alarm()")]
    sys.argv[2:] = [helpers + 'meminfo="$1" psi="$2" critical="$3"\nunqueued_pressure',
                    str(meminfo), str(psi), "3584"]
    for available, stalls, expected in [
        ("MemAvailable: 1024000 kB", "", True),
        ("MemAvailable: 20480000 kB", "", False),
        ("MemAvailable: 20480000 kB", "full avg10=35.00 avg60=20.00", True),
        ("MemAvailable: invalid kB", "full avg10=35.00 avg60=20.00", False),
    ]:
        meminfo.write_text(available + "\n")
        psi.write_text(stalls + "\n")
        assert guard["original_pressure"]() is expected
with patch.dict(guard, {"os": object(), "probe_signaling": guard["original_probe"]}), contextlib.redirect_stdout(io.StringIO()) as output:
    assert guard["main"]() == 2
assert "Python lacks pidfd" in output.getvalue()
with patch.dict(guard, {"probe_signaling": guard["original_probe"]}), \
     patch("os.pidfd_open", side_effect=OSError("unsupported"), create=True), \
     patch("signal.pidfd_send_signal", create=True), contextlib.redirect_stdout(io.StringIO()) as output:
    assert guard["main"]() == 2
assert "pidfd probe failed" in output.getvalue()
`, guardScript], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('memory guard stops the largest labeled scope and notifies on each stop', { skip: !linux }, (t) => {
  const { dir, env, guard, stub, mkdirSync } = guardFixture(t);
  const { guardLogTail } = require('../package/gitguardex/src/heavy');
  env.HOME = path.join(dir, 'home');
  const slice = path.join(env.GX_GUARD_CGROUP_MANAGER, 'app.slice/app-gxheavy.slice');
  for (const [name, mib] of [['a-small', 600], ['b-largest', 900], ['c-unrelated', 1400]]) {
    const scope = path.join(slice, 'run-' + name + '.scope');
    mkdirSync(scope, { recursive: true });
    writeFileSync(path.join(scope, 'memory.current'), String(mib * 1024 * 1024) + '\n');
    writeFileSync(path.join(scope, 'memory.max'), '2147483648\n');
  }
  env.FIXTURE_CALLS = path.join(dir, 'calls');
  stub('systemctl', [
    'case "$2:$5" in',
    '  show:run-c-unrelated.scope) printf "Unrelated job\\n";;',
    '  show:*) printf "GitGuardex heavy job\\n";;',
    '  kill:*) printf "%s\\n" "$*" >> "$FIXTURE_CALLS";;',
    '  is-active:*) exit 1;;',
    'esac\n',
  ].join('\n'));
  stub('notify-send', 'printf "notice %s\\n" "$*" >> "$FIXTURE_CALLS"\n');
  stub('canberra-gtk-play', 'exit 0\n');
  stub('sleep', 'exit 0\n');
  stub('ps', 'exit 0\n');

  assert.match(guard(4500, []), /run-b-largest\.scope uses 900 MiB/);
  rmSync(path.join(slice, 'run-b-largest.scope'), { recursive: true });
  assert.match(guard(4500, []), /run-a-small\.scope uses 600 MiB/);
  const calls = readFileSync(env.FIXTURE_CALLS, 'utf8').trim().split('\n');
  assert.deepEqual(calls.filter((line) => line.startsWith('--user')), [
    '--user kill --kill-whom=all --signal=SIGTERM run-b-largest.scope',
    '--user kill --kill-whom=all --signal=SIGTERM run-a-small.scope',
  ]);
  assert.equal(calls.filter((line) => line.startsWith('notice ')).length, 2);
  const { lines } = guardLogTail(5, env.GX_GUARD_LOG);
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d Memory warning:.*run-b-largest\.scope/);
  assert.match(lines[1], /sent SIGTERM to queued scope run-b-largest\.scope/);
  assert.deepEqual(guardLogTail(5, path.join(dir, 'missing.log')).lines, []);

  env.GX_GUARD_LOG = 'guard.log';
  writeFileSync(env.FIXTURE_CALLS, '');
  writeFileSync(env.GX_GUARD_PRESSURE, 'full avg10=90.00 avg60=90.00\n');
  for (const invalid of ['MemTotal: 32768000 kB\n', 'MemAvailable: 100oops kB\n', 'MemAvailable: 10 B\n']) {
    assert.match(guard(invalid, []), /no valid MemAvailable reading/);
  }
  assert.equal(readFileSync(env.FIXTURE_CALLS, 'utf8'), '');
  const log = path.join(dir, 'guard.log');
  assert.match(readFileSync(log, 'utf8'), /no valid MemAvailable reading/);
  const home = process.env.HOME;
  process.env.HOME = env.HOME;
  try {
    const recorded = guardLogTail();
    assert.equal(recorded.file, log);
    assert.match(recorded.lines.at(-1), /no valid MemAvailable reading/);
  } finally {
    process.env.HOME = home;
  }

  // Recreate the large scope and fail its TERM. The smaller scope should still
  // escalate even when the notification timestamp cannot be written.
  const largest = path.join(slice, 'run-b-largest.scope');
  mkdirSync(largest);
  writeFileSync(path.join(largest, 'memory.current'), '943718400\n');
  writeFileSync(path.join(largest, 'memory.max'), '2147483648\n');
  const blockedRuntime = path.join(dir, 'blocked-runtime');
  mkdirSync(path.join(blockedRuntime, 'gx-memory-guard/notify-critical'), { recursive: true });
  env.XDG_RUNTIME_DIR = blockedRuntime;
  stub('systemctl', [
    'case "$2:$5" in',
    '  show:run-c-unrelated.scope) printf "Unrelated job\\n";;',
    '  show:*) printf "GitGuardex heavy job\\n";;',
    '  kill:*) printf "%s\\n" "$*" >> "$FIXTURE_CALLS"; test "$5" != run-b-largest.scope;;',
    '  is-active:*) exit 0;;',
    'esac\n',
  ].join('\n'));
  assert.match(guard(4500, []), /SIGTERM failed for run-b-largest\.scope/);
  const stopRecords = guardLogTail(5, log).lines.filter((line) => line.includes('sent SIGTERM to queued scope'));
  assert.equal(stopRecords.length, 1);
  assert.match(stopRecords[0], /sent SIGTERM to queued scope run-a-small\.scope/);
  assert.match(readFileSync(env.FIXTURE_CALLS, 'utf8'), /SIGKILL run-a-small\.scope/);

  env.XDG_RUNTIME_DIR = blockedRuntime + '/gx-memory-guard/notify-critical/file';
  writeFileSync(env.XDG_RUNTIME_DIR, '');
  writeFileSync(env.FIXTURE_CALLS, '');
  guard(4500, []);
  assert.match(readFileSync(env.FIXTURE_CALLS, 'utf8'), /SIGKILL run-a-small\.scope/);

  for (const invalid of ['', 'MemAvailable: -5 kB', 'MemAvailable: nonsense kB']) {
    writeFileSync(env.FIXTURE_CALLS, '');
    stub('sleep', 'printf "%s\\n" ' + JSON.stringify(invalid) + ' > "$GX_GUARD_MEMINFO"\n');
    assert.match(guard(4500, []), /skipped SIGKILL.*no valid MemAvailable reading/);
    assert.doesNotMatch(readFileSync(env.FIXTURE_CALLS, 'utf8'), /SIGKILL/);
  }

  writeFileSync(env.FIXTURE_CALLS, '');
  stub('sleep', 'printf "MemAvailable: 20480000 kB\\n" > "$GX_GUARD_MEMINFO"; : > "$GX_GUARD_PRESSURE"\n');
  guard(4500, []);
  assert.doesNotMatch(readFileSync(env.FIXTURE_CALLS, 'utf8'), /SIGKILL/);

  rmSync(path.join(slice, 'run-a-small.scope'), { recursive: true });
  stub('python3', 'echo "python3 not found" >&2; exit 127\n');
  assert.match(guard(1000, [], 1), /unqueued signaling unavailable: python3 not found/);
  stub('python3', 'echo "process scan failed"; exit 3\n');
  assert.match(guard(1000, [], 1), /unqueued scan failed/);
  stub('python3', 'exit 0\n');
  assert.match(guard(1000, []), /no build\/test\/Codex tree to stop/);
});
