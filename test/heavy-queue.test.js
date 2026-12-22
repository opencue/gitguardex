const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

// Not the queue settings or the processor load of the machine the tests run on.
process.env.XDG_CONFIG_HOME = '/nonexistent';
process.env.GUARDEX_HEAVY_CPU_PRESSURE = '0';

const root = path.join(__dirname, '..');
const runner = path.join(root, 'package/gitguardex/src/heavy/run.py');
const linux = process.platform === 'linux' && spawnSync('python3', ['--version']).status === 0;

function python(t, body) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'gx-queue-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const prelude = `
import json, os, runpy, sys, time
from pathlib import Path
ns = runpy.run_path(sys.argv[1])
impl = ns["run"].__globals__
root = Path(sys.argv[2])
gib = impl["GIB"]
`;
  const result = spawnSync('python3', ['-c', prelude + body, runner, cwd], {
    encoding: 'utf8',
    timeout: 20000
  });
  assert.equal(result.status, 0, result.stderr);
}

test(
  'an impatient older waiter goes first; young and dead ones hold nobody back',
  { skip: !linux },
  (t) => {
    python(
      t,
      `
def ticket(age):
    real = time.monotonic_ns
    impl["time"].monotonic_ns = lambda: real() - int(age * 10**9)
    try:
        return ns["take_ticket"](root)
    finally:
        impl["time"].monotonic_ns = real
old, young, mine = ticket(90), ticket(30), ticket(0)
first = ns["first_in_line"]
assert first(root, mine[1]) == old[1]
assert first(root, young[1]) == old[1]
assert first(root, old[1]) is None, "the oldest may try"
ns["drop_ticket"](root, old)
assert first(root, mine[1]) is None, "a 30 s old waiter only races"
dead = ticket(100)
os.close(dead[0])  # what the kernel does when the waiter dies
assert first(root, mine[1]) is None
assert not (root / dead[1]).exists(), "stale ticket is cleared"
os.symlink("/etc/passwd", root / ("ticket-" + "0" * 20 + "-1"))
assert first(root, mine[1]) is None, "a planted symlink is ignored"
`
    );
  }
);

test(
  'a first-in-line job that cannot start stops blocking after a while',
  { skip: !linux },
  (t) => {
    python(
      t,
      `
impl["queue_dir"] = lambda: root / "slots"
impl["worker_slice"] = lambda: None
impl["QUEUE_PATIENCE"] = 0
impl["QUEUE_MAX_BLOCK"] = 1
impl["execute"] = lambda *a, **k: 0
impl["snapshot"] = lambda active: {"availableBytes": 8 * gib, "reserveBytes": gib, "maxJobs": 1, "activeJobs": active,
    "estimatedJobBytes": gib, "defaultJobBytes": gib, "memoryHighBytes": gib, "admissibleJobs": 1 - active}
os.environ.pop("GUARDEX_HEAVY_ACTIVE", None); os.environ.pop("GUARDEX_HEAVY_REQUIRE_SCOPE", None)
os.environ["GUARDEX_HEAVY_QUEUE"] = "1"
ns["check_directory"](root / "slots", create=True)
stuck = ns["take_ticket"](root / "slots")
os.environ["GUARDEX_HEAVY_WAIT_SECONDS"] = "0"
assert ns["run"](["true"]) == 75, "waits behind the older job"
os.environ["GUARDEX_HEAVY_WAIT_SECONDS"] = "15"
started = time.monotonic()
assert ns["run"](["true"]) == 0
assert time.monotonic() - started >= 1
tickets = lambda: [n for n in os.listdir(root / "slots") if "ticket" in n]
assert tickets() == [stuck[1]], tickets()
impl["QUEUE_MAX_BLOCK"] = 60
os.environ.pop("GUARDEX_HEAVY_ACTIVE")  # set by the successful run above
pid = os.fork()
if pid == 0:
    ns["run"](["true"])
    os._exit(1)
deadline = time.monotonic() + 10
while len(tickets()) < 2 and time.monotonic() < deadline:
    time.sleep(0.02)
assert len(tickets()) == 2
os.kill(pid, 15)
os.waitpid(pid, 0)
assert tickets() == [stuck[1]], "a stopped waiter leaves the line"
`
    );
  }
);

test(
  'a job gives way to its repository priority marks before it takes a slot',
  { skip: !linux },
  (t) => {
    python(
      t,
      `
import subprocess
repo = root / "repo"
repo.mkdir()
subprocess.run(["git", "init", "-q", str(repo)], check=True)
os.chdir(repo)
assert ns["load_holds"]() == []
for value in (f"{root}/marks/release 20", f"{root}/marks/browser-* 10", "relative/* 5"):
    subprocess.run(["git", "config", "--add", "guardex.heavyHold", value], check=True)
holds = ns["load_holds"]()
assert holds == [(f"{root}/marks/release", 1200), (f"{root}/marks/browser-*", 600)], holds
marks = root / "marks"
marks.mkdir()
task = subprocess.Popen(["sleep", "30"])
now = int(time.time() * 1000)
active = lambda own=(): ns["active_hold"](holds, set(own))
mark = marks / "browser-1"
assert active() is None
mark.write_text(f"{task.pid}:{now}")
assert active() == str(mark)
assert active([task.pid]) is None, "work inside the priority task does not wait for it"
assert os.getpid() in ns["ancestors"]() and os.getppid() in ns["ancestors"]()
mark.write_text(f"{task.pid}:{now - 601_000}")
assert active() is None, "an old mark expires"
mark.write_text(f"{task.pid}:{now - 60_000}")
assert active() is None, "a process younger than the mark only reuses the pid"
mark.write_text("garbage")
assert active() is None
mark.write_text(f"{task.pid}:{now}:shared")
assert active() == str(mark), "a shared mark holds too"
assert ns["active_hold"](holds, set(), small=True) is None, "but a small job looks past it"

impl["queue_dir"] = lambda: root / "slots"
impl["worker_slice"] = lambda: None
impl["execute"] = lambda command, seconds, scope, high, fd, **k: os.close(fd) or 0  # frees the slot, like a finished job
impl["snapshot"] = lambda active: {"availableBytes": 8 * gib, "reserveBytes": gib, "maxJobs": 2, "activeJobs": active,
    "estimatedJobBytes": gib, "defaultJobBytes": gib, "memoryHighBytes": gib, "admissibleJobs": 1 - active}
for name in ("GUARDEX_HEAVY_ACTIVE", "GUARDEX_HEAVY_REQUIRE_SCOPE"):
    os.environ.pop(name, None)
os.environ["GUARDEX_HEAVY_QUEUE"] = "1"
os.environ["GUARDEX_HEAVY_WAIT_SECONDS"] = "1"
mark.write_text(f"{task.pid}:{now}")
assert ns["run"](["true"]) == 75, "held"
left = os.listdir(root / "slots")
assert not [n for n in left if "ticket" in n or n.startswith("slot")], "a held job takes no slot and blocks nobody"
os.environ["GUARDEX_HEAVY_WAIT_SECONDS"] = "0"  # one look per run is enough here
mark.write_text(f"{task.pid}:{now}:shared")
key = ns["job_key"](["true"])
assert ns["run"](["true"]) == 75, "a job of unknown size waits for a shared mark"
ns["record_peak"](root / "slots", key, 2 * gib)
assert ns["run"](["true"]) == 75, "a big job too"
(root / "slots" / "peaks.json").unlink()
ns["record_peak"](root / "slots", key, gib // 2)
assert ns["run"](["true"]) == 0, "a small job runs beside it"
os.environ.pop("GUARDEX_HEAVY_ACTIVE")
roomy = impl["snapshot"]
impl["snapshot"] = lambda active: {**roomy(active), "availableBytes": 2 * gib}
assert ns["run"](["true"]) == 75, "unless it would take the memory the priority task needs"
impl["snapshot"] = roomy
both = marks / "browser-2"
both.write_text(f"{task.pid}:{now}")
mark.write_text(f"{task.pid}:{now}:shared")
assert ns["run"](["true"]) == 75, "an exclusive mark next to a shared one still holds"
both.unlink()
mark.write_text(f"{task.pid}:{now}")
assert ns["run"](["true"]) == 75, "a mark without :shared holds back small jobs as well"
(root / "slots" / "peaks.json").unlink()
for waited in (root / "slots").glob("wait-*"):
    waited.unlink()
os.environ["GUARDEX_HEAVY_WAIT_SECONDS"] = "1"
impl["QUEUE_MAX_HOLD"] = 4
attempts = 0
while ns["run"](["true"]) == 75:
    attempts += 1
    assert attempts < 10, "short retries add up to the limit instead of starting over"
assert attempts >= 3, attempts
os.environ.pop("GUARDEX_HEAVY_ACTIVE")
assert ns["run"](["true"]) == 75, "once the job ran, its next run gives way again"
impl["QUEUE_MAX_HOLD"] = 1
os.environ["GUARDEX_HEAVY_WAIT_SECONDS"] = "15"
assert ns["run"](["true"]) == 0, "endless marks stop holding a job back"
os.environ.pop("GUARDEX_HEAVY_ACTIVE")
impl["QUEUE_MAX_HOLD"] = 1200
task.kill()
task.wait()
assert ns["run"](["true"]) == 0, "a mark whose owner is gone does not count"
`
    );
  }
);

test('a background process that outlives its job does not keep the slot', { skip: !linux }, (t) => {
  python(
    t,
    `
import signal
slot = root / "slot-0"
fd, _ = ns["try_lock"](slot, create=True)
os.set_inheritable(fd, True)
job = "sleep 30 >/dev/null 2>&1 & echo $! > " + str(root / "pid")
assert ns["execute"](["sh", "-c", job], 20, slot_fd=fd) == 0
pid = int((root / "pid").read_text())
try:
    assert any(os.path.realpath(f"/proc/{pid}/fd/{n}") == str(slot) for n in os.listdir(f"/proc/{pid}/fd")), "inherited"
    assert ns["try_lock"](slot)[1] is False, "the slot is free again"
finally:
    os.kill(pid, signal.SIGKILL)
`
  );
});

test('running jobs reserve only what they have not taken yet', { skip: !linux }, (t) => {
  python(
    t,
    `
impl["CGROUP"] = root
scope = root / "a.scope"
scope.mkdir()
(scope / "memory.stat").write_text(f"anon {gib * 3 // 2}\\nfile {9 * gib}\\nkernel 0\\n")
slot = root / "slot-0"
need = lambda: ns["slot_need"](root, 0, 2 * gib)
assert need() == 2 * gib, "no note: full default"
slot.write_text(json.dumps({"estimate": 3 * gib}))
assert need() == 2 * gib, "started, scope not known yet"
slot.write_text(json.dumps({"estimate": 3 * gib, "scope": str(scope)}))
assert need() == 3 * gib // 2, "page cache does not count as used"
slot.write_text(json.dumps({"estimate": gib, "scope": str(root / "gone.scope")}))
assert need() == 2 * gib, "a vanished scope keeps the full reserve"
slot.write_text(json.dumps({"estimate": 3 * gib, "scope": "/etc"}))
assert need() == 3 * gib, "never read outside the cgroup tree"
slot.write_text(json.dumps({"estimate": 2 * gib, "scope": str(scope)}))
plan = {"availableBytes": 10 * gib, "reserveBytes": 7 * gib, "maxJobs": 3, "activeJobs": 1,
        "estimatedJobBytes": 2 * gib, "defaultJobBytes": 2 * gib, "memoryHighBytes": 4 * gib}
credited = ns["credit_running"](plan, root, [(None, True), (3, False), (4, False)])
assert credited["activeNeedBytes"] == gib // 2
assert credited["admissibleJobs"] == 1
assert ns["credit_running"]({**plan, "availableBytes": 9 * gib}, root, [(None, True)])["admissibleJobs"] == 0
`
  );
});

test(
  'the launcher becomes the waiter and passes on the exit code and signals',
  { skip: !linux || !process.execve },
  async (t) => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'gx-launch-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const env = { ...process.env, GUARDEX_HEAVY_ACTIVE: '1', GUARDEX_HEAVY_QUEUE: '1' };
    delete env.GUARDEX_HEAVY_REQUIRE_SCOPE;
    const launch = 'require(process.argv[1]).runHeavy(process.argv.slice(2))';
    const index = path.join(root, 'package/gitguardex/src/heavy/index.js');
    const pidFile = path.join(cwd, 'pid');
    const child = spawn(
      process.execPath,
      ['-e', launch, index, '--', 'sh', '-c', `echo $$ > ${pidFile}; exit 7`],
      { env }
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const [code] = await require('node:events').once(child, 'close');
    assert.equal(code, 7, stderr);
    assert.equal(stderr, '');
    assert.ok(existsSync(pidFile));
    assert.equal(Number(readFileSync(pidFile, 'utf8')), child.pid, 'no extra process stays behind');
    const missing = spawnSync(process.execPath, ['-e', launch, index, '--', '/bin/echo', 'ran'], {
      env: { ...env, PATH: cwd },
      encoding: 'utf8'
    });
    assert.equal(missing.status, 0, missing.stderr);
    assert.match(missing.stdout, /ran/);
  }
);

test(
  'a retried job keeps its waiting time and may be skipped after a long wait',
  { skip: !linux },
  (t) => {
    python(
      t,
      `
import io
impl["queue_dir"] = lambda: root / "slots"
impl["worker_slice"] = lambda: None
impl["execute"] = lambda *a, **k: 0
room = [0]
impl["snapshot"] = lambda active: {"availableBytes": 8 * gib, "reserveBytes": gib, "maxJobs": 1, "activeJobs": active,
    "estimatedJobBytes": gib, "defaultJobBytes": gib, "memoryHighBytes": gib, "admissibleJobs": room[0]}
for name in ("GUARDEX_HEAVY_ACTIVE", "GUARDEX_HEAVY_REQUIRE_SCOPE"):
    os.environ.pop(name, None)
os.environ.update(GUARDEX_HEAVY_QUEUE="1", GUARDEX_HEAVY_WAIT_SECONDS="1", GUARDEX_HEAVY_SKIP_AFTER_SECONDS="2")
arrivals, take = [], ns["take_ticket"]
impl["take_ticket"] = lambda directory, arrival: arrivals.append(time.monotonic_ns() - arrival) or take(directory, arrival)
impl["admit"] = lambda *a: (os.open(os.devnull, os.O_RDONLY), gib, False) if room[0] else None
def attempt(*command):
    shown, sys.stderr = sys.stderr, io.StringIO()
    try:
        return ns["run"](list(command)), sys.stderr.getvalue()
    finally:
        sys.stderr = shown
notes = lambda: [n for n in os.listdir(root / "slots") if "wait-" in n]
status, text = attempt("true")
assert status == 75 and "keeps its place" in text and "SKIP" not in text, text
status, text = attempt("true")
assert status == 75 and "SKIP ALLOWED" in text and "not run" in text, text
assert arrivals[0] < 5e8 and arrivals[1] >= 9e8, arrivals
assert "SKIP" not in attempt("false")[1], "another job has its own waiting time"
os.environ["GUARDEX_HEAVY_SKIP_AFTER_SECONDS"] = "0"
assert "SKIP" not in attempt("true")[1], "0 turns the offer off"
assert len(notes()) == 2
for name in notes():
    os.utime(root / "slots" / name, (1, 1))
note = root / "slots" / "wait-shared"
mine = {"arrival": 5, "waited": 600.0, "held": 30.0, "blocker": "ticket-1", "blocked": 90.0}
late = {"arrival": 9, "waited": 1.0, "held": 1.0, "blocker": "ticket-1", "blocked": 2.0}
saved = lambda: ns["earlier_wait"](root / "slots", note)
ns["remember_wait"](note, None, mine)
ns["remember_wait"](note, None, late)
assert saved() == mine, "an overlapping attempt loses nothing"
ns["remember_wait"](note, mine, late)
assert saved()["waited"] == 601 and saved()["held"] == 31 and saved()["arrival"] == 5, saved()
note.unlink()  # the other attempt started
assert ns["remember_wait"](note, mine, late) == 1, "the skip offer does not count spent history"
assert saved() == late, "spent history does not come back"
note.write_text(json.dumps({**json.loads(note.read_text()), "boot": "other"}))
assert saved() is None
ns["remember_wait"](note, None, late)
assert saved() == late, "a note from before a reboot is not merged"
note.unlink()
room[0] = 1
assert attempt("true")[0] == 0
assert arrivals[-1] < 5e8, "a job that stayed away too long starts over"
assert notes() == []
`
    );
  }
);

test(
  'the blocking limit counts across retries of both jobs',
  { skip: !linux },
  (t) => {
    python(
      t,
      `
impl["queue_dir"] = lambda: root / "slots"
impl["worker_slice"] = lambda: None
impl["QUEUE_PATIENCE"] = 0
impl["QUEUE_MAX_BLOCK"] = 1.5
impl["execute"] = lambda *a, **k: 0
impl["admit"] = lambda *a: (os.open(os.devnull, os.O_RDONLY), gib, False)
impl["report_timeout"] = lambda *a: None
for name in ("GUARDEX_HEAVY_ACTIVE", "GUARDEX_HEAVY_REQUIRE_SCOPE"):
    os.environ.pop(name, None)
os.environ.update(GUARDEX_HEAVY_QUEUE="1", GUARDEX_HEAVY_WAIT_SECONDS="1")
slots = root / "slots"
ns["check_directory"](slots, create=True)
arrival = time.monotonic_ns()
blocker = ns["take_ticket"](slots, arrival)
assert ns["run"](["true"]) == 75, "waits behind the older job"
ns["drop_ticket"](slots, blocker)
impl["admit"], admit = lambda *a: None, impl["admit"]
os.environ["GUARDEX_HEAVY_WAIT_SECONDS"] = "0"
assert ns["run"](["true"]) == 75, "does not fit while the older job is away"
os.environ["GUARDEX_HEAVY_WAIT_SECONDS"] = "1"
impl["admit"] = admit
real = os.getpid
os.getpid = lambda: 4242  # the older job comes back as another process
blocker = ns["take_ticket"](slots, arrival)
os.getpid = real
assert ns["run"](["true"]) == 0, "both retries count towards the limit"
ns["drop_ticket"](slots, blocker)
`
    );
  }
);
