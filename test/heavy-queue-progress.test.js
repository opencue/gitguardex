const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

// Not the queue settings of the machine the tests run on.
process.env.XDG_CONFIG_HOME = '/nonexistent';
process.env.GUARDEX_HEAVY_CPU_PRESSURE = '0';

const runner = path.join(__dirname, '..', 'package/gitguardex/src/heavy/run.py');
const linux = process.platform === 'linux';

function python(code, env = {}) {
  const clean = { ...process.env };
  for (const name of Object.keys(clean))
    if (/^(GUARDEX_HEAVY|GX_BUILD)_/.test(name)) delete clean[name];
  const prelude = `
import contextlib, os, runpy, sys, tempfile, time
from pathlib import Path
ns = runpy.run_path(sys.argv[1])
impl = ns["admit"].__globals__
host = impl["counters"]
# Plenty of swap, whatever this host has.
impl["counters"] = lambda path: {**host(path), **({"SwapFree": 64 * 1024 ** 2} if path == "/proc/meminfo" else {})}
gib = 1024 ** 3
def plan(available, active=0, **more):
    return {"availableBytes": int(available * gib), "reserveBytes": 4 * gib, "activeJobs": active, "maxJobs": 2,
            "estimatedJobBytes": 2 * gib, "defaultJobBytes": 2 * gib, "memoryHighBytes": 4 * gib,
            "admissibleJobs": 0, **more}
`;
  const result = spawnSync('python3', ['-c', prelude + code, runner], {
    encoding: 'utf8',
    env: { ...clean, ...env }
  });
  assert.equal(result.status, 0, result.stderr);
}

test(
  'a patient job starts alone with 1 GiB above the reserve, never next to another one',
  { skip: !linux },
  () => {
    python(`
with tempfile.TemporaryDirectory() as name:
    root = Path(name)
    state = {"available": 5.1}
    impl["snapshot"] = lambda active: plan(state["available"], active)
    assert ns["admit"](root, None, 59) is None, "not patient yet"
    state["available"] = 4.9
    assert ns["admit"](root, None, 600) is None, "the reserve stays"
    state["available"] = 5.1
    first = ns["admit"](root, None, 60)
    assert first and first[1:] == (4 * gib, True), "fits only when it starts small"
    assert ns["admit"](root, None, 600) is None, "alone"
    state["available"] = 7.9  # the first job may still take its full 2 GiB
    assert ns["admit"](root, None, 600) is None
    state["available"] = 8.1
    assert ns["admit"](root, None, 600)[2] is False
`);
  }
);

test('the missing RAM in the report follows the admission rule', { skip: !linux }, () => {
  python(`
low = plan(4.5)
assert ns["missing_bytes"](low) == 1.5 * gib
assert ns["missing_bytes"](low, 60) == 0.5 * gib
assert ns["missing_bytes"]({**low, "estimatedJobBytes": gib // 2}, 60) == 0, "a small job needs less, not more"
assert ns["waiting_reason"](low, None, 60) == {"reason": "memory", "missingBytes": gib // 2}
assert ns["refine"](plan(5.1), Path("/nonexistent"), None, 60)["admissibleJobs"] == 1
os.environ["GUARDEX_HEAVY_ADAPTIVE"] = "0"
assert ns["missing_bytes"](low, 60) == 1.5 * gib
assert ns["refine"](plan(5.1), Path("/nonexistent"), None, 60)["admissibleJobs"] == 0
`);
});

test(
  "a job's MemoryHigh follows free RAM between 1 GiB and its full limit",
  { skip: !linux },
  () => {
    python(`
limit = ns["spare_limit"]
high = 4 * gib
assert limit(plan(5.5, 1), 1 * gib, high) == 2.5 * gib
assert limit(plan(3.5, 1), 3 * gib, high) == 2.5 * gib, "shrinks below the reserve"
assert limit(plan(1, 1), 2 * gib, high) == gib, "floor"
assert limit(plan(20, 1), 2 * gib, high) == high, "ceiling"
assert limit(plan(6, 2), gib, high) == 2 * gib, "two jobs share the spare RAM"
assert limit(plan(1, 1), 0, gib // 2) == gib // 2, "small hosts keep their smaller limit"
`);
  }
);

test(
  'the limit is written while the job runs and a failure never reaches the job',
  { skip: !linux },
  () => {
    python(`
impl["FOLLOW_SECONDS"] = 0.01
impl["queue_dir"] = lambda: Path("/nonexistent")
state = {"available": 5}
impl["snapshot"] = lambda active: plan(state["available"], 1)
def until(check):
    end = time.monotonic() + 10
    while not check():
        assert time.monotonic() < end
        time.sleep(0.01)
with tempfile.TemporaryDirectory() as name:
    group = Path(name)
    (group / "memory.stat").write_text(f"anon {gib}\\nshmem 0\\nkernel 0\\n")
    (group / "memory.high").write_text("0" * 10)
    with ns["follow_limit"](group, 4 * gib):
        until(lambda: (group / "memory.high").read_text() == str(2 * gib))
        state["available"] = 6
        until(lambda: (group / "memory.high").read_text() == str(3 * gib))
    gone = group / "gone"
    with ns["follow_limit"](gone, 4 * gib):
        time.sleep(0.1)
    assert not gone.exists()
`);
  }
);

test('a lowered start limit keeps the full Node heap and the exit status', { skip: !linux }, () => {
  python(`
impl["queue_dir"] = lambda: Path("/nonexistent")
impl["snapshot"] = lambda active: plan(5.5, 1, cpuQuotaPercent=100)
calls, setup = [], []
def supervise(command, seconds, pass_fds, *, new_session):
    calls.append((command, os.environ["NODE_OPTIONS"]))
    if setup:
        setup.pop()()
        return 1, False  # systemd-run failed, the job itself never started
    os.write(pass_fds[1], b"1")
    return 42, False
impl["supervise"] = supervise
with tempfile.TemporaryDirectory() as name:
    limit = Path(name) / "memory.high"
    def started(status=42, small=False):
        calls.clear()
        assert ns["run_scope"](["true"], None, Path(name) / "x.slice", 4 * gib, 0, strict=True, small=small) == status
        return calls
    assert f"MemoryHigh={4 * gib}" in started()[0][0], "a limit nobody can raise again must not start low"
    assert started(ns["UNSAFE_START"], small=True) == [], "let in to start small: never with the full limit"
    limit.touch()
    for small in (True, False):
        (command, options), = started(small=small)
        assert f"MemoryHigh={3 * gib // 2}" in command, command
        assert "--max-old-space-size=4096" in options
    assert any(arg.startswith("--unit=run-") and arg.endswith(".scope") for arg in command), "the guard looks for run-*.scope"
    setup.append(limit.unlink)
    first, second = [command for command, _ in started()]
    assert f"MemoryHigh={3 * gib // 2}" in first and f"MemoryHigh={4 * gib}" in second, "asked again before a second try"
    limit.touch()
    setup.append(limit.unlink)
    assert len(started(ns["UNSAFE_START"], small=True)) == 1, "no second try at a low limit"
    limit.touch()
    os.environ["GUARDEX_HEAVY_ADAPTIVE"] = "0"
    assert f"MemoryHigh={4 * gib}" in started()[0][0]
    del os.environ["GUARDEX_HEAVY_ADAPTIVE"]
    impl["scope_cpu_quota"] = lambda: None
    def unreadable(_active):
        raise OSError
    impl["snapshot"] = unreadable
    assert f"MemoryHigh={gib}" in started()[0][0], "free RAM unknown: start at the floor"
`);
});

test(
  'swap room grows only while swap is free, and memory pushed to swap counts as used',
  { skip: !linux },
  () => {
    python(`
real, free = ns["counters"], {"SwapFree": 8 * 1024 ** 2}
impl["counters"] = lambda path: free if path == "/proc/meminfo" else real(path)
assert ns["memory_limits"](4 * gib)[1] == 4 * gib
free["SwapFree"] -= 1
assert not ns["adaptive"](4 * gib) and ns["adaptive"](4 * gib, True), "asked every time, unless the answer is given"
assert ns["memory_limits"](4 * gib)[1] == gib
assert not ns["adaptive"](4 * gib)
free["SwapFree"] = 0
for high in (gib, 4 * gib):
    for ceiling in (None, 64 * gib):
        if ceiling:
            os.environ["GUARDEX_HEAVY_SWAP_MAX_BYTES"] = str(ceiling)
        assert not ns["adaptive"](high), "no free swap, whatever the ceiling says"
        os.environ.pop("GUARDEX_HEAVY_SWAP_MAX_BYTES", None)
free["SwapFree"] = 8 * 1024 ** 2
os.environ["GUARDEX_HEAVY_SWAP_MAX_BYTES"] = "0"
assert ns["memory_limits"](4 * gib)[1] == 0
with tempfile.TemporaryDirectory() as name:
    impl["current_group"] = lambda: Path(name)
    (Path(name) / "memory.stat").write_text("anon 100\\nkernel 10\\n")
    assert ns["read_scope_working"]() == 110
    (Path(name) / "memory.swap.current").write_text("50\\n")
    assert ns["read_scope_working"]() == 160
`);
  }
);

test('a job only starts small when its limit can be raised later', { skip: !linux }, () => {
  python(`
with tempfile.TemporaryDirectory() as name:
    parent = Path(name)
    impl["queue_dir"] = lambda: parent / "queue"
    impl["worker_slice"] = lambda: parent / "app-gxheavy.slice"
    impl["snapshot"] = lambda active: plan(5.1, active)
    impl["execute"] = lambda *a, **k: 0
    impl["QUEUE_PATIENCE"] = 1e-6
    impl["load_holds"] = lambda *a: []
    os.environ.update(GUARDEX_HEAVY_REQUIRE_SCOPE="1", GUARDEX_HEAVY_WAIT_SECONDS="0")
    assert ns["run"](["true"]) == 75, "memory.high is not writable: the full rule applies"
    (parent / "memory.high").touch()
    assert ns["run"](["true"]) == 0
`);
});

test('a waiting job sees swap and a writable limit come and go', { skip: !linux }, () => {
  python(`
roomy, short = 64 * 1024 ** 2, 0
real, free = ns["counters"], {"SwapFree": roomy}
state = {"available": 5.1}
impl["counters"] = lambda path: free if path == "/proc/meminfo" else real(path)
impl["snapshot"] = lambda active: plan(state["available"], active)
impl["QUEUE_PATIENCE"] = 1e-6
impl["load_holds"] = lambda *a: []
os.environ.update(GUARDEX_HEAVY_REQUIRE_SCOPE="1", GUARDEX_HEAVY_WAIT_SECONDS="60")
with tempfile.TemporaryDirectory() as name:
    parent = Path(name)
    limit = parent / "memory.high"
    impl["queue_dir"] = lambda: parent / "queue"
    impl["worker_slice"] = lambda: parent / "app-gxheavy.slice"
    launched, pause = [], time.sleep
    setup = []
    def supervise(command, seconds, pass_fds, *, new_session):
        if setup:
            setup.pop()()
            return 1, False  # systemd-run failed, the job itself never started
        launched.append(f"MemoryHigh={4 * gib}" not in command)  # started small?
        os.write(pass_fds[1], b"1")
        os.close(pass_fds[0])  # frees the slot, like a finished job
        return 0, False
    impl["supervise"] = supervise
    def attempts(*steps):
        """Run one job; each step changes the machine while it waits. Returns how often it waited."""
        os.environ.pop("GUARDEX_HEAVY_ACTIVE", None)
        left = list(steps)
        # Only the one-second wait in line is a step; locked_slots() takes shorter breaks.
        impl["time"].sleep = lambda seconds: left.pop(0)() if seconds == 1 else pause(seconds)
        assert ns["run"](["true"]) == 0
        return len(steps) - len(left)
    def swap(value, available):
        free["SwapFree"] = value
        state["available"] = available
    assert attempts(limit.touch) == 1 and launched.pop(), "the limit became writable"
    swap(short, 5.1)
    assert attempts(lambda: swap(roomy, 5.1)) == 1 and launched.pop(), "swap became free"
    swap(roomy, 4.5)
    assert attempts(lambda: swap(short, 5.1), lambda: swap(short, 20)) == 2 and not launched.pop(), "swap ran out"
    swap(roomy, 4.5)
    def lost():
        limit.unlink()
        swap(roomy, 5.1)
    assert attempts(lost, lambda: swap(roomy, 20)) == 2 and not launched.pop(), "the limit is no longer writable"
    limit.touch()
    swap(roomy, 5.1)
    admit = ns["admit"]
    def after(change):
        def wrapped(*args):
            try:
                return admit(*args)
            finally:
                change()
        return wrapped
    def refused(why):
        """The job may only start small, and that stops being safe after it got its slot."""
        os.environ.pop("GUARDEX_HEAVY_ACTIVE", None)
        impl["time"].sleep = pause
        assert ns["run"](["true"]) == 75 and not launched, why
        assert "GUARDEX_HEAVY_ACTIVE" not in os.environ
        assert not any(busy for _, busy in ns["locked_slots"](parent / "queue")), "the slot is free again"
        assert ns["earlier_wait"](parent / "queue", ns["wait_note"](parent / "queue", ["true"])), "it is still in line"
        limit.touch()
        swap(roomy, 5.1)
    impl["admit"] = after(lambda: swap(short, 5.1))
    refused("swap ran out after admission")
    impl["admit"] = after(lambda: limit.unlink(missing_ok=True))
    refused("the limit got stuck after admission")
    impl["admit"] = admit
    setup.append(limit.unlink)
    refused("the limit got stuck between two launch attempts")
    setup.append(lambda: swap(short, 5.1))
    refused("swap ran out between two launch attempts")
    note = ns["wait_note"](parent / "queue", ["true"])
    note.unlink()
    old = time.monotonic_ns() - 300 * 10**9
    ns["remember_wait"](note, None, {"arrival": old, "waited": 300, "held": 0, "blocker": None, "blocked": 0})
    setup.append(limit.unlink)
    refused("a job with a place from an earlier attempt")
    kept = ns["load_wait"](note.read_text())
    assert kept["arrival"] > old + 299 * 10**9 and kept["waited"] < 300, "spent waiting time does not come back"
    slot, _, small = ns["admit"](parent / "queue", None, 600)
    os.close(slot)
    assert small
    swap(short, 5.1)
    assert ns["admit"](parent / "queue", None, 600) is None, "admission itself asks for free swap every time"
    swap(roomy, 5.1)
    assert attempts() == 0 and launched.pop(), "safe again: the same command starts small"
    swap(roomy, 20)
    setup.append(limit.unlink)
    assert attempts() == 0 and not launched.pop(), "a job that fits in full starts whatever happens to the limit"
    limit.touch()
    swap(roomy, 20)
    assert attempts() == 0 and not launched.pop(), "a job that fits in full starts in full, without another round"
    os.environ["GUARDEX_HEAVY_ADAPTIVE"] = "0"
    limit.touch()
    swap(roomy, 20)
    assert attempts() == 0 and not launched.pop(), "switched off"
    del os.environ["GUARDEX_HEAVY_ADAPTIVE"]
`);
});

test('gx queue reads swap and the writable limit again on every look', { skip: !linux }, () => {
  python(`
import io, json
os.environ["GUARDEX_HEAVY_REQUIRE_SCOPE"] = "1"
real, free = ns["counters"], {}
impl["counters"] = lambda path: free if path == "/proc/meminfo" else real(path)
impl["snapshot"] = lambda active: plan(4.5, active)
with tempfile.TemporaryDirectory() as name:
    parent = Path(name)
    directory, limit = parent / "queue", parent / "app.slice" / "memory.high"
    directory.mkdir(mode=0o700)
    limit.parent.mkdir()
    impl["queue_dir"] = lambda: directory
    impl["user_manager_group"] = lambda: parent
    waiter = {"pid": 7, "directory": name, "command": ["true"], "kind": "waiter"}
    impl["heavy_process"] = lambda pid: waiter if pid == 7 else None
    (directory / f"ticket-{time.monotonic_ns() - 90 * 10**9:020d}-7").touch(mode=0o600)
    def missing(swap, writable):
        free["SwapFree"] = swap * 1024 ** 2
        limit.touch() if writable else limit.unlink(missing_ok=True)
        with contextlib.redirect_stdout(io.StringIO()) as out:
            ns["queue"]()
        job, = json.loads(out.getvalue())["waiting"]
        assert job["reason"] == "memory"
        return job["missingBytes"] / gib
    assert missing(64, True) == 0.5, "may start small"
    assert missing(0, True) == 1.5, "swap ran out"
    assert missing(64, True) == 0.5
    assert missing(64, False) == 1.5, "the limit is stuck"
`);
});

test('a busy processor keeps a second job out, and the first one only for a minute', { skip: !linux }, () => {
  python(`
real, pressure = impl["read"], {"avg60": 0}
def read(path):
    if path != "/proc/pressure/cpu":
        return real(path)
    return f"some avg10=99.00 avg60={pressure['avg60']:.2f} avg300=99.00 total=1\\nfull avg10=0.00 avg60=99.00 avg300=0.00 total=0\\n"
impl["read"] = read
os.environ.pop("GUARDEX_HEAVY_CPU_PRESSURE", None)
cpu_busy = ns["cpu_busy"]
for value, busy in ((40, False), (40.01, True)):
    pressure["avg60"] = value
    assert ns["cpu_busy"]() is busy, value
os.environ["GUARDEX_HEAVY_CPU_PRESSURE"] = "0"
assert not ns["cpu_busy"](), "switched off"
del os.environ["GUARDEX_HEAVY_CPU_PRESSURE"]
impl["read"] = lambda path: ""
assert not ns["cpu_busy"](), "a kernel without pressure figures"
state = {"busy": True}
impl["cpu_busy"] = lambda: state["busy"]
impl["snapshot"] = lambda active: plan(20, active, admissibleJobs=2 - active)
with tempfile.TemporaryDirectory() as name:
    root = Path(name)
    assert ns["admit"](root, None, 0, 0, 59) is None
    first = ns["admit"](root, None, 0, 0, 60)
    assert first, "the line always moves"
    assert ns["admit"](root, None, 0, 0, 6000) is None, "never a second one"
    state["busy"] = False
    assert ns["admit"](root, None, 0, 0, 0), "calm again"
with tempfile.TemporaryDirectory() as name:
    state["busy"] = True
    impl["queue_dir"] = lambda: Path(name) / "queue"
    impl["worker_slice"] = lambda: Path(name) / "app-gxheavy.slice"
    impl["execute"] = lambda *a, **k: 0
    impl["load_holds"] = lambda *a: []
    os.environ["GUARDEX_HEAVY_WAIT_SECONDS"] = "0"
    assert ns["run"](["true"]) == 75, "run() waits for the processor"
    impl["QUEUE_PATIENCE"] = 1e-6
    assert ns["run"](["true"]) == 0, "run() counts the time in line"
impl["cpu_busy"] = ns["cpu_busy"] = cpu_busy
for value in ("", "abc", "101", "-1"):
    os.environ["GUARDEX_HEAVY_CPU_PRESSURE"] = value
    try:
        ns["cpu_busy"]()
    except ValueError:
        continue
    raise AssertionError(value)
`);
});

test('the settings file of the machine counts for every gx, after the environment', { skip: !linux }, () => {
  const config = mkdtempSync(path.join(tmpdir(), 'gx-heavy-settings-'));
  const clean = { ...process.env, XDG_CONFIG_HOME: config };
  for (const name of Object.keys(clean)) if (/^(GUARDEX_HEAVY|GX_BUILD)_/.test(name)) delete clean[name];
  const profile = (env = {}) => {
    const result = spawnSync('python3', [runner, 'profile'], { encoding: 'utf8', env: { ...clean, ...env } });
    assert.equal(result.status, 0, result.stderr);
    return { ...JSON.parse(result.stdout), stderr: result.stderr };
  };
  try {
    const before = profile();
    assert.equal(before.stderr, '');
    mkdirSync(path.join(config, 'gitguardex'));
    writeFileSync(
      path.join(config, 'gitguardex', 'heavy.env'),
      '# this machine\n\nGX_BUILD_GUARD_AVAILABLE_MIB=123\nGUARDEX_HEAVY_MAX_JOBS=1\n' +
        'GUARDEX_HEAVY_REQUIRE_SCOPE=1\nPATH=/nowhere\nGUARDEX_HEAVY_ACTIVE=1\nGUARDEX_HEAVY_MAX_JOBS=1\0\n'
    );
    const after = profile();
    assert.notEqual(after.reserveBytes, before.reserveBytes);
    assert.equal(after.maxJobs, 1);
    assert.equal(after.scopeRequired, true);
    assert.match(after.stderr, /Ignoring line 6 of /);
    assert.match(after.stderr, /Ignoring line 7 of /);
    assert.match(after.stderr, /Ignoring line 8 of /);
    assert.doesNotMatch(after.stderr, /nowhere/);
    assert.equal(profile({ GUARDEX_HEAVY_REQUIRE_SCOPE: '0' }).scopeRequired, false, 'the environment goes first');
    // A relative directory would be looked up in the repository the command runs in.
    // So would a relative home: then the account's own one counts.
    // Some python3 shims resolve through $HOME, so call the real interpreter.
    const python3 = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
    mkdirSync(path.join(config, '.config'));
    renameSync(path.join(config, 'gitguardex'), path.join(config, '.config', 'gitguardex'));
    const account = path.join(config, 'account', '.config', 'gitguardex');
    mkdirSync(account, { recursive: true });
    writeFileSync(path.join(account, 'heavy.env'), 'GX_BUILD_GUARD_AVAILABLE_MIB=321\n');
    const code = `import os, pwd, runpy, sys, types
account = sys.argv[1]  # before argv moves on
pwd.getpwuid = lambda uid: types.SimpleNamespace(pw_dir=account)
sys.argv = sys.argv[2:]
runpy.run_path(sys.argv[0], run_name="__main__")`;
    // The reserve, not the number of jobs: a small machine caps that one.
    for (const [env, reserve] of [
      [{ XDG_CONFIG_HOME: '.config', HOME: '/nonexistent' }, before.reserveBytes],
      [{ XDG_CONFIG_HOME: '', HOME: '.' }, profile({ GX_BUILD_GUARD_AVAILABLE_MIB: '321' }).reserveBytes]
    ]) {
      const relative = spawnSync(
        python3.stdout.trim(),
        ['-c', code, path.join(config, 'account'), runner, 'profile'],
        { encoding: 'utf8', cwd: config, env: { ...clean, ...env } }
      );
      assert.equal(relative.status, 0, relative.stderr);
      assert.equal(relative.stderr, '');
      const { reserveBytes, scopeRequired } = JSON.parse(relative.stdout);
      assert.deepEqual({ reserveBytes, scopeRequired }, { reserveBytes: reserve, scopeRequired: false });
    }
  } finally {
    rmSync(config, { recursive: true, force: true });
  }
});

test('a waiting job notes itself why it has not started, and gx queue shows that', { skip: !linux }, () => {
  python(`
import io, json
free, busy = {"gib": 20}, {"now": True}
impl["cpu_busy"] = lambda: busy["now"]
impl["snapshot"] = lambda active: plan(free["gib"], active)
with tempfile.TemporaryDirectory() as name:
    directory = Path(name) / "queue"
    directory.mkdir(mode=0o700)
    impl["queue_dir"] = lambda: directory
    waiter = {"pid": os.getpid(), "directory": name, "command": ["true"], "kind": "waiter"}
    impl["heavy_process"] = lambda pid: waiter if pid == os.getpid() else None
    def shown():
        with contextlib.redirect_stdout(io.StringIO()) as out:
            ns["queue"]()
        job, = json.loads(out.getvalue())["waiting"]
        assert job["estimatedBytes"] > 0, job
        return job["reason"], job.get("missingBytes", 0) / gib
    fd, ticket = ns["take_ticket"](directory)
    assert shown() == ("new", 0)
    assert ns["admit"](directory, None, 0, 0, 5, fd) is None
    busy["now"] = False  # whoever looks may see it differently: the job decides
    assert shown() == ("cpu", 0)
    # Beside a priority task (only for a job of known size) the RAM kept for that task counts too.
    learned, impl["learned_job_bytes"] = ns["learned_job_bytes"], lambda *a: gib
    assert ns["admit"](directory, None, 0, 18 * gib, 5, fd) is None
    reason, missing = shown()
    assert reason == "memory" and missing > 0, (reason, missing)
    with contextlib.redirect_stderr(io.StringIO()) as said:
        ns["report_timeout"](directory, None, 0, 18 * gib, 5)
    assert f"needs {missing:.1f} GiB more" in said.getvalue(), said.getvalue()
    impl["learned_job_bytes"] = learned
    for junk in ("", "{", "[]", '{"reason": "x"}', '{"reason": "cpu"}', '{"reason": "cpu", "estimatedBytes": "1"}',
                 '{"reason": "memory", "estimatedBytes": 1}'):
        (directory / ticket).write_text(junk)
        assert shown() == ("starting", 0), junk  # as with an older gx
    (directory / ticket).write_text('{"reason": "cpu", "estimatedBytes": 1, "pid": 1, "command": ["other"]}')
    with contextlib.redirect_stdout(io.StringIO()) as out:
        ns["queue"]()
    job, = json.loads(out.getvalue())["waiting"]
    assert (job["reason"], job["pid"], job["command"]) == ("cpu", os.getpid(), ["true"]), job
    ns["drop_ticket"](directory, (fd, ticket))
`);
});
