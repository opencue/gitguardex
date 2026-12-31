// `gx cleanup --install-timer`: run the machine-wide merged + idle prune
// (`gx cleanup --discover --apply`) every hour from a systemd user timer, so a
// worktree whose PR has merged disappears without anyone remembering to clean.

const fs = require('node:fs');
const { homedir } = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const UNIT = 'gx-worktree-cleanup';
const CLI = path.join(__dirname, '..', '..', 'bin', 'multiagent-safety.js');

function diskPressure(dir, statfs = fs.statfsSync) {
  try {
    const { bavail, bsize } = statfs(dir);
    const bytes = bavail * bsize;
    if (!Number.isFinite(bytes) || bytes < 0 || bsize <= 0) return 'normal';
    if (bytes < 10e9) return 'critical';
    if (bytes < 30e9) return 'low';
  } catch {
    // A failed probe must never shorten the grace period.
  }
  return 'normal';
}

// Persistent timers can fire late. Only skip an ordinary sweep if one actually
// completed in this hour. The cache is private to the systemd user unit.
function cleanupSchedule(apply, env = process.env, now = Date.now(), roots = [], maxDepth, orphanOnly = false) {
  const scheduled = apply && env.GUARDEX_CLEANUP_TIMER === '1';
  let stamp;
  if (scheduled && env.CACHE_DIRECTORY) {
    const scope = [...new Set(roots.map((root) => path.resolve(root)))].sort();
    const key = require('node:crypto')
      .createHash('sha256')
      .update(JSON.stringify([scope, maxDepth]))
      .digest('hex');
    stamp = path.join(env.CACHE_DIRECTORY, `last-${orphanOnly ? 'orphans' : 'full'}-${key}`);
  }
  let extra = false;
  if (stamp) {
    try {
      const last = fs.lstatSync(stamp);
      // Identify the local hour by its first epoch minute, even across a DST fallback.
      const hourStart = (ms) => Math.floor(ms / 60000) - new Date(ms).getMinutes();
      extra = last.isDirectory() && hourStart(last.mtimeMs) === hourStart(now);
    } catch {
      // First tick after install or cache eviction.
    }
  }
  return {
    scheduled,
    extra,
    pressureOnly: extra,
    complete() {
      if (!stamp || extra) return;
      try {
        fs.mkdirSync(stamp, { recursive: true });
        const finishedAt = new Date(Date.now());
        fs.lutimesSync(stamp, finishedAt, finishedAt);
      } catch {
        console.warn('[gx] Could not record full cleanup; next sweep will run normally.');
      }
    }
  };
}

// Only send exact paths, not a repo-wide override: worktrees can live on
// different mounts. Newline paths and oversized lists keep the ordinary grace.
function pressurePaths(listing, probe = diskPressure) {
  const low = [];
  const critical = [];
  let size = 0;
  // Git lists the main checkout first; it is never a cleanup candidate.
  for (const field of listing.split('\0').slice(1)) {
    if (!field.startsWith('worktree ')) continue;
    const dir = field.slice(9);
    if (!path.isAbsolute(dir) || dir.includes('\n')) continue;
    const level = probe(dir);
    if (level === 'normal') continue;
    size += Buffer.byteLength(dir) + 1;
    if (size > 60000) return { low: '', critical: '' };
    (level === 'critical' ? critical : low).push(dir);
  }
  return { low: low.join('\n'), critical: critical.join('\n') };
}

const systemctlUser = (...args) =>
  spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8', timeout: 10000 });

// Escape systemd specifiers (%) and environment references ($) in a quoted word.
const unitWord = (value) => JSON.stringify(value).replace(/%/g, '%%').replace(/\$/g, '$$$$');

function unitDirFor(env, home) {
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'systemd', 'user');
}

function cleanupUnits({
  node = process.execPath,
  cli = CLI,
  roots = [],
  envPath = process.env.PATH || ''
} = {}) {
  const command = [
    node,
    cli,
    'cleanup',
    '--discover',
    '--apply',
    ...roots.flatMap((root) => ['--root', root])
  ];
  return {
    service: [
      '[Unit]',
      'Description=GitGuardex: prune worktrees and branches whose PR has merged (gx cleanup --discover --apply)',
      '',
      '[Service]',
      'Type=oneshot',
      'TimeoutStartSec=30min',
      'Nice=10',
      'IOSchedulingClass=idle',
      'Environment=GUARDEX_CLEANUP_TIMER=1',
      'CacheDirectory=gx-worktree-cleanup',
      // gh (merged-PR detection) and git must resolve as they do in the shell that installed the timer.
      // Environment= expands specifiers (%) but not $, so only % is escaped here.
      `Environment=${JSON.stringify(`PATH=${envPath}`).replace(/%/g, '%%')}`,
      `ExecStart=${command.map(unitWord).join(' ')}`,
      ''
    ].join('\n'),
    timer: [
      '[Unit]',
      'Description=Run the GitGuardex worktree cleanup every hour',
      '',
      '[Timer]',
      'OnCalendar=hourly',
      'OnCalendar=*-*-* *:15,30,45:00',
      'RandomizedDelaySec=5min',
      'Persistent=true',
      `Unit=${UNIT}.service`,
      '',
      '[Install]',
      'WantedBy=timers.target',
      ''
    ].join('\n')
  };
}

function runSystemctl(systemctl, args) {
  const result = systemctl(...args);
  if (result.status !== 0) {
    const detail = (result.stderr || result.error?.message || '').trim();
    throw new Error(`systemctl --user ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`);
  }
}

/** Write the cleanup service + timer (only when changed) and enable the timer. */
function installCleanupTimer({
  home = homedir(),
  env = process.env,
  systemctl = systemctlUser,
  roots = [],
  node,
  cli
} = {}) {
  const { writeIfChanged } = require('../heavy');
  const unitDir = unitDirFor(env, home);
  const units = cleanupUnits({ node, cli, roots, envPath: env.PATH || '' });
  const results = ['service', 'timer'].map((kind) => {
    const file = path.join(unitDir, `${UNIT}.${kind}`);
    return { file, status: writeIfChanged(file, units[kind], 0o644) };
  });
  runSystemctl(systemctl, ['daemon-reload']);
  runSystemctl(systemctl, ['enable', '--now', `${UNIT}.timer`]);
  return { results };
}

/** Disable the timer and remove both unit files. */
function uninstallCleanupTimer({
  home = homedir(),
  env = process.env,
  systemctl = systemctlUser
} = {}) {
  systemctl('disable', '--now', `${UNIT}.timer`);
  const removed = [];
  for (const kind of ['service', 'timer']) {
    const file = path.join(unitDirFor(env, home), `${UNIT}.${kind}`);
    if (fs.existsSync(file)) {
      fs.rmSync(file);
      removed.push(file);
    }
  }
  runSystemctl(systemctl, ['daemon-reload']);
  return { removed };
}

/** Handle `gx cleanup --install-timer [--root <dir>...]` / `--uninstall-timer`. Returns false when not a timer command. */
function cleanupTimerCommand(rawArgs, deps = {}) {
  const install = rawArgs.includes('--install-timer');
  const uninstall = rawArgs.includes('--uninstall-timer');
  if (!install && !uninstall) return false;
  if (process.platform !== 'linux' && !deps.systemctl) {
    throw new Error('The cleanup timer needs Linux with a systemd user manager');
  }
  const roots = [];
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (arg === '--install-timer' || arg === '--uninstall-timer') continue;
    if (arg === '--root' && install) {
      const value = rawArgs[i + 1];
      if (!value || value.startsWith('-')) throw new Error('--root requires a directory');
      roots.push(path.resolve(value));
      i += 1;
      continue;
    }
    throw new Error(
      `${arg} cannot be used with ${install ? '--install-timer' : '--uninstall-timer'}`
    );
  }
  if (install && uninstall)
    throw new Error('--install-timer and --uninstall-timer cannot be used together');

  if (uninstall) {
    const { removed } = uninstallCleanupTimer(deps);
    console.log(`[gx] ${UNIT}.timer disabled.`);
    for (const file of removed) console.log(`  removed   ${file}`);
    return true;
  }
  const { results } = installCleanupTimer({ ...deps, roots });
  for (const { file, status } of results) console.log(`  ${status.padEnd(9)} ${file}`);
  console.log(
    `[gx] ${UNIT}.timer is active: every hour it runs \`gx cleanup --discover --apply\`` +
      ` under ${roots.length ? roots.join(', ') : '$HOME'}.`
  );
  console.log(
    '[gx] Extra checks every 15 min: below 30/10 GB, exact merged agent PRs need 15/1 min idle. Other lanes keep 60 min; dirty worktrees,'
  );
  console.log(
    '[gx] open PRs and remote branches are kept. Log: journalctl --user -u ' + `${UNIT}.service`
  );
  return true;
}

module.exports = {
  cleanupSchedule,
  pressurePaths,
  diskPressure,
  UNIT,
  cleanupUnits,
  installCleanupTimer,
  uninstallCleanupTimer,
  cleanupTimerCommand
};
