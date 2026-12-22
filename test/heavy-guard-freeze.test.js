'use strict';

// Memory guard freeze/thaw: pause the largest build/test job before killing it.
// Real `sleep` processes stand in for jobs (the stubbed ps names them), so the
// tests can read the kernel's process state; systemctl and ps are stubs.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const linux = process.platform === 'linux';
const START = 'Sat_Dec_5_11:05:55_2026'; // what the ps stub reports as lstart for every process
// Defaults with a 0 MiB total: critical 3584, freeze 4352, notify 5120.
const FREEZE_ZONE = 4000;
const HEALTHY = 6000;
const CRITICAL = 1000;

function harness(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'gx-freeze-'));
  const children = [];
  t.after(() => {
    for (const child of children) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(path.join(dir, 'bin'));
  for (const [tool, body] of [
    [
      'ps',
      `case "$*" in *lstart=\\ -p*|*"-p "*) for p; do :; done; awk -v p="$p" '$1 == p {print $5, $6, $7, $8, $9}' ${JSON.stringify(path.join(dir, 'ps.txt'))};; *comm=*) cat ${JSON.stringify(path.join(dir, 'names.txt'))};; *) cat ${JSON.stringify(path.join(dir, 'ps.txt'))};; esac`
    ],
    ['sleep', 'exit 0'],
    ['notify-send', 'exit 0'],
    ['canberra-gtk-play', 'exit 0'],
    [
      'systemctl',
      [
        `d=${JSON.stringify(dir)}; echo "$*" >> "$d/systemctl.log"; for u; do :; done`,
        'case "$*" in',
        '  *thaw*) [ ! -e "$d/thaw-fails" ];;',
        '  *show*) cat "$d/$u.desc" 2>/dev/null || exit 1;;',
        '  *is-active*) grep -qx "$u" "$d/active" 2>/dev/null;;',
        'esac'
      ].join('\n')
    ]
  ]) {
    writeFileSync(path.join(dir, 'bin', tool), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(dir, 'bin', tool), 0o755);
  }
  const stateFile = path.join(dir, 'gx-memory-guard/frozen');
  const log = path.join(dir, 'state/guard.log');
  // A live job: returns { pid, exited } where exited resolves to the terminating signal.
  const job = () => {
    // Own session: never a terminal's foreground job, even when the tests run in a tty.
    const child = spawn('sleep', ['300'], { stdio: 'ignore', detached: true });
    children.push(child);
    const exited = new Promise((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
    return { pid: child.pid, exited };
  };
  // rows: [pid, ppid, rssMiB, comm, args, cgroup?]
  const guard = (rows, availableMiB, env = {}, args = []) => {
    const line = ([pid, ppid, rssMiB, , cmd, cgroup = '0::/user.slice/app.slice/tmux.scope']) =>
      `${pid} ${ppid} ${rssMiB * 1024} ${cgroup} Sat Dec 5 11:05:55 2026 ${cmd}`;
    writeFileSync(path.join(dir, 'ps.txt'), `${rows.map(line).join('\n')}\n`);
    writeFileSync(
      path.join(dir, 'names.txt'),
      `${rows.map(([pid, , , comm]) => `${pid} ${comm}`).join('\n')}\n`
    );
    writeFileSync(
      path.join(dir, 'meminfo'),
      `MemTotal: 0 kB\nMemAvailable: ${availableMiB * 1024} kB\n`
    );
    return spawnSync(
      'bash',
      [path.join(root, 'package/gitguardex/src/heavy/memory-guard.sh'), ...args],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          // Use the fixture's default reserve, not the invoking gx wrapper's.
          GX_BUILD_GUARD_AVAILABLE_MIB: '',
          PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
          XDG_RUNTIME_DIR: dir,
          GX_GUARD_LOG: log,
          GX_GUARD_MEMINFO: path.join(dir, 'meminfo'),
          GX_GUARD_PRESSURE: path.join(dir, 'pressure'),
          GX_GUARD_CGROUP_MANAGER: path.join(dir, 'cg'),
          ...env
        }
      }
    );
  };
  const state = (pid) => {
    try {
      return readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '')[0];
    } catch {
      return 'gone';
    }
  };
  const waitState = async (pid, want) => {
    for (let i = 0; i < 100 && state(pid) !== want; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 20));
    return state(pid);
  };
  const entries = () =>
    existsSync(stateFile) ? readFileSync(stateFile, 'utf8').trim().split('\n').filter(Boolean) : [];
  const writeEntries = (lines) => {
    mkdirSync(path.dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, `${lines.join('\n')}\n`);
  };
  const calls = () =>
    existsSync(path.join(dir, 'systemctl.log'))
      ? readFileSync(path.join(dir, 'systemctl.log'), 'utf8')
          .trim()
          .split('\n')
          .filter((l) => !/ show /.test(l))
      : [];
  return { dir, guard, job, state, waitState, entries, writeEntries, calls };
}

const rowsFor = (...jobs) => [
  [9000100, 1, 900, 'claude', 'claude'],
  ...jobs.map(({ pid, mib }) => [pid, 1, mib, 'node', 'node --test'])
];

test('GX_GUARD_SPARE_UNITS: a named unit is neither frozen nor stopped', { skip: !linux }, async (t) => {
  const h = harness(t);
  const spared = h.job();
  const other = h.job();
  const env = { GX_GUARD_SPARE_UNITS: 'my-finish-[0-9]+' };
  const row = (pid, mib, unit) => [
    pid,
    1,
    mib,
    'node',
    'node scripts/build-x.mjs',
    `0::/user.slice/app.slice/${unit}`
  ];
  const only = [row(spared.pid, 2000, 'my-finish-12.scope')];
  for (const free of [FREEZE_ZONE, 1000]) {
    assert.doesNotMatch(h.guard(only, free, env).stdout, /froze|stopping/);
  }
  assert.equal(h.state(spared.pid), 'S');

  // The whole name counts, and without the setting nothing is exempt.
  const rows = [...only, row(other.pid, 500, 'not-my-finish-12.scope')];
  const froze = (pid) => new RegExp(`froze build/test tree pid ${pid} `);
  assert.match(h.guard(rows, FREEZE_ZONE, env).stdout, froze(other.pid));
  assert.match(h.guard(only, FREEZE_ZONE).stdout, froze(spared.pid));
});

test(
  'freezes the largest build/test tree between the freeze and critical levels, kills nothing',
  { skip: !linux },
  async (t) => {
    const h = harness(t);
    const small = h.job();
    const big = h.job();
    const rows = rowsFor({ pid: small.pid, mib: 500 }, { pid: big.pid, mib: 2000 });
    const result = h.guard(rows, FREEZE_ZONE);
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      new RegExp(
        `^Memory guard: froze build/test tree pid ${big.pid} \\(2000 MiB, ${FREEZE_ZONE} MiB free\\): node$`,
        'm'
      )
    );
    assert.doesNotMatch(result.stdout, /stopping|CRITICAL/);
    assert.equal(await h.waitState(big.pid, 'T'), 'T');
    assert.notEqual(h.state(small.pid), 'T'); // one freeze per tick
    assert.notEqual(h.state(small.pid), 'gone');
    assert.match(h.entries()[0], new RegExp(`^tree ${big.pid} ${START} \\d+$`));

    // Next tick freezes the next job, never the one already frozen.
    const second = h.guard(rows, FREEZE_ZONE);
    assert.match(second.stdout, new RegExp(`froze build/test tree pid ${small.pid} `));
    assert.equal(await h.waitState(small.pid, 'T'), 'T');
    assert.equal(h.entries().length, 2);

    // Everything frozen already and RAM still above critical: nothing is killed.
    const third = h.guard(rows, FREEZE_ZONE);
    assert.doesNotMatch(third.stdout, /froze|stopping|CRITICAL/);
    assert.equal(h.state(big.pid), 'T');
    assert.equal(h.state(small.pid), 'T');

    // Above the freeze level (still below notify) nothing is frozen at all.
    const idle = harness(t);
    const spare = idle.job();
    assert.doesNotMatch(idle.guard(rowsFor({ pid: spare.pid, mib: 2000 }), 4800).stdout, /froze/);
    assert.notEqual(idle.state(spare.pid), 'T');
  }
);

test('freezes a queued gx scope with systemctl freeze', { skip: !linux }, (t) => {
  const h = harness(t);
  const cgroup = path.join(h.dir, 'cg/app.slice/app-gxheavy.slice/run-a.scope');
  mkdirSync(cgroup, { recursive: true });
  writeFileSync(path.join(cgroup, 'memory.current'), `${3000 * 1024 * 1024}\n`);
  writeFileSync(path.join(cgroup, 'memory.max'), `${6 * 1024 ** 3}\n`);
  writeFileSync(path.join(h.dir, 'run-a.scope.desc'), 'GitGuardex heavy job\n');
  const result = h.guard([], FREEZE_ZONE);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Memory guard: froze run-a\.scope \(3000 MiB, 4000 MiB free\)\.$/m);
  assert.deepEqual(h.calls(), ['--user freeze run-a.scope']);
  assert.match(h.entries()[0], /^scope run-a\.scope - \d+$/);

  // A frozen scope is not killed above critical, and is thawed once RAM recovers.
  assert.doesNotMatch(h.guard([], FREEZE_ZONE).stdout, /froze|stopping|accepted/);
  assert.ok(!h.calls().some((c) => /SIGTERM/.test(c)), h.calls().join('\n'));
  // A queued scope also waits for the stage-1 reserve, or stage 1 would stop it on the next tick.
  assert.doesNotMatch(h.guard([], HEALTHY).stdout, /thawed|stopping/);
  const thawed = h.guard([], 9000);
  assert.match(thawed.stdout, /thawed scope run-a\.scope/);
  assert.equal(h.calls().at(-1), '--user thaw run-a.scope');
  assert.deepEqual(h.entries(), []);
});

test(
  'thaws one frozen tree per tick, oldest first, above the notify level',
  { skip: !linux },
  async (t) => {
    const h = harness(t);
    const a = h.job();
    const b = h.job();
    process.kill(a.pid, 'SIGSTOP');
    process.kill(b.pid, 'SIGSTOP');
    const now = Math.floor(Date.now() / 1000);
    h.writeEntries([`tree ${b.pid} ${START} ${now - 20}`, `tree ${a.pid} ${START} ${now - 50}`]);
    const rows = rowsFor({ pid: a.pid, mib: 800 }, { pid: b.pid, mib: 900 });
    assert.equal(await h.waitState(a.pid, 'T'), 'T');
    assert.equal(await h.waitState(b.pid, 'T'), 'T');

    // Still below the notify level: stays frozen.
    assert.doesNotMatch(h.guard(rows, 4800).stdout, /thawed/);
    assert.equal(h.state(a.pid), 'T');

    const first = h.guard(rows, HEALTHY);
    assert.match(
      first.stdout,
      new RegExp(
        `^Memory guard: thawed tree ${a.pid} \\(6000 MiB free, thaw level 5120 MiB\\)\\.$`,
        'm'
      )
    );
    assert.notEqual(await h.waitState(a.pid, 'S'), 'T');
    assert.equal(h.state(b.pid), 'T');
    assert.equal(h.entries().length, 1);

    const second = h.guard(rows, HEALTHY);
    assert.match(second.stdout, new RegExp(`thawed tree ${b.pid} `));
    assert.notEqual(await h.waitState(b.pid, 'S'), 'T');
    assert.deepEqual(h.entries(), []);
    assert.notEqual(h.state(a.pid), 'gone');
    assert.notEqual(h.state(b.pid), 'gone');

    // GX_GUARD_THAW_MIB moves the thaw level.
    process.kill(a.pid, 'SIGSTOP');
    h.writeEntries([`tree ${a.pid} ${START} ${now}`]);
    assert.doesNotMatch(h.guard(rows, HEALTHY, { GX_GUARD_THAW_MIB: '7000' }).stdout, /thawed/);
    assert.match(h.guard(rows, 7500, { GX_GUARD_THAW_MIB: '7000' }).stdout, /thawed tree/);
  }
);

test(
  'a job frozen past GX_GUARD_FREEZE_MAX_S above critical is resumed and never frozen again',
  { skip: !linux },
  async (t) => {
    const h = harness(t);
    const old = h.job();
    process.kill(old.pid, 'SIGSTOP');
    const now = Math.floor(Date.now() / 1000);
    h.writeEntries([`tree ${old.pid} ${START} ${now - 700}`]);
    assert.equal(await h.waitState(old.pid, 'T'), 'T');
    const rows = rowsFor({ pid: old.pid, mib: 2000 });
    const result = h.guard(rows, FREEZE_ZONE);
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      new RegExp(
        `tree ${old.pid} frozen for 7\\d\\d s \\(limit 600 s\\); resumed, will not freeze it again`
      )
    );
    assert.doesNotMatch(result.stdout, /stopping/);
    assert.notEqual(await h.waitState(old.pid, 'S'), 'T');
    assert.notEqual(h.state(old.pid), 'gone');
    assert.deepEqual(h.entries(), []);
    const exempt = path.join(h.dir, 'gx-memory-guard/exempt');
    assert.match(readFileSync(exempt, 'utf8'), new RegExp(`^tree ${old.pid} ${START}$`, 'm'));

    // The next tick in the freeze band leaves it running.
    const next = h.guard(rows, FREEZE_ZONE);
    assert.doesNotMatch(next.stdout, /froze|stopping/);
    assert.notEqual(h.state(old.pid), 'T');

    // The exemption disappears with the process.
    process.kill(old.pid, 'SIGKILL');
    await old.exited;
    h.guard([], FREEZE_ZONE);
    assert.equal(readFileSync(exempt, 'utf8').trim(), '');

    // Within the limit the job is left frozen; a tighter limit applies.
    const young = h.job();
    process.kill(young.pid, 'SIGSTOP');
    h.writeEntries([`tree ${young.pid} ${START} ${now - 30}`]);
    assert.equal(await h.waitState(young.pid, 'T'), 'T');
    assert.doesNotMatch(
      h.guard(rowsFor({ pid: young.pid, mib: 2000 }), FREEZE_ZONE).stdout,
      /froze|stopping|thawed/
    );
    assert.equal(h.state(young.pid), 'T');
    const tight = h.guard(rowsFor({ pid: young.pid, mib: 2000 }), FREEZE_ZONE, {
      GX_GUARD_FREEZE_MAX_S: '10'
    });
    assert.match(tight.stdout, /resumed, will not freeze it again/);
    assert.notEqual(await h.waitState(young.pid, 'S'), 'T');
  }
);

test(
  'below critical a job frozen past the time limit is resumed, then stopped with SIGTERM',
  { skip: !linux },
  async (t) => {
    const h = harness(t);
    const old = h.job();
    process.kill(old.pid, 'SIGSTOP');
    const now = Math.floor(Date.now() / 1000);
    h.writeEntries([`tree ${old.pid} ${START} ${now - 700}`]);
    assert.equal(await h.waitState(old.pid, 'T'), 'T');
    const result = h.guard(rowsFor({ pid: old.pid, mib: 2000 }), CRITICAL);
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      new RegExp(`tree ${old.pid} frozen for 7\\d\\d s \\(limit 600 s\\); thawed, now stopping it`)
    );
    // A stopped process cannot die of SIGTERM until it gets SIGCONT: dying by SIGTERM proves both.
    assert.equal(await old.exited, 'SIGTERM');
    assert.deepEqual(h.entries(), []);
  }
);

test(
  'a scope that will not thaw stays listed while it exists, and is dropped once gone',
  { skip: !linux },
  (t) => {
    const h = harness(t);
    const cgroup = path.join(h.dir, 'cg/app.slice/app-gxheavy.slice/run-a.scope');
    mkdirSync(cgroup, { recursive: true });
    writeFileSync(path.join(h.dir, 'thaw-fails'), '');
    const now = Math.floor(Date.now() / 1000);

    h.writeEntries([`scope run-a.scope - ${now - 5}`]);
    assert.doesNotMatch(h.guard([], HEALTHY).stdout, /thawed/);
    assert.equal(h.entries().length, 1);

    // Timeout branch, RAM still short of the thaw level.
    h.writeEntries([`scope run-a.scope - ${now - 5000}`]);
    h.guard([], FREEZE_ZONE);
    assert.equal(h.entries().length, 1);

    rmSync(cgroup, { recursive: true, force: true });
    h.guard([], HEALTHY);
    assert.deepEqual(h.entries(), []);
  }
);

test('a reused pid (different start time) is never signalled', { skip: !linux }, async (t) => {
  const h = harness(t);
  const stranger = h.job();
  process.kill(stranger.pid, 'SIGSTOP');
  assert.equal(await h.waitState(stranger.pid, 'T'), 'T');
  const rows = rowsFor({ pid: stranger.pid, mib: 2000 });
  const now = Math.floor(Date.now() / 1000);
  const reused = `tree ${stranger.pid} Mon_Jan_1_00:00:00_1999`;

  // Thaw path: no SIGCONT; the stale entry is dropped.
  h.writeEntries([`${reused} ${now - 5}`]);
  assert.doesNotMatch(h.guard(rows, HEALTHY).stdout, /thawed/);
  assert.equal(h.state(stranger.pid), 'T');
  assert.deepEqual(h.entries(), []);

  // Timeout path: no SIGCONT and no SIGTERM either.
  h.writeEntries([`${reused} ${now - 5000}`]);
  assert.doesNotMatch(h.guard(rows, HEALTHY).stdout, /stopping/);
  assert.equal(h.state(stranger.pid), 'T');
  assert.deepEqual(h.entries(), []);

  // Critical path: a stale entry does not make the pid preferred or signalled as frozen.
  h.writeEntries([`${reused} ${now - 5}`]);
  const other = h.job();
  const critical = h.guard(
    rowsFor({ pid: stranger.pid, mib: 100 }, { pid: other.pid, mib: 3000 }),
    CRITICAL
  );
  assert.match(critical.stdout, new RegExp(`stopping build/test tree pid ${other.pid} `));
  assert.equal(await other.exited, 'SIGTERM');
  assert.equal(h.state(stranger.pid), 'T');
});

test(
  'below critical, frozen trees are stopped first and resumed so they can exit',
  { skip: !linux },
  async (t) => {
    const h = harness(t);
    const frozen = h.job();
    const running = h.job();
    process.kill(frozen.pid, 'SIGSTOP');
    assert.equal(await h.waitState(frozen.pid, 'T'), 'T');
    h.writeEntries([`tree ${frozen.pid} ${START} ${Math.floor(Date.now() / 1000) - 5}`]);
    // The running job is bigger, but the frozen one holds RAM without progress.
    const result = h.guard(
      rowsFor({ pid: frozen.pid, mib: 300 }, { pid: running.pid, mib: 3000 }),
      CRITICAL
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      new RegExp(`stopping build/test tree pid ${frozen.pid} \\(300 MiB\\)`)
    );
    assert.equal(await frozen.exited, 'SIGTERM');
    assert.notEqual(h.state(running.pid), 'gone');
    assert.deepEqual(h.entries(), []);
  }
);

test(
  'GX_GUARD_FREEZE=0 restores kill-only behaviour and resumes anything frozen',
  { skip: !linux },
  async (t) => {
    const h = harness(t);
    const job = h.job();
    const rows = rowsFor({ pid: job.pid, mib: 2000 });
    const off = { GX_GUARD_FREEZE: '0' };

    const zone = h.guard(rows, FREEZE_ZONE, off);
    assert.equal(zone.status, 0, zone.stderr);
    assert.doesNotMatch(zone.stdout, /froze|stopping|thawed/);
    assert.notEqual(h.state(job.pid), 'T');
    assert.deepEqual(h.entries(), []);

    // Anything frozen earlier is resumed rather than left stopped.
    process.kill(job.pid, 'SIGSTOP');
    h.writeEntries([`tree ${job.pid} ${START} ${Math.floor(Date.now() / 1000)}`]);
    assert.equal(await h.waitState(job.pid, 'T'), 'T');
    const resumed = h.guard(rows, FREEZE_ZONE, off);
    assert.match(resumed.stdout, /freezing is off/);
    assert.notEqual(await h.waitState(job.pid, 'S'), 'T');
    assert.equal(existsSync(path.join(h.dir, 'gx-memory-guard/frozen')), false);

    // Below critical the old SIGTERM path runs.
    const critical = h.guard(rows, CRITICAL, off);
    assert.match(
      critical.stdout,
      new RegExp(
        `^CRITICAL: 1000 MiB host headroom; stopping build/test tree pid ${job.pid} \\(2000 MiB\\)`,
        'm'
      )
    );
    assert.equal(await job.exited, 'SIGTERM');
  }
);

test(
  '--thaw resumes everything listed, even when the state file is damaged',
  { skip: !linux },
  async (t) => {
    const h = harness(t);
    const job = h.job();
    process.kill(job.pid, 'SIGSTOP');
    assert.equal(await h.waitState(job.pid, 'T'), 'T');
    h.writeEntries([`tree ${job.pid} ${START} ${Math.floor(Date.now() / 1000)}`, 'garbage line']);
    const result = h.guard(rowsFor({ pid: job.pid, mib: 2000 }), HEALTHY, {}, ['--thaw']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /thawed every frozen job/);
    assert.notEqual(await h.waitState(job.pid, 'S'), 'T');
    assert.deepEqual(h.entries(), []);

    // An unreadable state file: the guard sweeps for stopped jobs instead of trusting it.
    if (process.getuid && process.getuid() !== 0) {
      process.kill(job.pid, 'SIGSTOP');
      assert.equal(await h.waitState(job.pid, 'T'), 'T');
      h.writeEntries(['tree 1 x 1']);
      chmodSync(path.join(h.dir, 'gx-memory-guard/frozen'), 0o000);
      const swept = h.guard(rowsFor({ pid: job.pid, mib: 2000 }), HEALTHY);
      assert.match(swept.stdout, /freeze state unreadable/);
      assert.notEqual(await h.waitState(job.pid, 'S'), 'T');
    }
  }
);

test(
  'without a usable state directory nothing is frozen (it could never be thawed)',
  { skip: !linux },
  async (t) => {
    const h = harness(t);
    const job = h.job();
    rmSync(path.join(h.dir, 'gx-memory-guard'), { recursive: true, force: true });
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'gx-elsewhere-'));
    t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
    symlinkSync(elsewhere, path.join(h.dir, 'gx-memory-guard'));
    const result = h.guard(rowsFor({ pid: job.pid, mib: 2000 }), FREEZE_ZONE);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /froze/);
    assert.notEqual(h.state(job.pid), 'T');
  }
);

test(
  'a job past the time limit is resumed, not stopped, once RAM is back',
  { skip: !linux },
  async (t) => {
    const h = harness(t);
    const old = h.job();
    process.kill(old.pid, 'SIGSTOP');
    const now = Math.floor(Date.now() / 1000);
    h.writeEntries([`tree ${old.pid} ${START} ${now - 7000}`]);
    assert.equal(await h.waitState(old.pid, 'T'), 'T');
    const result = h.guard(rowsFor({ pid: old.pid, mib: 2000 }), HEALTHY);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`thawed tree ${old.pid} `));
    assert.doesNotMatch(result.stdout, /stopping/);
    assert.notEqual(await h.waitState(old.pid, 'S'), 'T');
    assert.deepEqual(h.entries(), []);
  }
);

test(
  '--thaw and the freeze-off path resume only what the readable state file lists',
  { skip: !linux },
  async (t) => {
    const h = harness(t);
    const listed = h.job();
    const stray = h.job(); // suspended by the user, not by the guard
    for (const j of [listed, stray]) process.kill(j.pid, 'SIGSTOP');
    assert.equal(await h.waitState(listed.pid, 'T'), 'T');
    assert.equal(await h.waitState(stray.pid, 'T'), 'T');
    const rows = rowsFor({ pid: listed.pid, mib: 800 }, { pid: stray.pid, mib: 900 });
    h.writeEntries([`tree ${listed.pid} ${START} ${Math.floor(Date.now() / 1000)}`]);
    assert.equal(h.guard(rows, HEALTHY, {}, ['--thaw']).status, 0);
    assert.notEqual(await h.waitState(listed.pid, 'S'), 'T');
    assert.equal(h.state(stray.pid), 'T');

    process.kill(listed.pid, 'SIGSTOP');
    assert.equal(await h.waitState(listed.pid, 'T'), 'T');
    h.writeEntries([`tree ${listed.pid} ${START} ${Math.floor(Date.now() / 1000)}`]);
    h.guard(rows, FREEZE_ZONE, { GX_GUARD_FREEZE: '0' });
    assert.notEqual(await h.waitState(listed.pid, 'S'), 'T');
    assert.equal(h.state(stray.pid), 'T');

    // A damaged file is the last resort: sweep for stray stopped jobs too.
    h.writeEntries(['garbage line']);
    h.guard(rows, HEALTHY, {}, ['--thaw']);
    assert.notEqual(await h.waitState(stray.pid, 'S'), 'T');
  }
);

test(
  'inconsistent freeze levels disable freezing, but listed jobs are still thawed',
  { skip: !linux },
  async (t) => {
    const h = harness(t);
    const job = h.job();
    const rows = rowsFor({ pid: job.pid, mib: 2000 });
    for (const env of [
      { GX_GUARD_FREEZE_MIB: '3000' },
      { GX_GUARD_FREEZE_MIB: '6000', GX_GUARD_THAW_MIB: '5000' }
    ]) {
      const result = h.guard(rows, FREEZE_ZONE, env);
      assert.equal(result.status, 0, result.stderr);
      assert.match(
        result.stdout,
        /^Memory guard: freeze levels inconsistent \(.*\); freezing disabled\.?$/m
      );
      assert.doesNotMatch(result.stdout, /froze/);
      assert.notEqual(h.state(job.pid), 'T');
    }
    process.kill(job.pid, 'SIGSTOP');
    assert.equal(await h.waitState(job.pid, 'T'), 'T');
    h.writeEntries([`tree ${job.pid} ${START} ${Math.floor(Date.now() / 1000)}`]);
    const thawed = h.guard(rows, 8000, { GX_GUARD_FREEZE_MIB: '3000' });
    assert.match(thawed.stdout, /thawed tree/);
    assert.notEqual(await h.waitState(job.pid, 'S'), 'T');
  }
);

test(
  'a queued scope frozen past the time limit is stopped, as stage 1 did before freezing existed',
  { skip: !linux },
  (t) => {
    const h = harness(t);
    const cgroup = path.join(h.dir, 'cg/app.slice/app-gxheavy.slice/run-b.scope');
    mkdirSync(cgroup, { recursive: true });
    writeFileSync(path.join(cgroup, 'memory.current'), `${3000 * 1024 * 1024}\n`);
    writeFileSync(path.join(cgroup, 'memory.max'), `${6 * 1024 ** 3}\n`);
    writeFileSync(path.join(h.dir, 'run-b.scope.desc'), 'GitGuardex heavy job\n');
    const now = Math.floor(Date.now() / 1000);
    h.writeEntries([`scope run-b.scope - ${now - 700}`]);
    const result = h.guard([], FREEZE_ZONE);
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /scope run-b\.scope frozen for 7\d\d s \(limit 600 s\); thawed, now stopping it/
    );
    assert.ok(h.calls().includes('--user thaw run-b.scope'), h.calls().join('\n'));
    assert.deepEqual(h.entries(), []);
    // Not exempted: exemption is for unqueued trees only.
    const exempt = path.join(h.dir, 'gx-memory-guard/exempt');
    assert.ok(!existsSync(exempt) || !/run-b/.test(readFileSync(exempt, 'utf8')));
  }
);

test(
  'stage 1 freezes a queued scope above critical instead of stopping it',
  { skip: !linux },
  (t) => {
    const h = harness(t);
    const cgroup = path.join(h.dir, 'cg/app.slice/app-gxheavy.slice/run-c.scope');
    mkdirSync(cgroup, { recursive: true });
    writeFileSync(path.join(cgroup, 'memory.current'), `${3000 * 1024 * 1024}\n`);
    writeFileSync(path.join(cgroup, 'memory.max'), `${6 * 1024 ** 3}\n`);
    writeFileSync(path.join(h.dir, 'run-c.scope.desc'), 'GitGuardex heavy job\n');
    // Below the stage-1 reserve but above the freeze band: paused, not killed.
    const result = h.guard([], HEALTHY);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /froze run-c\.scope/);
    assert.deepEqual(h.calls(), ['--user freeze run-c.scope']);
    assert.match(h.entries()[0], /^scope run-c\.scope - \d+$/);
  }
);

test(
  'tty_foreground is false for a job without a controlling terminal',
  { skip: !linux },
  async (t) => {
    const h = harness(t);
    const job = h.job();
    // Fake /proc stat is not possible here; instead check the helper against our own process group.
    const result = spawnSync(
      'bash',
      [
        '-c',
        `source <(sed -n '/^tty_foreground()/,/^}/p' ${JSON.stringify(path.join(root, 'package/gitguardex/src/heavy/memory-guard.sh'))}); tty_foreground ${job.pid}; echo $?`
      ],
      { encoding: 'utf8' }
    );
    assert.equal(result.stdout.trim(), '1'); // a detached test child has no controlling tty
  }
);

const STALLS =
  'some avg10=60.00 avg60=40.00 avg300=9.00 total=1\nfull avg10=50.00 avg60=30.00 avg300=5.00 total=1\n';

test(
  'a scope that is a candidate only through PSI pressure is not frozen (no freeze/thaw loop)',
  { skip: !linux },
  (t) => {
    const h = harness(t);
    const cgroup = path.join(h.dir, 'cg/app.slice/app-gxheavy.slice/run-p.scope');
    mkdirSync(cgroup, { recursive: true });
    writeFileSync(path.join(cgroup, 'memory.current'), `${3000 * 1024 * 1024}\n`);
    writeFileSync(path.join(cgroup, 'memory.max'), `${60 * 1024 ** 3}\n`);
    writeFileSync(path.join(h.dir, 'run-p.scope.desc'), 'GitGuardex heavy job\n');
    writeFileSync(path.join(h.dir, 'pressure'), STALLS);
    const result = h.guard([], 20000);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /froze/);
    assert.ok(!h.calls().some((c) => /freeze run-p/.test(c)), h.calls().join('\n'));
    assert.deepEqual(h.entries(), []);
  }
);

test(
  'under PSI pressure above critical a frozen tree is not stopped; a running one is',
  { skip: !linux },
  async (t) => {
    const h = harness(t);
    const frozen = h.job();
    const running = h.job();
    process.kill(frozen.pid, 'SIGSTOP');
    h.writeEntries([`tree ${frozen.pid} ${START} ${Math.floor(Date.now() / 1000)}`]);
    assert.equal(await h.waitState(frozen.pid, 'T'), 'T');
    writeFileSync(path.join(h.dir, 'pressure'), STALLS);
    // 5000 MiB: above the freeze band and critical, below the thaw level.
    const result = h.guard(
      rowsFor({ pid: frozen.pid, mib: 3000 }, { pid: running.pid, mib: 1000 }),
      5000
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`stopping build/test tree pid ${running.pid} `));
    assert.equal(await running.exited, 'SIGTERM');
    assert.equal(h.state(frozen.pid), 'T');
    assert.equal(h.entries().length, 1);
  }
);

test(
  '--thaw keeps a scope listed when it still exists but would not thaw',
  { skip: !linux },
  (t) => {
    const h = harness(t);
    const cgroup = path.join(h.dir, 'cg/app.slice/app-gxheavy.slice/run-k.scope');
    mkdirSync(cgroup, { recursive: true });
    h.writeEntries([`scope run-k.scope - ${Math.floor(Date.now() / 1000)}`]);
    writeFileSync(path.join(h.dir, 'thaw-fails'), '');
    const result = h.guard([], HEALTHY, {}, ['--thaw']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(h.entries()[0] ?? '', /^scope run-k\.scope - \d+$/);
    // Gone scope: dropped.
    rmSync(cgroup, { recursive: true, force: true });
    h.guard([], HEALTHY, {}, ['--thaw']);
    assert.deepEqual(h.entries(), []);
  }
);

test(
  'a frozen scope at critical is thawed, dropped from the list, then stopped',
  { skip: !linux },
  (t) => {
    const h = harness(t);
    const cgroup = path.join(h.dir, 'cg/app.slice/app-gxheavy.slice/run-x.scope');
    mkdirSync(cgroup, { recursive: true });
    writeFileSync(path.join(cgroup, 'memory.current'), `${3000 * 1024 * 1024}\n`);
    writeFileSync(path.join(cgroup, 'memory.max'), `${6 * 1024 ** 3}\n`);
    writeFileSync(path.join(cgroup, 'cgroup.freeze'), '1\n');
    writeFileSync(path.join(h.dir, 'run-x.scope.desc'), 'GitGuardex heavy job\n');
    h.writeEntries([`scope run-x.scope - ${Math.floor(Date.now() / 1000)}`]);
    const result = h.guard([], CRITICAL);
    assert.equal(result.status, 0, result.stderr);
    const calls = h.calls();
    const thaw = calls.indexOf('--user thaw run-x.scope');
    const kill = calls.findIndex((c) => /kill .*SIGTERM.*run-x\.scope/.test(c));
    assert.ok(thaw >= 0 && kill > thaw, `${result.stdout}\n${calls.join('\n')}`);
    assert.deepEqual(h.entries(), []);
  }
);

test(
  'a scope past the time limit with RAM back above the reserve (below the thaw margin) is resumed, not stopped',
  { skip: !linux },
  (t) => {
    const h = harness(t);
    const cgroup = path.join(h.dir, 'cg/app.slice/app-gxheavy.slice/run-r.scope');
    mkdirSync(cgroup, { recursive: true });
    writeFileSync(path.join(cgroup, 'memory.current'), `${3000 * 1024 * 1024}\n`);
    writeFileSync(path.join(cgroup, 'memory.max'), `${6 * 1024 ** 3}\n`);
    writeFileSync(path.join(h.dir, 'run-r.scope.desc'), 'GitGuardex heavy job\n');
    h.writeEntries([`scope run-r.scope - ${Math.floor(Date.now() / 1000) - 700}`]);
    // The reserve is 7168 MiB here; 7300 is above it but below reserve + 512.
    const result = h.guard([], 7300, { GX_BUILD_GUARD_AVAILABLE_MIB: '7168' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /scope run-r\.scope frozen for 7\d\d s \(limit 600 s\); RAM is above the reserve, resumed/
    );
    assert.ok(!h.calls().some((c) => /SIGTERM/.test(c)), h.calls().join('\n'));
    assert.deepEqual(h.entries(), []);
  }
);

test(
  'members of a frozen tree are resumed even when the root died meanwhile',
  { skip: !linux },
  async (t) => {
    const h = harness(t);
    const root = h.job();
    const child = h.job();
    // child is a member of root's tree in the ps snapshot.
    const rows = [
      [9000100, 1, 900, 'claude', 'claude'],
      [root.pid, 1, 2000, 'node', 'node --test'],
      [child.pid, root.pid, 500, 'node', 'node worker']
    ];
    const frozen = h.guard(rows, FREEZE_ZONE);
    assert.match(frozen.stdout, new RegExp(`froze build/test tree pid ${root.pid} `));
    assert.equal(await h.waitState(child.pid, 'T'), 'T');
    // The root is killed while frozen; the snapshot no longer has it.
    process.kill(root.pid, 'SIGKILL');
    await root.exited;
    const thawed = h.guard(
      [
        [9000100, 1, 900, 'claude', 'claude'],
        [child.pid, 1, 500, 'node', 'node worker']
      ],
      HEALTHY
    );
    assert.equal(thawed.status, 0, thawed.stderr);
    assert.notEqual(await h.waitState(child.pid, 'S'), 'T');
    assert.deepEqual(h.entries(), []);
    assert.ok(!existsSync(path.join(h.dir, `gx-memory-guard/tree-${root.pid}.members`)));
  }
);

test(
  'page cache in a limited parent slice counts as available, like MemAvailable',
  { skip: !linux },
  (t) => {
    const MIB = 1024 * 1024;
    const setup = (inactiveFileMiB) => {
      const h = harness(t);
      const slice = path.join(h.dir, 'cg/app.slice');
      const cgroup = path.join(slice, 'app-gxheavy.slice/run-c.scope');
      mkdirSync(cgroup, { recursive: true });
      writeFileSync(path.join(slice, 'memory.max'), `${20480 * MIB}\n`);
      writeFileSync(path.join(slice, 'memory.current'), `${15360 * MIB}\n`);
      writeFileSync(
        path.join(slice, 'memory.stat'),
        `anon ${11264 * MIB}\ninactive_file ${inactiveFileMiB * MIB}\nactive_file 0\nslab_reclaimable 0\n`
      );
      writeFileSync(path.join(cgroup, 'memory.current'), `${2000 * MIB}\n`);
      writeFileSync(path.join(cgroup, 'memory.max'), `${6 * 1024 * MIB}\n`);
      writeFileSync(path.join(h.dir, 'run-c.scope.desc'), 'GitGuardex heavy job\n');
      return h;
    };
    // 20 GiB limit, 15 GiB used of which 4 GiB is cold cache: ~9 GiB headroom, above the reserve.
    const cached = setup(4096);
    const ok = cached.guard([], 20000, {
      GX_GUARD_CGROUP_ROOT: cached.dir,
      GX_BUILD_GUARD_AVAILABLE_MIB: '7168'
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.doesNotMatch(ok.stdout, /Memory warning|froze|SIGTERM/);
    assert.deepEqual(cached.calls(), []);
    // Same usage without reclaimable cache: 5 GiB headroom, below the reserve, so the guard acts.
    const full = setup(0);
    const acted = full.guard([], 20000, {
      GX_GUARD_CGROUP_ROOT: full.dir,
      GX_BUILD_GUARD_AVAILABLE_MIB: '7168'
    });
    assert.match(acted.stdout, /Memory warning: 5120 MiB effective headroom/);
    assert.equal(acted.status, 0, acted.stderr);
    assert.notDeepEqual(full.calls(), []);
    assert.equal(acted.stderr, '');
    // Reclaim larger than memory.current is clamped: headroom never exceeds the slice limit.
    const over = setup(40000);
    const clamped = over.guard([], 20000, {
      GX_GUARD_CGROUP_ROOT: over.dir,
      GX_BUILD_GUARD_AVAILABLE_MIB: '7168'
    });
    assert.equal(clamped.stderr, '');
    assert.doesNotMatch(clamped.stdout, /Memory warning/);
  }
);

test(
  'reclaimable_bytes halves hot cache and slab, and falls back to 0 without memory.stat',
  { skip: !linux },
  (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gx-reclaim-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const script = path.join(root, 'package/gitguardex/src/heavy/memory-guard.sh');
    const call = (stat) => {
      if (stat === null) rmSync(path.join(dir, 'memory.stat'), { force: true });
      else writeFileSync(path.join(dir, 'memory.stat'), stat);
      return spawnSync(
        'bash',
        [
          '-c',
          `source <(sed -n '/^reclaimable_bytes()/,/^}/p' ${JSON.stringify(script)}); reclaimable_bytes ${JSON.stringify(dir)}`
        ],
        {
          encoding: 'utf8'
        }
      ).stdout;
    };
    assert.equal(call('anon 9\ninactive_file 100\nactive_file 50\nslab_reclaimable 31\n'), '140\n');
    assert.equal(call('inactive_file 100\nfile_dirty 30\nfile_writeback 20\n'), '50\n');
    assert.equal(call('inactive_file 10\nfile_dirty 30\n'), '0\n');
    assert.equal(call('inactive_file 6000000000\n'), '6000000000\n'); // above 2^31
    assert.equal(call('anon 9\n'), '0\n');
    assert.equal(call(null), '0\n'); // exactly one number, never "0\n0"
  }
);
