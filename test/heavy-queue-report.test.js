const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const root = path.join(__dirname, '..');
const cli = path.join(root, 'package/gitguardex/bin/multiagent-safety.js');
const runner = path.join(root, 'package/gitguardex/src/heavy/run.py');
const { queueLines } = require('../package/gitguardex/src/heavy');

// Not the queue settings or the processor load of the machine the tests run on.
process.env.XDG_CONFIG_HOME = '/nonexistent';
process.env.GUARDEX_HEAVY_CPU_PRESSURE = '0';
const linux = process.platform === 'linux' && spawnSync('python3', ['--version']).status === 0;
const GiB = 1024 ** 3;

const report = `
import runpy, sys
from pathlib import Path
ns = runpy.run_path(sys.argv[1])
impl = ns["queue"].__globals__
gib = impl["GIB"]
ram = int(sys.argv[3]) * gib
impl["queue_dir"] = lambda: Path(sys.argv[2])
impl["host_mem_total"] = lambda: 0
impl["snapshot"] = lambda active: {"availableBytes": ram, **ns["policy"](32 * gib, ram, active)}
ns["queue"]()
`;

test(
  'gx queue names every waiting job and what it waits for, and changes nothing',
  { skip: !linux },
  async (t) => {
    const temp = mkdtempSync(path.join(tmpdir(), 'gx-queue-'));
    const children = [];
    t.after(() => {
      for (const child of children) child.kill('SIGKILL');
      rmSync(temp, { recursive: true, force: true });
    });
    const slots = path.join(temp, 'slots');
    const project = path.join(temp, 'project');
    mkdirSync(slots, { mode: 0o700 });
    mkdirSync(project);
    mkdirSync(path.join(temp, 'heavy'));
    // Stands in for waiting `gx run-heavy` processes: same argv shape, no real queue.
    const stub = path.join(temp, 'heavy/run.py');
    writeFileSync(stub, 'import time\nprint("up", flush=True)\ntime.sleep(60)\n');
    const waiter = async (...command) => {
      const child = spawn('python3', [stub, '--', ...command], {
        cwd: project,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      children.push(child);
      await new Promise((resolve) => child.stdout.once('data', resolve));
      return child.pid;
    };
    const now = process.hrtime.bigint();
    const ticket = (pid, age) => {
      const arrival = String(now - BigInt(age) * 10n ** 9n).padStart(20, '0');
      writeFileSync(path.join(slots, `ticket-${arrival}-${pid}`), '', { mode: 0o600 });
    };
    const [first, second, held] = await Promise.all([
      waiter('pnpm', 'run', 'build'),
      waiter('pnpm', 'test'),
      waiter('pnpm', 'typecheck')
    ]);
    const mark = path.join(temp, 'release');
    const git = (...args) => assert.equal(spawnSync('git', args, { cwd: project }).status, 0);
    git('init', '-q');
    git('config', '--add', 'guardex.heavyHold', `${mark} 20`);
    ticket(first, 90);
    ticket(second, 70);
    ticket(process.pid, 80); // a recycled pid that is not a waiter
    const before = readdirSync(slots);
    const inspect = (ram) => {
      const result = spawnSync('python3', ['-c', report, runner, slots, String(ram)], {
        encoding: 'utf8'
      });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const low = inspect(1);
    assert.deepEqual(
      low.waiting.map(({ pid, position, reason, behind }) => ({ pid, position, reason, behind })),
      [
        { pid: first, position: 1, reason: 'memory', behind: undefined },
        { pid: second, position: 2, reason: 'turn', behind: 1 }
      ]
    );
    assert.ok(low.waiting[0].missingBytes > 0);
    assert.ok(low.waiting[0].seconds >= 90);
    assert.deepEqual(low.waiting[0].command, ['pnpm', 'run', 'build']);
    assert.equal(low.waiting[0].directory, project);
    const given = (result) => result.held.find(({ pid }) => pid === held);
    assert.equal(given(low), undefined, 'nothing to give way to');
    assert.equal(inspect(32).waiting[0].reason, 'starting');
    writeFileSync(mark, `${first}:${Date.now()}`);
    assert.equal(given(inspect(1)).mark, mark);
    assert.deepEqual(readdirSync(slots), before);
    // A first-in-line job that could not start for too long no longer holds the others back.
    const [oldest] = before.filter((name) => name.endsWith(`-${first}`));
    const note = `import runpy, sys, json, pathlib
ns = runpy.run_path(sys.argv[1])
path = ns["wait_note"](pathlib.Path(sys.argv[2]), ["pnpm", "test"], sys.argv[3])
path.write_text(json.dumps({"arrival": 1, "waited": 700, "blocker": sys.argv[4], "blocked": 700, "boot": ns["boot_id"]()}))`;
    const wrote = spawnSync(
      'python3',
      ['-c', note, runner, slots, project, oldest.replace(/-\d+$/, '')],
      { encoding: 'utf8' }
    );
    assert.equal(wrote.status, 0, wrote.stderr);
    assert.equal(inspect(1).waiting[1].reason, 'memory');
  }
);

test('gx queue sees a taken slot without touching its lock', { skip: !linux }, () => {
  const script = `
import fcntl, os, runpy, sys, tempfile
from pathlib import Path
ns = runpy.run_path(sys.argv[1])
impl = ns["queue"].__globals__
with tempfile.TemporaryDirectory(dir=sys.argv[2]) as name:
    for index in (0, 1):
        (Path(name) / f"slot-{index}").touch(0o600)
    fd = os.open(Path(name) / "slot-1", os.O_RDWR)
    fcntl.flock(fd, fcntl.LOCK_EX)
    def forbidden(*_):
        raise AssertionError("took a lock")
    impl["try_lock"] = forbidden
    assert [busy for _, busy in ns["locked_slots"](Path(name))] == [False, True, False, False]
    # A waiter looking for room holds "admission" and every free slot: that is no running job.
    probe = """
import fcntl, os, sys, time
for name in ("admission", "slot-0", "slot-2", "slot-3"):
    fcntl.flock(os.open(os.path.join(sys.argv[1], name), os.O_RDWR | os.O_CREAT, 0o600), fcntl.LOCK_EX)
print("up", flush=True)
time.sleep(60)
"""
    import subprocess
    prober = subprocess.Popen([sys.executable, "-c", probe, name], stdout=subprocess.PIPE)
    try:
        prober.stdout.readline()
        assert [busy for _, busy in ns["locked_slots"](Path(name))] == [False, True, False, False]
    finally:
        prober.kill()
        prober.wait()
`;
  for (const directory of new Set(['/dev/shm', tmpdir()])) {
    const result = spawnSync('python3', ['-c', script, runner, directory], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${directory}: ${result.stderr}`);
  }
});

test('the queue text keeps control characters of other jobs out of the terminal', () => {
  const text = queueLines({
    maxJobs: 2,
    availableBytes: 8 * GiB,
    reserveBytes: 7 * GiB,
    held: [],
    running: [
      {
        pid: 7,
        command: ['bash', '-c', 'a\x1b[2J\nb'],
        directory: '/srv/\x1bapp',
        seconds: 125,
        usedBytes: GiB
      }
    ],
    waiting: [
      {
        position: 1,
        pid: 8,
        command: ['pnpm', 'test'],
        directory: '/srv/b',
        seconds: 61,
        estimatedBytes: 2 * GiB,
        reason: 'memory',
        missingBytes: GiB
      },
      {
        position: 2,
        pid: 9,
        command: ['tsc'],
        directory: '/srv/c',
        seconds: 5,
        estimatedBytes: GiB,
        reason: 'cpu'
      }
    ]
  }).join('\n');
  assert.ok(!text.includes('\x1b'));
  assert.match(text, /1\/2 running, 2 waiting/);
  assert.match(text, /#2 tsc\n.*\/srv\/c\n.*waits for the processor to be less busy/);
  assert.match(text, /for 2 min · uses 1\.0 GiB · pid 7/);
  assert.match(
    text,
    /#1 pnpm test\n.*\/srv\/b\n.*waits for 1\.0 GiB more free RAM · in line 1 min · needs 2\.0 GiB · pid 8/
  );
});

test('gx queue works without a repository and rejects unknown flags', () => {
  const run = (...args) =>
    spawnSync(process.execPath, [cli, 'queue', ...args], { cwd: tmpdir(), encoding: 'utf8' });
  const json = run('--json');
  assert.equal(json.status, 0, json.stderr);
  if (linux) assert.ok(Array.isArray(JSON.parse(json.stdout).waiting));
  const bad = run('--nope');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /Usage: gx queue/);
});
