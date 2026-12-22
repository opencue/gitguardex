const fs = require('node:fs');
const path = require('node:path');

const setupScript = path.join(__dirname, 'zram-setup.sh');
const GiB = 1024 ** 3;

/**
 * Compressed swap (zram) of this host: how much it holds, what that costs in RAM, and whether more would help.
 * Cold pages of idle agents and browser tabs compress well, so it is RAM that a busy workstation gets for free.
 */
function compressedSwap(totalBytes, { swaps = '/proc/swaps', sys = '/sys/block' } = {}) {
  let rows;
  try {
    rows = fs.readFileSync(swaps, 'utf8').split('\n').slice(1);
  } catch {
    return null;
  }
  const result = { sizeBytes: 0, usedBytes: 0, ramBytes: 0, advice: null };
  for (const row of rows) {
    const [file, , size, used] = row.trim().split(/\s+/);
    const device = /^\/dev\/(zram\d+)$/.exec(file || '');
    if (!device) continue;
    result.sizeBytes += Number(size) * 1024;
    result.usedBytes += Number(used) * 1024;
    try {
      // Third field of mm_stat: all RAM the device takes, its own bookkeeping included.
      const stat = fs
        .readFileSync(path.join(sys, device[1], 'mm_stat'), 'utf8')
        .trim()
        .split(/\s+/);
      result.ramBytes += Number(stat[2]) || 0;
    } catch {
      // Not readable: the size and use are still worth showing.
    }
  }
  const compressesWell = result.ramBytes > 0 && result.ramBytes * 2 <= result.usedBytes;
  if (!result.sizeBytes) result.advice = 'missing';
  // The setup script never goes past the size of the RAM, so do not send anyone there for less than 1 GiB.
  else if (
    result.usedBytes >= result.sizeBytes * 0.9 &&
    compressesWell &&
    totalBytes - result.sizeBytes >= GiB
  ) {
    result.advice = 'full';
  }
  return result;
}

function compressedSwapLine(report) {
  const gib = (bytes) => `${(bytes / GiB).toFixed(1)} GiB`;
  const setup = `sudo bash '${setupScript.replaceAll("'", "'\\''")}'`;
  if (!report.sizeBytes)
    return `Compressed swap (zram): none; idle programs keep their full size in RAM or go to disk (${setup})`;
  const line = `Compressed swap (zram): ${gib(report.usedBytes)} of ${gib(report.sizeBytes)} used, takes ${gib(report.ramBytes)} RAM`;
  return report.advice === 'full' ? `${line}; full, more of it would help (${setup})` : line;
}

module.exports = { compressedSwap, compressedSwapLine, setupScript };
