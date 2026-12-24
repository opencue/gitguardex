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

delete process.env.GX_BUILD_GUARD_AVAILABLE_MIB;

const script = path.join(__dirname, '..', 'package/gitguardex/src/heavy/memory-guard.sh');
const linux = process.platform === 'linux';

// The harness of the guard tests in heavy.test.js: stubbed ps, notify-send and systemctl.
function guardHarness(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'gx-guard-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'bin'));
  for (const [tool, body] of [
    [
      'ps',
      `case "$*" in *"-p "*) for p; do :; done; awk -v p="$p" '$1 == p {print $5, $6, $7, $8, $9}' ${JSON.stringify(path.join(dir, 'ps.txt'))};; *comm=*) cat ${JSON.stringify(path.join(dir, 'names.txt'))};; *) cat ${JSON.stringify(path.join(dir, 'ps.txt'))};; esac`
    ],
    ['sleep', 'exit 0'],
    ['notify-send', 'exit 0'],
    ['canberra-gtk-play', 'exit 0'],
    ['systemctl', 'exit 0']
  ]) {
    writeFileSync(path.join(dir, 'bin', tool), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(dir, 'bin', tool), 0o755);
  }
  const log = path.join(dir, 'state/guard.log');
  // rows: [pid, ppid, rssMiB, comm, args]
  const guard = (rows, availableMiB, args = []) => {
    const line = ([pid, ppid, rssMiB, , cmd]) =>
      `${pid} ${ppid} ${rssMiB * 1024} 0::/user.slice/app.slice/tmux.scope Sat Dec 5 11:05:55 2026 ${cmd}`;
    writeFileSync(path.join(dir, 'ps.txt'), `${rows.map(line).join('\n')}\n`);
    writeFileSync(
      path.join(dir, 'names.txt'),
      `${rows.map(([pid, , , comm]) => `${pid} ${comm}`).join('\n')}\n`
    );
    writeFileSync(
      path.join(dir, 'meminfo'),
      `MemTotal: 0 kB\nMemAvailable: ${availableMiB * 1024} kB\n`
    );
    const result = spawnSync('bash', [script, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
        XDG_RUNTIME_DIR: dir,
        GX_GUARD_LOG: log,
        GX_GUARD_MEMINFO: path.join(dir, 'meminfo'),
        GX_GUARD_PRESSURE: path.join(dir, 'pressure'),
        GX_GUARD_CGROUP_MANAGER: path.join(dir, 'cg')
      }
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  return { dir, log, guard };
}

test(
  'memory guard logs "nothing to stop" once per state, then every 10 minutes',
  { skip: !linux },
  (t) => {
    const { dir, log, guard } = guardHarness(t);
    const rows = [
      [9000100, 1, 900, 'claude', 'claude'],
      [9000400, 1, 3000, 'postgres', 'postgres: writer']
    ];
    const stamp = path.join(dir, 'gx-memory-guard/idle');
    const nothing = /^CRITICAL: 1000 MiB host headroom; no build\/test\/Codex tree to stop\.$/m;

    const first = guard(rows, 1000);
    assert.match(first, nothing);
    // The biggest process is named first, with its MiB.
    assert.match(
      first,
      /^Top RAM: pid 9000400 3000 postgres postgres:\nTop RAM: pid 9000100 900 claude claude$/m
    );

    assert.equal(guard(rows, 1000), '');
    assert.equal(guard(rows, 1000), '');
    assert.equal(readFileSync(log, 'utf8').match(/no build\/test\/Codex tree/g).length, 1);

    // Ten minutes on: once more, with its Top RAM lines and the number of skipped repeats.
    writeFileSync(
      stamp,
      readFileSync(stamp, 'utf8').replace(/^\d+/, String(Math.floor(Date.now() / 1000) - 601))
    );
    const later = guard(rows, 1000);
    assert.match(later, /^Top RAM: pid 9000400 3000 /m);
    assert.match(later, /no build\/test\/Codex tree to stop\. \(2 repeats not logged\)$/m);
    assert.equal(guard(rows, 1000), '');

    // A stop is never held back, and recovery ends the state: the next shortfall logs at once.
    const job = [...rows, [9000500, 1, 2000, 'node', 'node --test']];
    assert.match(guard(job, 1000, ['--dry-run']), /stopping build\/test tree pid 9000500/);
    assert.equal(guard(rows, 20000), '');
    assert.match(guard(rows, 1000), nothing);
  }
);
