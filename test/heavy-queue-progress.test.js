const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

const runner = path.join(__dirname, '..', 'package/gitguardex/src/heavy/run.py');
const linux = process.platform === 'linux';

function python(code, env = {}) {
  const clean = { ...process.env };
  for (const name of Object.keys(clean))
    if (/^(GUARDEX_HEAVY|GX_BUILD)_/.test(name)) delete clean[name];
  const prelude = `
import contextlib, fcntl, os, runpy, sys, tempfile, time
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
    assert started(ns["REQUEUE"], small=True) == [], "let in to start small: never with the full limit"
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
    assert len(started(ns["REQUEUE"], small=True)) == 1, "no second try at a low limit"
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
assert ns["adaptive"](4 * gib), "one answer until the next look"
ns["swap_roomy"].cache_clear()
assert ns["memory_limits"](4 * gib)[1] == gib
assert not ns["adaptive"](4 * gib)
free["SwapFree"] = 0
for high in (gib, 4 * gib):
    for ceiling in (None, 64 * gib):
        if ceiling:
            os.environ["GUARDEX_HEAVY_SWAP_MAX_BYTES"] = str(ceiling)
        ns["swap_roomy"].cache_clear()
        assert not ns["adaptive"](high), "no free swap, whatever the ceiling says"
        os.environ.pop("GUARDEX_HEAVY_SWAP_MAX_BYTES", None)
free["SwapFree"] = 8 * 1024 ** 2
ns["swap_roomy"].cache_clear()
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
        assert ("GUARDEX_HEAVY_ARRIVAL" in os.environ) == (f"MemoryHigh={4 * gib}" not in command)
        if setup:
            setup.pop()()
            return 1, False  # systemd-run failed, the job itself never started
        launched.append(f"MemoryHigh={4 * gib}" not in command)  # started small?
        os.write(pass_fds[1], b"1")
        os.close(pass_fds[0])  # frees the slot, like a finished job
        if "GUARDEX_HEAVY_ARRIVAL" in os.environ:
            ns["spend_wait"](ns["wait_note"](parent / "queue", ["true"]), int(os.environ["GUARDEX_HEAVY_ARRIVAL"]))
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
    impl["admit"] = after(lambda: swap(short, 5.1))
    assert attempts(lambda: swap(roomy, 20)) == 1 and not launched.pop(), "swap ran out after admission: wait for the full need"
    swap(roomy, 5.1)
    impl["admit"] = after(lambda: limit.unlink(missing_ok=True))
    assert attempts(lambda: swap(roomy, 20)) == 1 and not launched.pop(), "a stuck limit: wait for the full need"
    impl["admit"] = admit
    limit.touch()
    swap(roomy, 5.1)
    setup.append(limit.unlink)
    def room():
        assert not any(busy for _, busy in ns["locked_slots"](parent / "queue")), "the slot was given back"
        assert "GUARDEX_HEAVY_ACTIVE" not in os.environ
        swap(roomy, 20)
    remember, in_line = ns["remember_wait"], []
    def remember_wait(*args):
        in_line.append(len(list((parent / "queue").glob("ticket-*"))))
        return remember(*args)
    impl["remember_wait"] = remember_wait
    assert attempts(room) == 1 and not launched.pop(), "stuck during setup: back in line, then in full"
    impl["remember_wait"] = remember
    assert in_line == [1] and not list((parent / "queue").glob("ticket-*")), "in line again before the slot is free"
    limit.touch()
    swap(roomy, 5.1)
    setup.extend([limit.unlink] * 3)
    assert attempts(*[limit.touch] * 3) == 3 and launched.pop(), "the limit works again: small after all"
    setup.append(lambda: swap(short, 5.1))
    assert attempts(room) == 1 and not launched.pop(), "swap ran out between two launch attempts"
    swap(roomy, 5.1)
    setup.append(limit.unlink)
    os.environ["GUARDEX_HEAVY_WAIT_SECONDS"] = "0"
    os.environ.pop("GUARDEX_HEAVY_ACTIVE", None)
    assert ns["run"](["true"]) == 75 and not launched, "the first deadline still counts"
    assert not any(busy for _, busy in ns["locked_slots"](parent / "queue"))
    limit.touch()
    setup.append(limit.unlink)
    os.environ["GUARDEX_HEAVY_WAIT_SECONDS"] = "1"
    class Clock:
        """Time passes only while the job sleeps."""
        now = 1000.0
        def __getattr__(self, name):
            return getattr(time, name)
        def monotonic(self):
            return self.now
        def sleep(self, seconds):
            self.now += seconds
            if seconds > 0.5:  # not the short breaks of locked_slots()
                swap(roomy, 20)
                if taken:
                    ns["spend_wait"](note, arrival)
    impl["time"] = Clock()
    note = ns["wait_note"](parent / "queue", ["true"])
    arrival = time.monotonic_ns() - 300 * 10**9
    reported = []
    impl["report_wait"] = lambda waited, skip_after: reported.append(round(waited, 3))
    def last_second(*more):
        note.unlink(missing_ok=True)
        ns["remember_wait"](note, None, {"arrival": arrival, "waited": 300, "held": 100, "blocker": None, "blocked": 0})
        swap(roomy, 5.1)
        limit.touch()
        setup[:] = [lambda: [change() for change in (limit.unlink, *more)]]
        os.environ.pop("GUARDEX_HEAVY_ACTIVE", None)
        assert ns["run"](["true"]) == 75 and not launched, "room in the last second comes too late"
        assert state["available"] == 20
        return ns["load_wait"](note.read_text())
    taken = False
    kept = last_second()
    assert (kept["arrival"], kept["held"]) == (arrival, 100), "a requeued job keeps its place"
    assert reported.pop() == round(kept["waited"], 3) == 301, "earlier attempts and the last pause both count"
    taken = True  # another attempt of the same job starts during the pause
    kept = last_second()
    assert kept["arrival"] > arrival and kept["held"] == 0 and round(reported.pop()) == 1, "a place is used only once"
    taken = False  # it starts even earlier, while this one is being set up
    kept = last_second(lambda: ns["spend_wait"](note, arrival))
    assert kept["arrival"] > arrival and kept["held"] == 0 and round(reported.pop()) == 1, "a place is used only once"
    impl["time"] = time
    os.environ["GUARDEX_HEAVY_WAIT_SECONDS"] = "60"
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

test('a started job spends its own place in line, never that of a later attempt, and a late slot is given back', { skip: !linux }, () => {
  python(`
os.environ["GUARDEX_HEAVY_WAIT_SECONDS"] = "60"
impl["load_holds"] = lambda *a: []
impl["snapshot"] = lambda active: plan(20, active, admissibleJobs=2 - active)
with tempfile.TemporaryDirectory() as name:
    directory = Path(name) / "queue"
    directory.mkdir(mode=0o700)
    impl["queue_dir"] = lambda: directory
    note = ns["wait_note"](directory, ["true"])
    impl["note_scope"] = lambda fd: None
    impl["execute"] = lambda *a, **k: 0
    def left(saved, started):
        """What a job that arrived at 'started' leaves of a note that says 'saved'."""
        note.unlink(missing_ok=True)
        ns["remember_wait"](note, None, {"arrival": saved, "waited": 9, "held": 0, "blocker": None, "blocked": 0})
        os.environ.pop("GUARDEX_HEAVY_ARRIVAL", None)
        if started:
            os.environ["GUARDEX_HEAVY_ARRIVAL"] = str(started)
        reader, writer = os.pipe()
        assert ns["main"](["scoped", str(writer), "", "0", "true"]) == 0
        assert os.read(reader, 1) and "GUARDEX_HEAVY_ARRIVAL" not in os.environ
        return ns["load_wait"](note.read_text())
    assert left(100, 100) is None, "its own place is spent"
    assert left(200, 100)["waited"] == 9, "a later attempt keeps its place"
    assert left(100, 200)["waited"] == 9, "and so does an earlier one"
    assert left(100, None)["waited"] == 9, "a full start spent its place before the scope"
    assert left(100, "junk")["waited"] == 9, "a value from outside does not stop the job"
    with open(note) as frozen:
        fcntl.flock(frozen, fcntl.LOCK_EX)
        begin = time.monotonic()
        ns["spend_wait"](note, 100)
        assert time.monotonic() - begin < 5, "a writer that stands still does not hold the slot"
    assert ns["load_wait"](note.read_text())
    note.unlink()
    impl["worker_slice"] = lambda: None
    late = {"deadline": time.monotonic() - 1, "requeued": True}
    assert ns["wait_and_run"](["true"], None, late) == 75, "its deadline passed on the way back to a slot"
    assert not any(busy for _, busy in ns["locked_slots"](directory))
    assert note.exists(), "it keeps its place for the next attempt"
    assert ns["load_wait"](note.read_text())
    def execute(*args, **more):
        assert "GUARDEX_HEAVY_ARRIVAL" not in os.environ, "a full start ignores a value from outside"
        raise OSError("setup failed")
    impl["execute"] = execute
    os.environ["GUARDEX_HEAVY_ARRIVAL"] = "junk"
    try:
        ns["wait_and_run"](["true"], None, {})
    except OSError as error:
        assert str(error) == "setup failed"
    else:
        raise AssertionError("the error is passed on")
    assert "GUARDEX_HEAVY_ACTIVE" not in os.environ
    assert not any(busy for _, busy in ns["locked_slots"](directory)), "the slot is free again"
    assert not ns["load_wait"](note.read_text()), "a full start spends its place"
`);
});
