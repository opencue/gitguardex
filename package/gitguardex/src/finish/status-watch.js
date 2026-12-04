const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { resolveRepoRoot } = require('../git');
const { FINISH_RUN_ID_RE, primaryCheckout } = require('./event-location');
const { finishEventDirectory, readEventTail, readEventHistory } = require('./events');
const { formatElapsed } = require('./heartbeat');

const FAILURE_MAX_AGE_MS = 60_000;
const PID_PROBE_BUDGET = 40;
const VISIBLE_STATES = new Set(['running', 'complete', 'skipped']);
const FINISHED = Symbol('finished');

function ownsJournal({ pid, file }, signal) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code !== 'EPERM') return false;
  }
  if (process.platform === 'linux') {
    // The writer holds the journal open for its lifetime.
    const descriptors = `/proc/${pid}/fd`;
    return fs.readdirSync(descriptors).some((fd) => {
      try {
        if (fs.readlinkSync(path.join(descriptors, fd)) !== file) return false;
        const info = fs.readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8');
        const flags = Number.parseInt(info.match(/^flags:\s+([0-7]+)/m)?.[1], 8);
        return (
          (flags & fs.constants.O_APPEND) !== 0 &&
          (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) !== 0
        );
      } catch {
        return false; // The descriptor may have closed during the scan.
      }
    });
  }
  // macOS lacks /proc; a live PID alone cannot establish ownership.
  return new Promise((resolve) =>
    execFile(
      'lsof',
      ['-nP', '-a', '-p', String(pid), '+fG', '-FfaG', '--', file],
      {
        encoding: 'utf8',
        env: { ...process.env, PATH: '/usr/bin:/usr/sbin:/usr/local/bin:/usr/local/sbin' },
        timeout: 500,
        killSignal: 'SIGKILL',
        signal
      },
      (error, stdout) => {
        resolve(
          !error &&
            stdout.split(/^f/m).some((descriptor) => {
              const flags = Number.parseInt(descriptor.match(/^G0x([0-9a-f]+)/im)?.[1], 16);
              return /^a[wu]$/m.test(descriptor) && (flags & fs.constants.O_APPEND) !== 0;
            })
        );
      }
    )
  );
}

function displayText(value, maxLength) {
  return typeof value === 'string'
    ? value
        .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLength)
    : '';
}

function clipWatchLine(line, width) {
  let text = '';
  let columns = 0;
  for (const char of line) {
    // Reserve two cells for non-ASCII characters, including wide glyphs.
    const cells = char.codePointAt(0) < 128 ? 1 : 2;
    if (columns + cells > width) {
      return (columns === width ? [...text].slice(0, -1).join('') : text) + '…';
    }
    text += char;
    columns += cells;
  }
  return text;
}

function summarizeRun(events, now, snapshot) {
  let latest;
  let failure;
  let failed;
  let preflightFailed;
  let lastHeartbeatAt;
  const stages = new Map();
  for (const event of events) {
    if (typeof event.timestamp !== 'string') continue;
    const timestamp = Date.parse(event.timestamp);
    if (!Number.isFinite(timestamp)) continue;
    if (event.state === 'finished') return FINISHED;
    if (event.kind === 'preflight-test-summary') {
      const age = now - timestamp;
      if (event.stage === 'preflight' && event.state === 'failed') {
        if (snapshot && age <= FAILURE_MAX_AGE_MS) {
          const nextChange = age < -5_000 ? timestamp - 5_000 : timestamp + FAILURE_MAX_AGE_MS + 1;
          snapshot.validUntil = Math.min(snapshot.validUntil, nextChange);
        }
        if (age < -5_000) continue;
        failure = null;
        preflightFailed = true;
        stages.delete('preflight');
        if (latest?.stage === 'preflight') latest = null;
        if (age > FAILURE_MAX_AGE_MS) continue;
        const failureDetail = displayText(event.detail, 680);
        if (!failureDetail) continue;
        failure = {
          runId: event.runId,
          stage: 'preflight',
          state: 'failed',
          index: 2,
          total: 8,
          label: 'Local preflight',
          updatedAt: event.timestamp,
          stageStartedAt: null,
          waitingFor: null,
          failureDetail
        };
      }
      continue;
    }
    if (failed) continue;
    if (
      typeof event.stage !== 'string' ||
      !event.stage.trim() ||
      !Number.isSafeInteger(event.index) ||
      !Number.isSafeInteger(event.total) ||
      event.index < 1 ||
      event.index > event.total ||
      !displayText(event.label, 80)
    )
      continue;
    if (event.state === 'failed' || event.kind === 'guard-failure') {
      if (event.stage === 'preflight' && event.kind !== 'guard-failure') {
        preflightFailed = true;
        stages.delete('preflight');
        if (latest?.stage === 'preflight') latest = null;
      } else {
        failed = true;
      }
      continue;
    }
    if (!VISIBLE_STATES.has(event.state)) continue;
    const previous = stages.get(event.stage);
    if (event.kind === 'heartbeat') {
      if (event.stage === 'preflight' && preflightFailed) continue;
      if (previous && previous.state !== 'running') continue;
      lastHeartbeatAt = event.timestamp;
    }
    if (event.stage === 'preflight') {
      failure = null;
      preflightFailed = false;
    }
    const elapsed =
      event.kind === 'heartbeat' && Number.isFinite(event.elapsedMs)
        ? Math.max(0, event.elapsedMs)
        : 0;
    const startedAt = Math.min(
      timestamp - elapsed,
      previous?.state === 'running' ? previous.startedAt : timestamp
    );
    const waitingFor =
      displayText(event.detail, 180) ||
      (event.kind === 'heartbeat' ? previous?.waitingFor : null) ||
      null;
    if (!latest || timestamp >= Date.parse(latest.timestamp)) latest = event;
    stages.delete(event.stage);
    stages.set(event.stage, { ...event, startedAt, waitingFor });
  }
  if (failure) return { ...failure, lastHeartbeatAt: lastHeartbeatAt ?? null };
  if (failed) return null;
  const recentStages = [...stages.values()].reverse();
  const event =
    recentStages
      .filter((item) => item.state === 'running')
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0] || recentStages[0];
  if (!event) return null;
  return {
    runId: event.runId,
    stage: event.stage,
    state: event.state,
    index: event.index,
    total: event.total,
    label: displayText(event.label, 80),
    updatedAt: latest?.timestamp ?? event.timestamp,
    stageStartedAt: event.state === 'running' ? event.startedAt : null,
    lastHeartbeatAt: lastHeartbeatAt ?? null,
    waitingFor: event.state === 'running' ? event.waitingFor : null
  };
}

function createFinishStatusReader(repoRoot, signal) {
  const roots = [...new Set([repoRoot, primaryCheckout(repoRoot)])];
  let cursor = 0;
  let activeFiles = new Set();
  let histories = new Map();
  return async (now = Date.now()) => {
    const previousHistories = histories;
    histories = new Map();
    const candidates = [];
    let active = null;
    let activeFile;
    let recentFailure = null;
    let unknown = null;
    const probes = [];
    for (const root of roots) {
      try {
        const directory = finishEventDirectory(root);
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
          const id = entry.name.slice(0, -6);
          if (!FINISH_RUN_ID_RE.test(id)) continue;
          const [, time, processId] = id.split('-');
          const startedAt = Number.parseInt(time, 36);
          const pid = Number(processId);
          if (!Number.isSafeInteger(startedAt) || !Number.isSafeInteger(pid) || pid <= 0) continue;
          candidates.push({ root, id, startedAt, pid, file: path.join(directory, entry.name) });
        }
      } catch {
        continue;
      }
    }
    candidates.sort((a, b) => b.startedAt - a.startedAt || a.file.localeCompare(b.file));
    const selected = new Set(candidates.slice(0, 1));
    for (const candidate of candidates) {
      if (activeFiles.has(candidate.file)) selected.add(candidate);
    }
    for (
      let scanned = 0;
      scanned < candidates.length && selected.size < PID_PROBE_BUDGET;
      scanned += 1
    ) {
      cursor %= candidates.length;
      selected.add(candidates[cursor++]);
    }
    activeFiles = new Set();
    for (const candidate of candidates) {
      const { root, id, file } = candidate;
      const checkActive = selected.has(candidate);
      try {
        // Recent failures are eligible independently of the rotating PID budget.
        const stat = fs.lstatSync(file);
        const recent = now - Math.max(stat.mtimeMs, stat.ctimeMs) <= FAILURE_MAX_AGE_MS + 5_000;
        if (!checkActive && !recent) continue;
        const cached = previousHistories.get(file);
        const tail = cached ? null : readEventTail(root, id);
        let run = tail ? summarizeRun(tail.events, now) : cached.run;
        let historyLimited = false;
        if (cached || (tail.truncated && run !== FINISHED)) {
          const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
          const current = cached && now >= cached.readAt && now < cached.validUntil;
          let snapshot = cached;
          if (!current || cached.version !== version) {
            snapshot = { validUntil: Infinity, version, readAt: now };
            const result = readEventHistory(root, id, (history) =>
              summarizeRun(history, now, snapshot)
            );
            Object.assign(snapshot, result);
          }
          histories.set(file, snapshot);
          run = snapshot.run;
          historyLimited = snapshot.limited;
        }
        if (run === FINISHED) continue;
        if (run && historyLimited) run = { ...run, historyLimited: true };
        if (run?.state === 'failed') {
          if (!recentFailure || Date.parse(run.updatedAt) > Date.parse(recentFailure.updatedAt))
            recentFailure = run;
        } else if ((run || historyLimited) && checkActive) {
          probes.push({ id, file, run, owned: ownsJournal(candidate, signal) });
        }
      } catch {
        // Finish journals can rotate or disappear independently of each other.
      }
    }
    // Start the whole batch before waiting, then keep selection in journal order.
    const ownership = await Promise.allSettled(probes.map(({ owned }) => owned));
    if (signal?.aborted) return null;
    for (const [index, { id, file, run }] of probes.entries()) {
      if (ownership[index].status !== 'fulfilled' || !ownership[index].value) continue;
      // Reserve one retained slot for the displayed writer and half the probes for discovery.
      if (activeFiles.size < PID_PROBE_BUDGET / 2 - 2) activeFiles.add(file);
      if (!run) {
        unknown ??= { runId: id, state: 'unknown', historyLimited: true };
      } else if (!active || Date.parse(run.updatedAt) > Date.parse(active.updatedAt)) {
        active = run;
        activeFile = file;
      }
    }
    if (activeFile) activeFiles.add(activeFile);
    if (!active && unknown) return unknown;
    const run = active ?? recentFailure;
    if (!run) return null;
    const { stageStartedAt, ...status } = run;
    return {
      ...status,
      stageElapsedMs: stageStartedAt === null ? null : Math.max(0, now - stageStartedAt),
      lastHeartbeatAgeMs: run.lastHeartbeatAt
        ? Math.max(0, now - Date.parse(run.lastHeartbeatAt))
        : null
    };
  };
}

function renderFinishStatus(run, detailSeparator = ' · ', width = Infinity) {
  if (!run) return 'GITGUARDEX FINISH · no active run';
  const historyNote = run.historyLimited ? 'older history unchecked · ' : '';
  if (run.state === 'unknown') {
    return `GITGUARDEX FINISH · unknown stage${detailSeparator}older history unchecked`;
  }
  const heading = `GITGUARDEX FINISH ${run.index}/${run.total} · ${run.label}`;
  const heartbeatAge =
    run.lastHeartbeatAgeMs === null ? null : formatElapsed(run.lastHeartbeatAgeMs);
  const heartbeat = heartbeatAge === null ? 'not yet reported' : `${heartbeatAge} ago`;
  // UTF-8 byte length is a conservative cell estimate for the timing suffix.
  const summary = (suffix) => {
    const headingWidth = width - Buffer.byteLength(suffix) - 1;
    if (headingWidth >= 1) return clipWatchLine(heading, headingWidth) + suffix;
    const timing = suffix.replace(/^ (?:· )?/, '');
    if (Buffer.byteLength(timing) <= width || heartbeatAge === null) return timing;
    const lastHeartbeat = `heartbeat ${heartbeat}`;
    if (lastHeartbeat.length <= width) return lastHeartbeat;
    return heartbeat.length <= width ? heartbeat : heartbeatAge;
  };
  if (run.failureDetail) {
    const lastHeartbeat = run.lastHeartbeatAgeMs === null ? '' : ` · heartbeat ${heartbeat}`;
    return `${summary(` failed${lastHeartbeat}`)}${detailSeparator}${historyNote}${run.failureDetail}`;
  }
  const elapsed = run.stageElapsedMs === null ? '—' : formatElapsed(run.stageElapsedMs);
  const detail = run.state === 'running' ? run.waitingFor || 'wait reason not reported' : run.state;
  return `${summary(` · elapsed ${elapsed} · heartbeat ${heartbeat}`)}${detailSeparator}${historyNote}${detail}`;
}

async function watchFinishStatus({ target, json }) {
  if (process.platform === 'win32') throw new Error('gx status --watch: use WSL on Windows');
  const controller = new AbortController();
  const read = createFinishStatusReader(resolveRepoRoot(target), controller.signal);
  const stdout = process.stdout;
  const interactive = stdout.isTTY && !json;
  let drawn = false;
  const interrupt = () => {
    process.exitCode = 130;
    // A queued pipe write can keep the process alive even after aborting the loop.
    if (stdout.writableLength > 0) process.exit(130);
    controller.abort();
  };
  const onOutputError = (error) => {
    if (error.code !== 'EPIPE' && process.exitCode !== 130) process.exitCode = 1;
    controller.abort();
  };
  const write = (output) => new Promise((resolve) => stdout.write(output, resolve));
  process.once('SIGINT', interrupt);
  stdout.on('error', onOutputError);
  try {
    while (!controller.signal.aborted) {
      const run = await read();
      if (controller.signal.aborted) break;
      let output;
      if (interactive) {
        const width = Math.max(1, (stdout.columns || 80) - 1);
        const [summary, detail = ''] = renderFinishStatus(run, '\n  ', width).split('\n');
        const clip = (line) => clipWatchLine(line, width);
        output = `${drawn ? '\x1b[1A' : ''}\r\x1b[2K${clip(summary)}\n\r\x1b[2K${clip(detail)}`;
        drawn = true;
      } else {
        output = `${json ? JSON.stringify({ finish: run }) : renderFinishStatus(run)}\n`;
      }
      await write(output);
      await delay(1000, undefined, { signal: controller.signal });
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    process.removeListener('SIGINT', interrupt);
    if (interactive && process.exitCode === 130 && !stdout.destroyed) await write('\n');
    // A failed write's callback can run before the stream emits its error.
    await new Promise((resolve) => setImmediate(resolve));
    stdout.removeListener('error', onOutputError);
  }
}

module.exports = { clipWatchLine, createFinishStatusReader, renderFinishStatus, watchFinishStatus };
