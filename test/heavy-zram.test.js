const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  compressedSwap,
  compressedSwapLine,
  setupScript
} = require('../package/gitguardex/src/heavy/zram');

const GiB = 1024 ** 3;
const GIB_IN_KIB = 1024 ** 2; // /proc/swaps and /proc/meminfo count in KiB
const HEADER = 'Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n';

function host(t, rows, stats = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-zram-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const swaps = path.join(dir, 'swaps');
  fs.writeFileSync(
    swaps,
    HEADER +
      rows
        .map(
          ([name, size, used]) =>
            `${name} partition ${size * GIB_IN_KIB} ${used * GIB_IN_KIB} 100\n`
        )
        .join('')
  );
  for (const [device, ram] of Object.entries(stats)) {
    fs.mkdirSync(path.join(dir, device));
    fs.writeFileSync(path.join(dir, device, 'mm_stat'), `1 1 ${ram * GiB} 0 1 0 0 0 0\n`);
  }
  return { swaps, sys: dir };
}

function printed(t, ramGiB, rows) {
  const { swaps } = host(t, rows);
  const meminfo = `${swaps}-meminfo`;
  fs.writeFileSync(meminfo, `MemTotal: ${ramGiB * GIB_IN_KIB} kB\n`);
  return spawnSync('bash', [setupScript, '--print'], {
    encoding: 'utf8',
    env: { ...process.env, GX_ZRAM_MEMINFO: meminfo, GX_ZRAM_SWAPS: swaps }
  });
}

test('a host with swap on disk only is told that compressed swap is missing', (t) => {
  const report = compressedSwap(16 * GiB, host(t, [['/srv/swap.img', 8, 4]]));
  assert.equal(report.advice, 'missing');
  assert.match(compressedSwapLine(report), /none.*sudo bash '.*zram-setup\.sh'/);
});

test('full compressed swap that compresses well asks for more, up to the size of the RAM', (t) => {
  const full = host(
    t,
    [
      ['/dev/zram0', 16, 15.9],
      ['/swapfile', 16, 1]
    ],
    { zram0: 3.9 }
  );
  const report = compressedSwap(31 * GiB, full);
  assert.equal(report.advice, 'full');
  assert.match(compressedSwapLine(report), /15\.9 GiB of 16\.0 GiB used, takes 3\.9 GiB RAM; full/);
  assert.equal(compressedSwap(16 * GiB, full).advice, null);
});

test('no advice while there is room, or when the content does not compress', (t) => {
  assert.equal(
    compressedSwap(31 * GiB, host(t, [['/dev/zram0', 16, 8]], { zram0: 2 })).advice,
    null
  );
  assert.equal(
    compressedSwap(31 * GiB, host(t, [['/dev/zram0', 16, 16]], { zram0: 12 })).advice,
    null
  );
});

test('unreadable swap information gives no report', () => {
  assert.equal(compressedSwap(GiB, { swaps: '/nonexistent/swaps' }), null);
});

test('the setup adds half of the RAM, and never more zram than RAM in total', (t) => {
  assert.match(printed(t, 16, []).stdout, /--size 8192M /);
  assert.match(printed(t, 20, [['/dev/zram0', 16, 16]]).stdout, /--size 4096M /);
  const enough = printed(t, 16, [['/dev/zram0', 16, 16]]);
  assert.equal(enough.status, 1);
  assert.equal(enough.stdout, '');
});

test('the unit runs no file from a home directory and escapes its shell variables for systemd', (t) => {
  const start = printed(t, 16, [])
    .stdout.split('\n')
    .find((line) => line.startsWith('ExecStart='));
  assert.match(start, /^ExecStart=\/bin\/sh -c '/);
  assert.doesNotMatch(start, /home|(^|[^$])\$[^$]/);
  // A device in use as swap cannot be reset, so swapon is the last step that can fail.
  assert.match(
    start,
    /> \/run\/gx-zram && swapon -p 100 "\$\$d" \|\| \{ : > \/run\/gx-zram; zramctl --reset "\$\$d"; exit 1; \}/
  );
});

test('installing without root changes nothing', { skip: process.getuid?.() === 0 }, () => {
  const result = spawnSync('bash', [setupScript], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /sudo/);
});
