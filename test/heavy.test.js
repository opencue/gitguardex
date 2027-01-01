const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

// Not the queue settings or the processor load of the machine the tests run on.
process.env.XDG_CONFIG_HOME = '/nonexistent';
process.env.GUARDEX_HEAVY_CPU_PRESSURE = '0';
delete process.env.GX_BUILD_GUARD_AVAILABLE_MIB;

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
impl["host_mem_total"] = lambda: 0  # fixtures size the guard reserve from their own total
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
    assert ns["policy"](32*gib, 12*gib, 1)["admissibleJobs"] == 1
    # Below the memory guard's 7 GiB reserve plus one job nothing starts:
    # the guard would SIGTERM it within seconds.
    assert ns["policy"](32*gib, 8*gib, 0)["admissibleJobs"] == 0
    assert ns["policy"](32*gib, 8*gib, 0)["reserveBytes"] == 7*gib
    os.environ["GX_BUILD_GUARD_AVAILABLE_MIB"] = "1024"
    assert ns["policy"](32*gib, 8*gib, 0)["admissibleJobs"] == 2
    del os.environ["GX_BUILD_GUARD_AVAILABLE_MIB"]
    # A cgroup-limited total still gets the guard's host-sized reserve.
    impl["host_mem_total"] = lambda: 32*gib
    assert ns["policy"](8*gib, 8*gib, 0)["reserveBytes"] == 7*gib
    impl["host_mem_total"] = lambda: 0
    os.environ["GUARDEX_HEAVY_MAX_JOBS"] = "2"
    assert ns["policy"](32*gib, 32*gib, 2)["admissibleJobs"] == 0
    del os.environ["GUARDEX_HEAVY_MAX_JOBS"]
    impl["CGROUP"] = root
    impl["read"] = lambda path: "0::/limited/child\\n" if path == "/proc/self/cgroup" else ns["read"](path)
    (root / "limited" / "child").mkdir(parents=True)
    (root / "limited" / "memory.max").write_text(str(8*gib))
    (root / "limited" / "memory.current").write_text(str(6*gib))
    assert ns["cgroup_headroom"](32*gib, 12*gib) == (8*gib, 2*gib)
    # Page cache and reclaimable slab are available, as in the host's MemAvailable.
    (root / "limited" / "memory.stat").write_text(
        f"anon {4*gib}\\ninactive_file {gib}\\nactive_file {gib // 2}\\nslab_reclaimable {gib // 2}\\nslab_unreclaimable {gib}\\n")
    assert ns["cgroup_headroom"](32*gib, 12*gib) == (8*gib, 7*gib // 2)
    # The host's MemAvailable still caps it.
    assert ns["cgroup_headroom"](32*gib, 3*gib) == (8*gib, 3*gib)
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
    (mount / "project" / "child" / "memory.stat").write_text(f"total_inactive_file {gib}\\ntotal_active_file {gib}\\n")
    assert ns["cgroup_headroom"](32*gib, 12*gib) == (8*gib, 11*gib // 2)
    # With use_hierarchy the parent's own reclaimable cache counts at its level, too.
    (mount / "project" / "memory.use_hierarchy").write_text("1")
    (mount / "project" / "memory.stat").write_text(f"total_inactive_file {2*gib}\\n")
    assert ns["cgroup_headroom"](32*gib, 12*gib) == (8*gib, 3*gib)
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
  env.GUARDEX_HEAVY_ADAPTIVE = '0'; // fixed limits; heavy-queue-progress.test.js covers the moving one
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
    assert.match(exhausted.stderr, /1\.8 GiB more available RAM/);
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
  const { cwd, env, execute } = sandbox(t);
  env.GUARDEX_HEAVY_ADAPTIVE = '0';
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
  write(codex, { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [
    { type: 'command', command: '/usr/bin/python3 /old/skill_guard.py --heavy-only' },
  ] }] } });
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
  assert.match(guards(codex)[0].command, /--heavy-only --rewrite-codex$/);

  const second = installHeavyHooks({ home, env: {}, source });
  assert.ok(second.results.filter(({ file }) => file !== broken).every(({ status }) => status === 'unchanged'));
});

test('install-hooks on a full disk leaves the working hook where it is', (t) => {
  const { installHeavyHooks } = require('../package/gitguardex/src/heavy');
  const fs = require('node:fs');
  const home = mkdtempSync(path.join(tmpdir(), 'gx-heavy-full-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const source = path.join(home, 'skill_guard.py');
  writeFileSync(source, '# old\n');
  const { hook } = installHeavyHooks({ home, env: {}, source });
  writeFileSync(source, '# new\n');

  const write = fs.writeFileSync;
  const full = t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
    write(file, '');
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  });
  assert.throws(() => installHeavyHooks({ home, env: {}, source }), /no space left/);
  full.mock.restore();
  assert.equal(readFileSync(hook, 'utf8'), '# old\n');
  assert.deepEqual(fs.readdirSync(path.dirname(hook)), ['skill_guard.py']);

  installHeavyHooks({ home, env: {}, source });
  assert.equal(readFileSync(hook, 'utf8'), '# new\n');
  assert.equal(fs.statSync(hook).mode & 0o777, 0o600);
});

test('install-guard writes the memory guard and its timer once and enables it', (t) => {
  const { installMemoryGuard } = require('../package/gitguardex/src/heavy');
  const home = mkdtempSync(path.join(tmpdir(), 'gx-guard-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const systemctl = (...args) => {
    calls.push(args.join(' '));
    return { status: 0, stdout: '', stderr: '' };
  };
  const first = installMemoryGuard({ home, env: {}, systemctl });
  assert.deepEqual(first.results.map(({ status }) => status), ['created', 'created', 'created']);
  assert.deepEqual(calls, ['daemon-reload', 'enable --now gx-build-memory-guard.timer']);
  const service = readFileSync(path.join(home, '.config/systemd/user/gx-build-memory-guard.service'), 'utf8');
  assert.ok(service.includes(`ExecStart=/usr/bin/env bash ${JSON.stringify(first.script)}`));
  assert.match(readFileSync(path.join(home, '.config/systemd/user/gx-build-memory-guard.timer'), 'utf8'), /OnUnitInactiveSec=5s/);
  const second = installMemoryGuard({ home, env: {}, systemctl });
  assert.ok(second.results.every(({ status }) => status === 'unchanged'));
  // The unit pins the log path mem-doctor reads.
  assert.ok(service.includes(`Environment="GX_GUARD_LOG=${path.join(home, '.local/state/gitguardex/memory-guard.log')}"`), service);
  // Units follow XDG_CONFIG_HOME, and systemd specifiers in the path are escaped.
  const odd = path.join(home, 'odd %h $X');
  installMemoryGuard({ home: odd, env: { XDG_CONFIG_HOME: path.join(odd, 'cfg') }, systemctl });
  const oddService = readFileSync(path.join(odd, 'cfg/systemd/user/gx-build-memory-guard.service'), 'utf8');
  assert.ok(oddService.includes('odd %%h $$X/'), oddService);
  assert.throws(
    () => installMemoryGuard({ home, env: {}, systemctl: () => ({ status: 1, stderr: 'no user bus' }) }),
    /daemon-reload failed: no user bus/
  );
});

function guardHarness(t) {
  const { mkdirSync, chmodSync } = require('node:fs');
  const dir = mkdtempSync(path.join(tmpdir(), 'gx-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'bin'));
  for (const [tool, body] of [
    // ps stub: the snapshot, or the lstart of one PID ("-o lstart= -p PID").
    [
      'ps',
      // Process names come from a call of their own (names.txt: "pid name").
      `case "$*" in *lstart=\\ -p*|*"-p "*) for p; do :; done; awk -v p="$p" '$1 == p {print $5, $6, $7, $8, $9}' ${JSON.stringify(path.join(dir, 'ps.txt'))};; *comm=*) cat ${JSON.stringify(path.join(dir, 'names.txt'))};; *) cat ${JSON.stringify(path.join(dir, 'ps.txt'))};; esac`,
    ],
    ['sleep', 'exit 0'],
    ['notify-send', 'exit 0'],
    ['canberra-gtk-play', 'exit 0'],
    // systemctl stub: logs calls; "show" reads <unit>.desc, "kill" fails for units in
    // fail-term, "is-active" succeeds for units in active.
    [
      'systemctl',
      [
        `d=${JSON.stringify(dir)}; echo "$*" >> "$d/systemctl.log"; for u; do :; done`,
        'case "$*" in',
        '  *show*) cat "$d/$u.desc" 2>/dev/null || exit 1;;',
        '  *SIGTERM*) ! grep -qx "$u" "$d/fail-term" 2>/dev/null;;',
        '  *is-active*) grep -qx "$u" "$d/active" 2>/dev/null;;',
        'esac',
      ].join('\n'),
    ],
  ]) {
    writeFileSync(path.join(dir, 'bin', tool), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(dir, 'bin', tool), 0o755);
  }
  const log = path.join(dir, 'state/guard.log');
  // rows: [pid, ppid, rssMiB, comm, args, cgroup?]
  const guard = (rows, availableMiB, totalMiB = 0, args = ['--dry-run']) => {
    const line = ([pid, ppid, rssMiB, , cmd, cgroup = '0::/user.slice/app.slice/tmux.scope']) =>
      `${pid} ${ppid} ${rssMiB * 1024} ${cgroup} Sat Dec 5 11:05:55 2026 ${cmd}`;
    writeFileSync(path.join(dir, 'ps.txt'), `${rows.map(line).join('\n')}\n`);
    writeFileSync(path.join(dir, 'names.txt'), `${rows.map(([pid, , , comm]) => `${pid} ${comm}`).join('\n')}\n`);
    writeFileSync(path.join(dir, 'meminfo'), `MemTotal: ${totalMiB * 1024} kB\nMemAvailable: ${availableMiB * 1024} kB\n`);
    return spawnSync('bash', [path.join(root, 'package/gitguardex/src/heavy/memory-guard.sh'), ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
        XDG_RUNTIME_DIR: dir,
        GX_GUARD_LOG: log,
        GX_GUARD_MEMINFO: path.join(dir, 'meminfo'),
        GX_GUARD_PRESSURE: path.join(dir, 'pressure'),
        GX_GUARD_CGROUP_MANAGER: path.join(dir, 'cg'),
      },
    });
  };
  return { dir, log, guard };
}

test('memory guard stops the largest build/test tree first and never an agent CLI', { skip: !linux }, (t) => {
  const { dir, guard } = guardHarness(t);
  const rows = [
    [9000100, 1, 900, 'claude', '/usr/bin/claude --append-system-prompt npm run test build'],
    [9000200, 9000100, 5, 'bash', 'bash -c npm test'],
    [9000210, 9000200, 60, 'node', 'node --test test/'],
    [9000220, 9000210, 400, 'node', 'node scripts/site.test.mjs'],
    [9000230, 9000220, 700, 'node', 'node scripts/build-site.mjs /tmp/out'],
    [9000300, 1, 1500, 'node', 'node /usr/bin/codex --yolo'],
    [9000400, 1, 3000, 'postgres', 'postgres: writer'],
  ];
  const critical = guard(rows, 1000);
  assert.equal(critical.status, 0, critical.stderr);
  assert.match(critical.stdout, /^CRITICAL: 1000 MiB host headroom; stopping build\/test tree pid 9000210 \(1160 MiB\): node$/m);

  // A small build/test tree still goes before a large interactive Codex session.
  const small = guard([...rows.filter(([pid]) => pid < 9000220 || pid >= 9000300)], 1000);
  assert.match(small.stdout, /stopping build\/test tree pid 9000210 \(60 MiB\)/);

  const codexOnly = guard(rows.filter(([pid]) => pid < 9000200 || pid >= 9000300), 1000);
  assert.match(codexOnly.stdout, /stopping interactive Codex tree pid 9000300 \(1500 MiB\)/);

  const nothing = guard(rows.filter(([pid]) => pid === 9000100 || pid === 9000400), 1000);
  assert.match(nothing.stdout, /no build\/test\/Codex tree to stop/);

  // A build queued by gx run-heavy belongs to stage 1, never to the unqueued stop.
  const queued = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-gxheavy.slice/run-r1.scope';
  const inQueue = guard([[9000100, 1, 900, 'claude', 'claude'], [9000500, 1, 2000, 'node', 'node --test', queued]], 1000);
  assert.match(inQueue.stdout, /no build\/test\/Codex tree to stop/);

  // Codex servers are never jobs, even when an argument looks like a test.
  const server = [[9000100, 1, 900, 'claude', 'claude'], [9000700, 1, 4000, 'node', 'node /usr/bin/codex app-server --test']];
  assert.match(guard(server, 1000).stdout, /no build\/test\/Codex tree to stop/);

  // A dev server helper (esbuild --service, vite dev) is not a build.
  const dev = [[9000100, 1, 900, 'claude', 'claude'], [9000800, 1, 300, 'esbuild', '/x/esbuild --service=0.25.12 --ping'], [9000810, 1, 400, 'node', 'node /x/vite dev']];
  assert.match(guard(dev, 1000).stdout, /no build\/test\/Codex tree to stop/);

  // A job's tree runs through the shells npm and make start: the work behind them counts and stops.
  const npm = [
    [9000100, 1, 900, 'claude', 'claude'],
    [9001000, 9000100, 50, 'npm', 'npm run build'],
    [9001010, 9001000, 5, 'sh', 'sh -c node heavy.js'],
    [9001020, 9001010, 3000, 'node', 'node heavy.js'],
  ];
  assert.match(guard(npm, 1000).stdout, /stopping build\/test tree pid 9001000 \(3055 MiB\)/);

  // Names with spaces keep the columns aligned; pnpm -w is a flag, not a workspace name.
  const spaced = [
    [9000100, 1, 900, 'claude', 'claude'],
    [9001100, 1, 5000, 'tmux: server', 'tmux new -s work'],
    [9001200, 1, 700, 'pnpm', 'pnpm -w build'],
  ];
  assert.match(guard(spaced, 1000).stdout, /stopping build\/test tree pid 9001200 \(700 MiB\): pnpm$/m);

  // A combined inline-code flag (-pe, -uc) never names its code as a script; a bad override is ignored.
  const inline = [[9000100, 1, 900, 'claude', 'claude'], [9001300, 1, 8000, 'node', 'node -pe secret_code']];
  inline.push([9001310, 1, 7000, 'python3', 'python3 -cimport_os secret_two'], [9001320, 1, 6000, 'node', 'node --eval=x secret_three']);
  const inlineRun = guard(inline, 1000, 0, ['--dry-run']);
  assert.match(inlineRun.stdout, /^Top RAM: pid 9001300 8000 node node$/m);
  assert.doesNotMatch(inlineRun.stdout, /secret_code|secret_two|secret_three|import_os/);

  // Watch variants of package scripts and targets are watchers, not jobs.
  const watchers = [
    [9000100, 1, 900, 'claude', 'claude'],
    [9001400, 1, 900, 'npm', 'npm run build:watch'],
    [9001410, 1, 900, 'pnpm', 'pnpm run test-watch'],
    [9001420, 1, 900, 'nx', 'nx run app:build-watch'],
  ];
  assert.match(guard(watchers, 1000).stdout, /no build\/test\/Codex tree to stop/);

  // (sd-pam) stays protected, and inline code never becomes a script label.
  const misc = [
    [9000100, 1, 900, 'claude', 'claude'],
    [9000900, 1, 9000, '(sd-pam)', '(sd-pam)'],
    [9000910, 1, 8000, 'python3', 'python3 -c import_secret_token'],
  ];
  const miscRun = guard(misc, 1000);
  assert.match(miscRun.stdout, /no build\/test\/Codex tree to stop/);
  assert.match(miscRun.stdout, /^Top RAM: pid 9000910 8000 python3 python3$/m);
  assert.doesNotMatch(miscRun.stdout + miscRun.stderr, /import_secret_token|escape sequence/);

  assert.equal(guard(rows, 20000).stdout, '');

  // Memory stalls stop a job even with RAM free, but not within a minute of a
  // stop: the PSI averages still show the stall that stop ended.
  writeFileSync(path.join(dir, 'pressure'), 'some avg10=60.00 avg60=40.00 avg300=9.00 total=1\nfull avg10=50.00 avg60=30.00 avg300=5.00 total=1\n');
  assert.match(guard(rows, 20000).stdout, /^Memory stalls \(20000 MiB free\); stopping build\/test tree pid 9000210/m);
  // Stalls with RAM free and nothing to stop are reported, not raised as low RAM.
  const stallOnly = guard(rows.filter(([pid]) => pid === 9000100), 20000).stdout;
  assert.match(stallOnly, /^Memory stalls \(20000 MiB free\); no build\/test\/Codex tree to stop\.$/m);
  assert.doesNotMatch(stallOnly, /CRITICAL/);
  // Stalls with RAM free never stop an interactive Codex session (someone's terminal); a
  // headless Codex worker still goes, and a real shortfall still reaches the session.
  const interactive = rows.filter(([pid]) => pid === 9000100 || pid === 9000300)
  assert.match(guard(interactive, 20000).stdout, /^Memory stalls \(20000 MiB free\); no build\/test\/Codex tree to stop\.$/m);
  const worker = [...interactive, [9000600, 1, 300, 'node', 'node /usr/bin/codex exec do-a-task']]
  assert.match(guard(worker, 20000).stdout, /^Memory stalls \(20000 MiB free\); stopping Codex worker tree pid 9000600/m);
  assert.match(guard(interactive, 1000).stdout, /stopping interactive Codex tree pid 9000300/);
  mkdirSync(path.join(dir, 'gx-memory-guard'), { recursive: true });
  writeFileSync(path.join(dir, 'gx-memory-guard/last-stop'), `${Math.floor(Date.now() / 1000)}\n`);
  assert.equal(guard(rows, 20000).stdout, '');
  rmSync(path.join(dir, 'pressure'));
  // Thresholds scale with RAM: 3 GiB free on a 6 GiB host is healthy, not critical.
  assert.equal(guard(rows, 3000, 6000).stdout, '');
});

test('memory guard really stops a live job process at critical RAM', { skip: !linux }, async (t) => {
  const { log, guard } = guardHarness(t);
  // A real, disposable process stands in for a test runner; the stubbed ps names it.
  const child = spawn('sleep', ['300'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const exited = new Promise((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
  const rows = [
    [9000100, 1, 900, 'claude', 'claude'],
    [child.pid, 1, 2000, 'node', 'node --test'],
  ];
  const result = guard(rows, 1000, 0, []);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`stopping build/test tree pid ${child.pid} \\(2000 MiB\\)`));
  assert.ok(['SIGTERM', 'SIGKILL'].includes(await exited));
  assert.doesNotMatch(readFileSync(log, 'utf8'), /could not signal/);
});

test('memory guard stops a growing runaway process and logs it', { skip: !linux }, (t) => {
  const { guardLogTail } = require('../package/gitguardex/src/heavy');
  const { log, guard } = guardHarness(t);
  const base = [[9000100, 1, 900, 'claude', 'claude'], [9000600, 1, 12000, 'chrome', 'chrome --type=renderer']];
  const leak = (mib) => [...base, [9000500, 1, mib, 'node', 'node scripts/leak.test.mjs --secret=hunter2']];
  // First sighting only records a sample (live ticks; a dry run leaves samples alone); a steady process is never stopped.
  assert.doesNotMatch(guard(leak(9000), 6000, 32000, []).stdout, /RUNAWAY/);
  assert.doesNotMatch(guard(leak(9000), 6000, 32000, []).stdout, /RUNAWAY/);
  // Grown past a quarter of RAM by 200+ MiB in one tick while RAM is short: stopped.
  const grown = guard(leak(9500), 6000, 32000, []);
  assert.equal(grown.status, 0, grown.stderr);
  assert.match(grown.stdout, /^RUNAWAY: pid 9000500 node uses 9500 MiB \(\+500 MiB in one tick; limit 8000 MiB, 6000 MiB free\): node scripts\/leak\.test\.mjs$/m);
  const logged = guardLogTail(5, log).lines;
  assert.ok(logged.some((line) => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d RUNAWAY: pid 9000500 node uses 9500 MiB/.test(line)), logged.join('\n'));
  // The PID does not exist, so the guard reports that nothing was signalled instead of a stop.
  assert.match(logged.at(-1), /could not signal runaway pid 9000500/);
  // Logs carry the executable and script only, never arguments such as credentials.
  assert.doesNotMatch(readFileSync(log, 'utf8'), /hunter2/);
  // A large, growing process that is not a job (a dev server, an app) is never a runaway.
  const app = (mib) => [...base, [9000510, 1, mib, 'node', 'node server.js']];
  guard(app(9000), 6000, 32000, []);
  assert.doesNotMatch(guard(app(9800), 6000, 32000, []).stdout, /RUNAWAY/);
  // With RAM to spare, growth alone is not a reason to stop anything.
  guard(leak(9500), 20000, 32000, []);
  assert.doesNotMatch(guard(leak(10500), 20000, 32000, []).stdout, /RUNAWAY/);
  // Under pressure the largest processes are named in the journal.
  assert.match(guard(base, 4000, 32000).stdout, /^Top RAM: pid 9000600 12000 chrome chrome$/m);
  assert.deepEqual(guardLogTail(5, path.join(path.dirname(log), 'missing.log')).lines, []);
});

test('memory guard takes no action without a valid MemAvailable reading', { skip: !linux }, (t) => {
  const { dir, guard } = guardHarness(t);
  const rows = [[9000500, 1, 2000, 'node', 'node --test']];
  guard(rows, 1000); // writes ps.txt
  writeFileSync(path.join(dir, 'meminfo'), 'MemTotal: 32768000 kB\nMemAvailable: n/a\n');
  const result = spawnSync('bash', [path.join(root, 'package/gitguardex/src/heavy/memory-guard.sh'), '--dry-run'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
      XDG_RUNTIME_DIR: dir,
      GX_GUARD_LOG: path.join(dir, 'state/guard.log'),
      GX_GUARD_MEMINFO: path.join(dir, 'meminfo'),
      GX_GUARD_PRESSURE: path.join(dir, 'none'),
      GX_GUARD_CGROUP_MANAGER: path.join(dir, 'cg'),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no valid MemAvailable reading; no action/);
});

test('memory guard stops the largest queued scope that accepts SIGTERM', { skip: !linux }, (t) => {
  const { mkdirSync } = require('node:fs');
  const { dir, guard } = guardHarness(t);
  const scope = (unit, mib, description) => {
    const cgroup = path.join(dir, 'cg/app.slice/app-gxheavy.slice', unit);
    mkdirSync(cgroup, { recursive: true });
    writeFileSync(path.join(cgroup, 'memory.current'), `${mib * 1024 * 1024}\n`);
    writeFileSync(path.join(cgroup, 'memory.max'), `${6 * 1024 ** 3}\n`);
    writeFileSync(path.join(dir, `${unit}.desc`), `${description}\n`);
  };
  scope('run-big.scope', 5000, 'Some other transient unit');
  scope('run-a.scope', 3000, 'GitGuardex heavy job');
  scope('run-b.scope', 1000, 'GitGuardex heavy job');
  const calls = () => readFileSync(path.join(dir, 'systemctl.log'), 'utf8').trim().split('\n').filter((line) => !/ show /.test(line));

  // The largest labeled scope is chosen; an unrelated larger unit is ignored.
  assert.match(guard([], 1000).stdout, /run-a\.scope uses 3000 MiB/);

  // A scope that rejects SIGTERM is skipped for the next one, which alone is escalated.
  writeFileSync(path.join(dir, 'fail-term'), 'run-a.scope\n');
  writeFileSync(path.join(dir, 'active'), 'run-a.scope\nrun-b.scope\n');
  const live = guard([], 1000, 0, []);
  assert.equal(live.status, 0, live.stderr);
  assert.match(live.stdout, /SIGTERM failed for run-a\.scope; trying the next scope/);
  assert.match(readFileSync(path.join(dir, 'state/guard.log'), 'utf8'), /Memory guard: run-b\.scope accepted SIGTERM\./);
  assert.deepEqual(calls(), [
    '--user kill --kill-whom=all --signal=SIGTERM run-a.scope',
    '--user kill --kill-whom=all --signal=SIGTERM run-b.scope',
    '--user is-active --quiet run-b.scope',
    '--user kill --kill-whom=all --signal=SIGKILL run-b.scope',
  ]);

  // Once RAM has recovered, the stopped scope is not escalated to SIGKILL.
  rmSync(path.join(dir, 'systemctl.log'));
  rmSync(path.join(dir, 'fail-term'));
  writeFileSync(path.join(dir, 'meminfo'), 'MemTotal: 0 kB\nMemAvailable: 1000 kB\n');
  writeFileSync(path.join(dir, 'bin/sleep'), `#!/bin/sh\nprintf 'MemTotal: 0 kB\\nMemAvailable: %s kB\\n' ${20000 * 1024} > ${JSON.stringify(path.join(dir, 'meminfo'))}\n`);
  const recovered = guard([], 1000, 0, []);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.ok(!calls().some((line) => /SIGKILL/.test(line)), calls().join('\n'));
});
