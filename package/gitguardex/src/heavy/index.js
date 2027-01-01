const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { totalmem, freemem, constants, homedir } = require('node:os');
const path = require('node:path');
const { CHECKOUT_ROOT } = require('../context');
const { compressedSwap, compressedSwapLine } = require('./zram');

const runner = path.join(__dirname, 'run.py');
const GiB = 1024 ** 3;
const gib = (bytes) => `${(bytes / GiB).toFixed(1)} GiB`;

function inspect(mode = 'diagnose') {
  const profileOnly = mode === 'profile';
  if (process.platform === 'linux') {
    const result = spawnSync('python3', [runner, mode], {
      encoding: 'utf8',
      timeout: profileOnly ? 1500 : 3500
    });
    if (result.status === 0) return JSON.parse(result.stdout);
    if (!profileOnly && result.error?.code !== 'ENOENT') {
      throw new Error(
        result.stderr?.trim() || result.error?.message || 'Memory diagnostics failed'
      );
    }
  }
  return {
    supported: false,
    hostTotalBytes: totalmem(),
    availableBytes: freemem(),
    reason: process.platform === 'linux' ? 'Linux queue needs python3' : 'Local queue is Linux-only'
  };
}

function installReport() {
  const report = inspect('profile');
  const ram = gib(report.hostTotalBytes);
  console.log(
    report.supported
      ? `[gx] Detected ${ram} RAM; adaptive queue: up to ${report.maxJobs} heavy jobs (${gib(report.totalBytes)} effective RAM).`
      : `[gx] Detected ${ram} RAM; ${report.reason}.`
  );
}

const SHELL_TOOLS = 'Bash|exec_command|shell_command|local_shell|shell';

// Every Claude Code and Codex config on this account, including cue profile runtimes.
function agentConfigFiles(home, env) {
  const claude = [path.join(home, '.claude', 'settings.json')];
  if (env.CLAUDE_CONFIG_DIR) claude.push(path.join(env.CLAUDE_CONFIG_DIR, 'settings.json'));
  const codex = [path.join(env.CODEX_HOME || path.join(home, '.codex'), 'hooks.json')];
  const runtime = path.join(home, '.config', 'cue', 'runtime');
  let profiles = [];
  try {
    profiles = fs.readdirSync(runtime);
  } catch (_error) {
    // No cue runtimes on this machine.
  }
  for (const profile of profiles) {
    claude.push(path.join(runtime, profile, 'claude', 'settings.json'));
    codex.push(path.join(runtime, profile, 'codex', 'hooks.json'));
  }
  // cue rebuilds runtime settings from these account files, so they need the hook too.
  try {
    const accounts = path.join(home, '.claude-accounts');
    for (const account of fs.readdirSync(accounts)) claude.push(path.join(accounts, account, 'settings.json'));
  } catch (_error) {
    // No cue accounts on this machine.
  }
  const unique = (files) => [...new Set(files.map((file) => path.resolve(file)))];
  return { claude: unique(claude), codex: unique(codex) };
}

const HEAVY_HOOK_PATTERN = /skill_guard\.py['"]?\s+--heavy-only/;
const isHeavyHook = (hook) => HEAVY_HOOK_PATTERN.test(String((hook && hook.command) || ''));

function withHeavyHook(config, command) {
  const hooks = config.hooks && typeof config.hooks === 'object' ? config.hooks : {};
  const groups = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  // Drop older registrations (blocking or another checkout's path), keep everything else.
  const kept = groups
    .map((group) => ({
      ...group,
      hooks: (group.hooks || []).filter(
        (hook) => !isHeavyHook(hook)
      ),
    }))
    .filter((group) => group.hooks.length);
  const entry = { matcher: SHELL_TOOLS, hooks: [{ type: 'command', command, timeout: 5 }] };
  return { ...config, hooks: { ...hooks, PreToolUse: [entry, ...kept] } };
}

/** How many existing agent configs carry the heavy-job hook, and which ones do not. */
function heavyHookCoverage({ home = homedir(), env = process.env } = {}) {
  const files = agentConfigFiles(home, env);
  const coverage = {};
  for (const kind of ['claude', 'codex']) {
    const missing = [];
    let total = 0;
    for (const file of files[kind]) {
      if (!fs.existsSync(file)) continue;
      total += 1;
      let covered = false;
      try {
        const groups = JSON.parse(fs.readFileSync(file, 'utf8'))?.hooks?.PreToolUse;
        covered = Array.isArray(groups) && groups.some((group) => (group?.hooks || []).some(isHeavyHook));
      } catch (_error) {
        // Unreadable or invalid JSON counts as not covered.
      }
      if (!covered) missing.push(file);
    }
    coverage[kind] = { covered: total - missing.length, total, missing };
  }
  return coverage;
}

function writeJsonAtomic(file, value) {
  const temporary = `${file}.gx-${process.pid}.tmp`;
  const mode = fs.statSync(file).mode & 0o777;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.renameSync(temporary, file);
}

/** Register the heavy-job guard in every agent config so direct builds and tests queue. */
function installHeavyHooks({ home = homedir(), env = process.env, source } = {}) {
  const hookDir = path.join(home, '.local', 'share', 'gitguardex', 'hooks');
  const hook = path.join(hookDir, 'skill_guard.py');
  const from = source || path.join(CHECKOUT_ROOT, '.claude', 'hooks', 'skill_guard.py');
  if (fs.existsSync(from)) {
    fs.mkdirSync(hookDir, { recursive: true, mode: 0o700 });
    // Beside it, then renamed: a copy that fails on a full disk takes the old file with it, and without this file every
    // session's commands are refused.
    writeIfChanged(hook, fs.readFileSync(from, 'utf8'), 0o600);
    fs.chmodSync(hook, 0o600);
  } else if (!fs.existsSync(hook)) {
    throw new Error(`No skill_guard.py to install: run this from a gitguardex checkout (${from} is missing)`);
  }
  const python = spawnSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim() || 'python3';
  const base = `${JSON.stringify(python)} ${JSON.stringify(hook)} --heavy-only`;
  const results = [];
  const files = agentConfigFiles(home, env);
  for (const [kind, command] of [['claude', `${base} --rewrite`], ['codex', `${base} --rewrite-codex`]]) {
    for (const file of files[kind]) {
      if (!fs.existsSync(file)) continue;
      try {
        const before = fs.readFileSync(file, 'utf8');
        const next = withHeavyHook(JSON.parse(before), command);
        if (`${JSON.stringify(next, null, 2)}\n` === before) {
          results.push({ file, status: 'unchanged' });
        } else {
          writeJsonAtomic(file, next);
          results.push({ file, status: 'updated' });
        }
      } catch (error) {
        results.push({ file, status: 'skipped', reason: error.message });
      }
    }
  }
  return { hook, results };
}

const GUARD_UNIT = 'gx-build-memory-guard';
const guardScript = path.join(__dirname, 'memory-guard.sh');

function guardUnits(script, logFile = guardLogFile()) {
  return {
    service: [
      '[Unit]',
      'Description=GitGuardex host memory guard: stop builds, tests and Codex jobs before the OOM killer',
      '',
      '[Service]',
      'Type=oneshot',
      // A oneshot has no start timeout by default; a hung tick would stall the timer.
      'TimeoutStartSec=30s',
      // Escape systemd specifiers (%) and environment references ($) in the path.
      `ExecStart=/usr/bin/env bash ${JSON.stringify(script).replace(/%/g, '%%').replace(/\$/g, '$$$$')}`,
      // The log path mem-doctor reads, fixed at install time (Environment= expands only %).
      `Environment=${JSON.stringify(`GX_GUARD_LOG=${logFile}`).replace(/%/g, '%%')}`,
      '',
    ].join('\n'),
    timer: [
      '[Unit]',
      'Description=Run the GitGuardex host memory guard every 5 seconds',
      '',
      '[Timer]',
      'OnStartupSec=10s',
      'OnUnitInactiveSec=5s',
      'AccuracySec=1s',
      `Unit=${GUARD_UNIT}.service`,
      '',
      '[Install]',
      'WantedBy=timers.target',
      '',
    ].join('\n'),
  };
}

const HOOKS_UNIT = 'gx-heavy-hooks';
const gxBin = path.join(__dirname, '..', '..', 'bin', 'multiagent-safety.js');
// Escape systemd specifiers (%) and environment references ($) in a quoted word.
const unitWord = (value) => JSON.stringify(value).replace(/%/g, '%%').replace(/\$/g, '$$$$');

// The user manager does not see the shell's config dirs: carry them into the hooks service,
// or configs under a custom CLAUDE_CONFIG_DIR/CODEX_HOME would never get the hook.
const HOOK_ENV = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME'];

function hooksUnits(bin = gxBin, env = {}) {
  // Environment= expands specifiers (%) but not $: escape only %.
  const environment = HOOK_ENV.filter((name) => env[name]).map(
    (name) => `Environment=${JSON.stringify(`${name}=${env[name]}`).replace(/%/g, '%%')}`
  );
  return {
    service: [
      '[Unit]',
      'Description=GitGuardex: keep the heavy-job hook in every Claude Code and Codex config',
      '',
      '[Service]',
      'Type=oneshot',
      'TimeoutStartSec=60s',
      ...environment,
      `ExecStart=${unitWord(process.execPath)} ${unitWord(bin)} mem-doctor --install-hooks --quiet`,
      '',
    ].join('\n'),
    timer: [
      '[Unit]',
      'Description=Re-install the GitGuardex heavy-job hook into new agent configs',
      '',
      '[Timer]',
      'OnBootSec=2min',
      'OnUnitActiveSec=15min',
      `Unit=${HOOKS_UNIT}.service`,
      '',
      '[Install]',
      'WantedBy=timers.target',
      '',
    ].join('\n'),
  };
}

function writeIfChanged(file, content, mode) {
  let before = null;
  try {
    before = fs.readFileSync(file, 'utf8');
  } catch (_error) {
    // New file.
  }
  if (before === content) return 'unchanged';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.gx-${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, content, { mode });
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  return before === null ? 'created' : 'updated';
}

const systemctlUser = (...args) =>
  spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8', timeout: 10000 });

/** Install the host memory guard as a systemd user timer (replaces an older gx-build-memory-guard). */
function installMemoryGuard({ home = homedir(), env = process.env, systemctl = systemctlUser, source = guardScript, hooksTimer = false } = {}) {
  const script = path.join(home, '.local', 'share', 'gitguardex', 'memory-guard.sh');
  const unitDir = path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'systemd', 'user');
  const units = guardUnits(script, guardLogFile(env, home));
  const results = [
    [script, writeIfChanged(script, fs.readFileSync(source, 'utf8'), 0o755)],
    [path.join(unitDir, `${GUARD_UNIT}.service`), writeIfChanged(path.join(unitDir, `${GUARD_UNIT}.service`), units.service, 0o644)],
    [path.join(unitDir, `${GUARD_UNIT}.timer`), writeIfChanged(path.join(unitDir, `${GUARD_UNIT}.timer`), units.timer, 0o644)],
  ].map(([file, status]) => ({ file, status }));
  fs.chmodSync(script, 0o755);
  const enable = [['daemon-reload'], ['enable', '--now', `${GUARD_UNIT}.timer`]];
  if (hooksTimer) {
    // A second user timer re-installs the heavy-job hook into agent configs created later.
    const hooks = hooksUnits(gxBin, env);
    for (const kind of ['service', 'timer']) {
      const file = path.join(unitDir, `${HOOKS_UNIT}.${kind}`);
      results.push({ file, status: writeIfChanged(file, hooks[kind], 0o644) });
    }
    enable.push(['enable', '--now', `${HOOKS_UNIT}.timer`]);
  }
  for (const args of enable) {
    const result = systemctl(...args);
    if (result.status !== 0) {
      const detail = (result.stderr || result.error?.message || '').trim();
      throw new Error(`systemctl --user ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`);
    }
  }
  return { script, results };
}

/** Self-heal timer for the heavy-job hook; installed by an explicit `gx mem-doctor --install-hooks`. */
function installHooksTimer({ home = homedir(), env = process.env, systemctl = systemctlUser } = {}) {
  const unitDir = path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'systemd', 'user');
  const hooks = hooksUnits(gxBin, env);
  const results = ['service', 'timer'].map((kind) => {
    const file = path.join(unitDir, `${HOOKS_UNIT}.${kind}`);
    return { file, status: writeIfChanged(file, hooks[kind], 0o644) };
  });
  for (const args of [['daemon-reload'], ['enable', '--now', `${HOOKS_UNIT}.timer`]]) {
    const result = systemctl(...args);
    if (result.status !== 0) {
      const detail = (result.stderr || result.error?.message || '').trim();
      return { results, error: `systemctl --user ${args.join(' ')} failed${detail ? `: ${detail}` : ''}` };
    }
  }
  return { results };
}

function guardLogFile(env = process.env, home = homedir()) {
  return (
    env.GX_GUARD_LOG ||
    path.join(env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'gitguardex', 'memory-guard.log')
  );
}

/** Last stops and pressure snapshots the host memory guard recorded. */
function guardLogTail(count = 5, file = guardLogFile()) {
  try {
    return { file, lines: fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-count) };
  } catch (_error) {
    return { file, lines: [] };
  }
}

function memoryGuardStatus(systemctl = systemctlUser) {
  if (process.platform !== 'linux') return 'unsupported';
  const result = systemctl('is-active', `${GUARD_UNIT}.timer`);
  return result.status === 0 ? 'active' : (result.stdout || '').trim() || 'unavailable';
}

function memDoctor(args) {
  if (args[0] === '--install-guard' && args.length === 1) {
    if (process.platform !== 'linux') throw new Error('The host memory guard needs Linux with a systemd user manager');
    const { script, results } = installMemoryGuard();
    console.log(`[gx] Host memory guard: ${script}`);
    for (const { file, status } of results) console.log(`  ${status.padEnd(9)} ${file}`);
    console.log(`[gx] ${GUARD_UNIT}.timer is active: every 5s it stops builds, tests, then Codex jobs when free RAM runs critically low (3.5 GiB on 32 GiB hosts, scaled to RAM)`);
    console.log(`[gx] and raises a desktop alarm. Tune with GX_GUARD_CRITICAL_MIB / GX_GUARD_NOTIFY_MIB (systemctl --user edit ${GUARD_UNIT}.service, Environment=).`);
    return;
  }
  if (args[0] === '--remove-hooks-timer' && args.length === 1) {
    // Opt-out: stop re-adding the hook (e.g. after removing it from a config on purpose).
    for (const cmd of [['disable', '--now', `${HOOKS_UNIT}.timer`]]) systemctlUser(...cmd);
    const unitDir = path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'systemd', 'user');
    for (const kind of ['service', 'timer']) fs.rmSync(path.join(unitDir, `${HOOKS_UNIT}.${kind}`), { force: true });
    systemctlUser('daemon-reload');
    console.log(`[gx] ${HOOKS_UNIT}.timer removed; configs keep the hook until you edit them.`);
    return;
  }
  const quiet = args.length === 2 && args.includes('--quiet');
  if (args[0] === '--install-hooks' && (args.length === 1 || (quiet && args[1] === '--quiet'))) {
    const { hook, results } = installHeavyHooks();
    // Only an explicit, interactive --install-hooks (consent to config edits) sets up the self-heal timer.
    const timer = !quiet && process.platform === 'linux' ? installHooksTimer() : null;
    // Quiet (the timer): stay silent only when nothing changed; skipped/failed configs reach the journal.
    if (quiet && results.every(({ status }) => status === 'unchanged')) return;
    console.log(`[gx] Heavy-job guard: ${hook}`);
    for (const { file, status, reason } of results) {
      console.log(`  ${status.padEnd(9)} ${file}${reason ? ` (${reason})` : ''}`);
    }
    console.log('[gx] Claude Code queues supported foreground builds and tests automatically. In Codex, use gx run-heavy -- <command>.');
    console.log('[gx] Running sessions pick this up on their next start (Codex: accept the hook once via /hooks).');
    if (timer?.error) console.log(`[gx] ${HOOKS_UNIT}.timer not installed: ${timer.error}`);
    else if (timer) console.log(`[gx] ${HOOKS_UNIT}.timer re-runs 'gx mem-doctor --install-hooks --quiet' 2 min after boot and every 15 min, so new agent configs get the hook too (opt out: gx mem-doctor --remove-hooks-timer).`);
    return;
  }
  if (args.length && (args.length !== 1 || args[0] !== '--json')) {
    throw new Error('Usage: gx mem-doctor [--json | --install-hooks [--quiet] | --install-guard | --remove-hooks-timer]');
  }
  const report = { ...inspect(), memoryGuard: memoryGuardStatus(), heavyHookCoverage: heavyHookCoverage() };
  report.compressedSwap = report.supported ? compressedSwap(report.hostTotalBytes) : null;
  if (args[0] === '--json') {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(
    `RAM: ${gib(report.availableBytes)} ${report.supported ? 'available' : 'free'} / ${gib(report.totalBytes ?? report.hostTotalBytes)} total`
  );
  const { claude, codex } = report.heavyHookCoverage;
  const hooked = claude.covered + codex.covered;
  const configs = claude.total + codex.total;
  console.log(
    `Heavy-job hook: ${hooked}/${configs} agent configs${hooked < configs ? ' (run gx mem-doctor --install-hooks)' : ''}`
  );
  if (!report.supported) {
    console.log(report.reason);
    return;
  }
  console.log(`Swap: ${gib(report.swapFreeBytes)} free / ${gib(report.swapTotalBytes)} total`);
  if (report.compressedSwap) console.log(compressedSwapLine(report.compressedSwap));
  console.log(
    report.enabled
      ? `Heavy jobs: ${report.activeJobs}/${report.maxJobs} busy, ${report.admissibleJobs} can start now; ${gib(report.reserveBytes)} RAM reserved`
      : 'Heavy-job queue disabled'
  );
  console.log(
    `Memory pressure (10s): some ${report.pressureAvg10.some ?? 'n/a'}%, full ${report.pressureAvg10.full ?? 'n/a'}%`
  );
  console.log(
    `Host memory guard: ${report.memoryGuard}${['active', 'unsupported'].includes(report.memoryGuard) ? '' : ' (run gx mem-doctor --install-guard)'}`
  );
  const recent = guardLogTail();
  if (recent.lines.length) {
    console.log(`Guard log (${recent.file}), latest:`);
    for (const line of recent.lines) console.log(`  ${line}`);
  }
  console.log(
    `systemd worker scope: ${report.scopeAvailable ? `available, MemoryHigh ${gib(report.memoryHighBytes)}, MemoryMax ${gib(report.memoryMaxBytes)}, MemorySwapMax ${gib(report.memorySwapMaxBytes)} per job` : 'unavailable'} (${report.scopeRequired ? 'required' : 'optional'})`
  );
}

const duration = (seconds) =>
  seconds == null ? '?' : seconds < 60 ? `${seconds} s` : seconds < 3600 ? `${Math.floor(seconds / 60)} min` : `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;

/** One printable line from process data: other sessions' arguments must not control this terminal. */
function printable(text, width) {
  const line = [...text.replace(/[\p{C}\s]+/gu, ' ').trim()];
  return line.length > width ? `${line.slice(0, width - 1).join('')}…` : line.join('');
}

/** The end of a path names the worktree or app, so cut the start. */
function shortDirectory(directory, width = 60) {
  if (!directory) return '?';
  const home = homedir();
  const short = directory === home || directory.startsWith(`${home}/`) ? `~${directory.slice(home.length)}` : directory;
  const text = [...printable(short, Infinity)];
  return text.length > width ? `…${text.slice(1 - width).join('')}` : text.join('');
}

function waitReason(job) {
  if (job.reason === 'turn') return `#${job.behind} to go first`;
  if (job.reason === 'slot') return 'a free slot';
  if (job.reason === 'new') return 'its first check';
  if (job.reason === 'cpu') return 'the processor to be less busy';
  if (job.reason === 'memory') return `${gib(job.missingBytes)} more free RAM`;
  if (job.reason === 'priority') return `its project's priority task${job.mark ? ` (${printable(path.basename(job.mark), 40)})` : ''}`;
  return 'nothing, starts now';
}

/** The queue report as text lines. */
function queueLines(report) {
  const lines = [
    `Heavy jobs: ${report.running.length}/${report.maxJobs} running, ${report.waiting.length + report.held.length} waiting`,
    `RAM: ${gib(report.availableBytes)} available, ${gib(report.reserveBytes)} of it always kept free`
  ];
  const add = (mark, job, facts) => {
    lines.push(`  ${mark} ${job.command ? printable(job.command.join(' '), 90) : '(just starting, no details yet)'}`);
    if (!job.command) return; // its memory scope is still being set up
    lines.push(`      ${shortDirectory(job.directory)}`);
    lines.push(`      ${facts.filter(Boolean).join(' · ')}${job.pid ? ` · pid ${job.pid}` : ''}`);
  };
  if (report.running.length) lines.push('', 'Running');
  for (const job of report.running) {
    add('▶', job, [`for ${duration(job.seconds)}`, job.usedBytes != null && `uses ${gib(job.usedBytes)}`]);
  }
  if (report.waiting.length || report.held.length) lines.push('', 'Waiting');
  for (const job of report.waiting) {
    add(`#${job.position}`, job, [`waits for ${waitReason(job)}`, `in line ${duration(job.seconds)}`, `needs ${gib(job.estimatedBytes)}`]);
  }
  for (const job of report.held) add('-', job, [`waits for ${waitReason(job)}`, `for ${duration(job.seconds)}`]);
  return lines;
}

const STATUS_TIMEOUT_MS = 8000;
const STATUS_MAX_BYTES = 64 * 1024;
const STATUS_EVERY_MS = 10000;

/** A config value as words, like Python's shlex.split in run.py; [] when a quote is left open. */
function shellWords(text) {
  const word = /\s*((?:[^\s'"\\]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S])+)/y;
  const words = [];
  let end = 0;
  for (let match = word.exec(text); match; match = word.exec(text)) {
    words.push(
      match[1].replace(
        /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/g,
        (_, single, double, bare) => single ?? double?.replace(/\\(["\\])/g, '$1') ?? bare
      )
    );
    end = word.lastIndex;
  }
  return text.slice(end).trim() ? [] : words;
}

/**
 * The check server's status script, or null when none is configured or this branch does not have the file.
 * `git config guardex.heavyRemoteStatus "<script> [args]"`: local config only, a script inside the repository.
 */
function statusScript() {
  if (process.env.GUARDEX_HEAVY_REMOTE === '0') return null;
  const git = (...args) => {
    const result = spawnSync('git', args, { encoding: 'utf8', timeout: 5000 });
    return result.status === 0 ? result.stdout.trim() : '';
  };
  const [script, ...args] = shellWords(git('config', '--local', '--get', 'guardex.heavyRemoteStatus'));
  const top = script ? git('rev-parse', '--show-toplevel') : '';
  if (!top) return null;
  let program = path.resolve(top, script);
  let inside = path.relative(top, program);
  if (fs.existsSync(program)) {
    program = fs.realpathSync(program); // a link may lead out of the repository
    inside = path.relative(fs.realpathSync(top), program);
  }
  const outside = inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside);
  if (!outside && !fs.existsSync(program)) return null;
  return { program: outside ? null : program, args, top };
}

/** The script's answer with only the known fields, all printable; null when it is not the agreed JSON. */
function serverStatus(output) {
  const line = output.trim();
  if (line.includes('\n')) return null;
  let data;
  try {
    data = JSON.parse(line);
  } catch (_error) {
    return null;
  }
  const clean = (text) => printable(text, 200);
  const jobs = (list) =>
    Array.isArray(list) &&
    list.every((job) => typeof job?.command === 'string' && Number.isFinite(job.seconds) && job.seconds >= 0)
      ? list.map((job) => ({
          command: clean(job.command),
          head: typeof job.head === 'string' ? clean(job.head) : '',
          seconds: Math.floor(job.seconds)
        }))
      : null;
  if (typeof data?.name !== 'string' || !Number.isInteger(data.places) || data.places < 0) return null;
  const running = jobs(data.running);
  const waiting = jobs(data.waiting);
  return running && waiting ? { name: clean(data.name), places: data.places, running, waiting } : null;
}

/**
 * Ask the check server: null when not configured. The script starts at once, so it runs beside the
 * local report; the returned function gives a promise of its status or { error }, which never rejects.
 */
function askServer() {
  const script = statusScript();
  if (!script) return null;
  const failed = { error: 'no answer' };
  const limit = Number(process.env.GUARDEX_HEAVY_REMOTE_STATUS_TIMEOUT_MS) || STATUS_TIMEOUT_MS;
  const started = Date.now();
  const none = () => Promise.resolve(failed);
  if (!script.program) return none;
  let child;
  try {
    // Its own process group, so that a timeout also stops what the script started (ssh).
    child = spawn(script.program, script.args, { cwd: script.top, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (_error) {
    return none;
  }
  const chunks = [];
  let size = 0;
  let settle;
  const answer = new Promise((resolve) => {
    settle = resolve;
  });
  const stop = () => {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
    } catch (_error) {
      // Already gone.
    }
  };
  // Ctrl+C does not reach another process group by itself.
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const interrupted = (signal) => {
    stop();
    for (const name of signals) process.off(name, interrupted);
    process.kill(process.pid, signal);
  };
  for (const name of signals) process.on(name, interrupted);
  const timers = [];
  let done = false;
  const finish = (value) => {
    if (done) return;
    done = true;
    for (const timer of timers) clearTimeout(timer);
    for (const name of signals) process.off(name, interrupted);
    child.stdout?.destroy();
    child.unref();
    settle(value);
  };
  const end = (code) => finish((code === 0 && serverStatus(Buffer.concat(chunks).toString('utf8'))) || failed);
  const giveUp = () => {
    stop();
    finish(failed);
  };
  child.on('error', giveUp);
  child.stdout?.on('data', (chunk) => {
    size += chunk.length;
    if (size > STATUS_MAX_BYTES) giveUp();
    else chunks.push(chunk);
  });
  child.on('close', end);
  // A process left behind may hold the output open: do not wait for it.
  child.on('exit', (code) => timers.push(setTimeout(() => end(code), 100)));
  // The local report blocks this process, so the clock is set when the caller asks for the answer:
  // one that came meanwhile is read before the time is up.
  const wait = () => {
    if (!done) timers.push(setTimeout(giveUp, Math.max(200, limit - (Date.now() - started))));
    return answer;
  };
  wait.cancel = giveUp;
  return wait;
}

/** The check server's section of the queue report. */
function serverLines(server, localWaiting) {
  if (server.error) return ['', `Check server: ${server.error}`];
  const { name, places, running, waiting } = server;
  const lines = ['', `Check server ${name}: ${running.length}/${places} running, ${waiting.length} waiting`];
  for (const job of running) {
    lines.push(`  ▶ ${printable(job.command, 90)}`);
    lines.push(`      ${[job.head.slice(0, 12), `for ${duration(job.seconds)}`].filter(Boolean).join(' · ')}`);
  }
  if (localWaiting && running.length < places) lines.push('  It has a free place while jobs wait here.');
  return lines;
}

function queue(args = []) {
  const flag = args[0];
  if (args.length > 1 || (flag && !['--json', '--watch'].includes(flag))) throw new Error('Usage: gx queue [--json | --watch]');
  let asked = Date.now();
  let pending = askServer();
  let report;
  try {
    report = inspect('queue');
  } catch (error) {
    pending?.cancel?.(); // nobody will ask for the answer: do not let the script keep gx open
    throw error;
  }
  const text = (current, server) => [
    ...(current.supported ? queueLines(current) : [current.reason]),
    ...(server ? serverLines(server, current.waiting?.length) : [])
  ];
  if (flag !== '--watch' || !report.supported) {
    const print = (server) => {
      if (flag === '--json') console.log(JSON.stringify(server ? { ...report, checkServer: server } : report, null, 2));
      else console.log(text(report, server).join('\n'));
    };
    return pending ? pending().then(print) : print();
  }
  let server = null;
  const listen = () => {
    const request = pending;
    if (!request) {
      server = null;
      return;
    }
    request().then((answer) => {
      server = answer;
      pending = null;
    });
  };
  const draw = (current) => {
    const rows = text(current, server);
    const room = (process.stdout.rows || Infinity) - 2;
    const shown = rows.length > room ? [...rows.slice(0, room - 1), `… ${rows.length - room + 1} more lines`] : rows;
    if (process.stdout.isTTY) process.stdout.write('\x1b[H\x1b[2J');
    console.log(`${shown.join('\n')}\n${new Date().toLocaleTimeString()} · Ctrl+C to leave`);
  };
  draw(report);
  listen();
  setInterval(() => {
    try {
      // The server is asked far less often than the local line is read.
      if (!pending && Date.now() - asked >= STATUS_EVERY_MS) {
        asked = Date.now();
        pending = askServer();
        listen();
      }
      draw(inspect('queue'));
    } catch (error) {
      console.error(`[gx] ${error.message}`); // a busy machine can miss one refresh
    }
  }, 2000);
}

function remoteOnly() {
  if (process.env.GUARDEX_HEAVY_LOCAL === '0') return true;
  const xdg = process.env.XDG_CONFIG_HOME || '';
  const config = path.isAbsolute(xdg) ? xdg : path.join(homedir(), '.config');
  try {
    const bytes = fs.readFileSync(path.join(config, 'gitguardex', 'heavy.env'));
    const settings = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return settings.split(/[\r\n\v\f\x1c-\x1e\x85\u2028\u2029]/).some((line) => line.trim() === 'GUARDEX_HEAVY_LOCAL=0');
  } catch (error) {
    return error.code !== 'ENOENT';
  }
}

function heavyInvocation(command, args, executionSeconds) {
  const remote = remoteOnly();
  const strict = remote || process.env.GUARDEX_HEAVY_REQUIRE_SCOPE === '1';
  if (remote || (process.platform === 'linux' && (strict || process.env.GUARDEX_HEAVY_QUEUE !== '0'))) {
    const budget = executionSeconds ? ['--run-timeout', String(executionSeconds)] : [];
    return { command: 'python3', args: [runner, ...budget, '--', command, ...args], queued: true, strict };
  }
  return { command, args };
}

function needsPythonFallback(result, invocation) {
  return (
    !invocation.strict &&
    invocation.command === 'python3' &&
    invocation.args[0] === runner &&
    result.error?.code === 'ENOENT' &&
    result.error.path === 'python3'
  );
}

/** Full path of an executable on PATH, or null. */
function onPath(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const file = path.join(dir || '.', name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      // not here
    }
  }
  return null;
}

async function runHeavy(args) {
  if (args[0] !== '--' || !args[1]) throw new Error('Usage: gx run-heavy -- <command> [args...]');
  const [, command, ...commandArgs] = args;
  const invocation = heavyInvocation(command, commandArgs);
  if (invocation.queued) require('../overlap').overlapHint();
  // Become the Python waiter instead of keeping an idle Node process next to it: dozens of
  // agents can wait at once, and their launchers take memory away from the jobs they wait for.
  const python = invocation.queued && typeof process.execve === 'function' ? onPath('python3') : null;
  if (python) {
    process.removeAllListeners('warning'); // execve is still marked experimental
    try {
      process.execve(python, ['python3', ...invocation.args], process.env);
    } catch {
      // Could not switch: wait for a child process instead, as older Node versions do.
    }
  }
  function launch({ command, args }) {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: 'inherit' });
      const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
      const forward = (signal) => child.kill(signal);
      for (const signal of signals) process.on(signal, forward);
      child.once('error', reject);
      child.once('close', (code, signal) => {
        for (const name of signals) process.off(name, forward);
        resolve(code ?? (signal ? 128 + constants.signals[signal] : 1));
      });
    });
  }
  try {
    process.exitCode = await launch(invocation);
  } catch (error) {
    if (!needsPythonFallback({ error }, invocation)) throw error;
    console.error('[gx] python3 unavailable; running without the local memory queue.');
    process.exitCode = await launch({ command, args: commandArgs });
  }
}

module.exports = {
  remoteOnly,
  installReport,
  installHeavyHooks,
  heavyHookCoverage,
  installMemoryGuard,
  installHooksTimer,
  hooksUnits,
  memoryGuardStatus,
  writeIfChanged,
  guardLogTail,
  memDoctor,
  queue,
  queueLines,
  serverLines,
  runHeavy,
  heavyInvocation,
  needsPythonFallback,
};
