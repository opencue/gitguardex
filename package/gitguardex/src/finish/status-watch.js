const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { resolveRepoRoot } = require('../git');
const { FINISH_RUN_ID_RE, primaryCheckout } = require('./event-location');
const {
  finishEventDirectory,
  readEventTail,
  readEventHistory,
  matchesWatchRecord
} = require('./events');
const { formatElapsed } = require('./heartbeat');

const FAILURE_MAX_AGE_MS = 60_000;
const PID_PROBE_BUDGET = 40;
const RECENT_READ_BUDGET = 40;
const WATCH_READ_BUDGET = 4 * 1024 * 1024;
const TTY_RESTORE_TIMEOUT_MS = 250;
const VISIBLE_STATES = new Set(['running', 'complete', 'skipped']);
const FINISHED = Symbol('finished');
const TERMINAL_FAILURE = Symbol('terminalFailure');
const STOPPED_PREFLIGHT = Symbol('stoppedPreflight');
const FAILURE_OFFSET = Symbol('failureOffset');

async function ownsJournal({ pid, file, stat }, signal) {
  let eperm = false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code !== 'EPERM') return false;
    eperm = true;
  }
  if (process.platform === 'linux') {
    // The writer holds the journal open for its lifetime.
    const descriptors = `/proc/${pid}/fd`;
    // When kill(pid, 0) returned EPERM the PID is owned by another user and cannot be our
    // writer. EACCES from /proc/<pid>/fd confirms this: return false so the probe loop marks
    // the journal inactive instead of leaving it perpetually unscanned (scanLimited forever).
    let entries;
    try {
      entries = fs.readdirSync(descriptors);
    } catch (error) {
      if (error.code === 'EACCES' && eperm) return false;
      throw error;
    }
    let probeError;
    for (const fd of entries) {
      try {
        const descriptor = path.join(descriptors, fd);
        if (fs.readlinkSync(descriptor) !== file) continue;
        const info = fs.readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8');
        const flags = Number.parseInt(info.match(/^flags:\s+([0-7]+)/m)?.[1], 8);
        if (
          (flags & fs.constants.O_APPEND) !== 0 &&
          (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) !== 0
        ) {
          const owner = fs.statSync(descriptor);
          if (owner.dev === stat.dev && owner.ino === stat.ino) return true;
        }
      } catch (error) {
        if (error.code !== 'ENOENT') probeError ??= error;
      }
    }
    if (probeError) throw probeError;
    return false;
  }
  // macOS lacks /proc; a live PID alone cannot establish ownership.
  return new Promise((resolve, reject) =>
    execFile(
      'lsof',
      ['-nP', '-a', '-p', String(pid), '+fG', '-FfaGDi', '--', file],
      {
        encoding: 'utf8',
        env: { ...process.env, PATH: '/usr/bin:/usr/sbin:/usr/local/bin:/usr/local/sbin' },
        timeout: 500,
        killSignal: 'SIGKILL',
        signal
      },
      (error, stdout, stderr) => {
        if (error) {
          // A normal no-match exit is negative evidence; a failed probe is not.
          if (error.code === 1 && !error.signal && !stderr?.trim()) resolve(false);
          else reject(error);
          return;
        }
        resolve(
          stdout.split(/^f/m).some((descriptor) => {
            const flags = Number.parseInt(descriptor.match(/^G0x([0-9a-f]+)/im)?.[1], 16);
            const device = Number.parseInt(descriptor.match(/^D0x([0-9a-f]+)$/im)?.[1], 16);
            return (
              /^a[wu]$/m.test(descriptor) &&
              (flags & fs.constants.O_APPEND) !== 0 &&
              device === stat.dev &&
              Number.isSafeInteger(stat.ino) &&
              descriptor.match(/^i(\d+)$/m)?.[1] === String(stat.ino)
            );
          })
        );
      }
    )
  );
}

function displayText(value, maxLength = Infinity) {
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

function summarizeRun(events, now, snapshot, { truncated = false, replayFailureOffset } = {}) {
  let failure;
  let terminalFailure;
  // A tail alone cannot establish that a preflight heartbeat belongs to a live attempt.
  let preflightFailed = truncated;
  let acceptPreflightSummaries = !truncated;
  let preflightStoppedAt = -Infinity;
  let lastHeartbeatAt;
  let heartbeatContextOffset;
  let stagesSinceGap = truncated ? new Set() : null;
  const stages = new Map();
  for (const { event, offset } of events) {
    if (event === null) {
      // A skipped record could have ended any running stage.
      stagesSinceGap ??= new Set();
      stagesSinceGap.clear();
      preflightFailed = true;
      stages.delete('preflight');
      continue;
    }
    if (typeof event.timestamp !== 'string') continue;
    const timestamp = Date.parse(event.timestamp);
    if (!Number.isFinite(timestamp)) continue;
    if (event.state === 'finished') return { state: FINISHED, offset, standalone: true };
    const previous = stages.get(event.stage);
    if (event.kind !== 'guard-failure') {
      if (previous && timestamp < Date.parse(previous.updatedAt)) continue;
      if (event.stage === 'preflight' && timestamp < preflightStoppedAt) continue;
    }
    if (event.kind === 'preflight-test-summary') {
      // An omitted prefix can contain a newer preflight attempt.
      if (!acceptPreflightSummaries && offset !== replayFailureOffset) continue;
      const age = now - timestamp;
      if (event.stage === 'preflight' && event.state === 'failed') {
        if (snapshot && age <= FAILURE_MAX_AGE_MS) {
          const nextChange = age < -5_000 ? timestamp - 5_000 : timestamp + FAILURE_MAX_AGE_MS + 1;
          snapshot.validUntil = Math.min(snapshot.validUntil, nextChange);
        }
        if (age < -5_000) continue;
        acceptPreflightSummaries = true;
        failure = null;
        preflightFailed = true;
        preflightStoppedAt = timestamp;
        stages.delete('preflight');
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
          failureDetail,
          [FAILURE_OFFSET]: { offset, contextOffset: previous?.startedOffset ?? offset }
        };
      }
      continue;
    }
    if (terminalFailure && (terminalFailure.standalone || event.kind !== 'guard-failure')) {
      continue;
    }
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
      if (truncated && event.kind !== 'guard-failure') continue;
      if (event.stage === 'preflight' && event.kind !== 'guard-failure') {
        preflightFailed = true;
        preflightStoppedAt = timestamp;
        stages.delete('preflight');
      } else {
        terminalFailure = {
          state: TERMINAL_FAILURE,
          offset,
          standalone: event.kind === 'guard-failure'
        };
      }
      continue;
    }
    if (!VISIBLE_STATES.has(event.state)) continue;
    if (event.kind === 'heartbeat') {
      if (event.stage === 'preflight' && preflightFailed) continue;
      if (stagesSinceGap && !stagesSinceGap.has(event.stage)) continue;
      if (previous && previous.state !== 'running') continue;
      if (!lastHeartbeatAt || timestamp >= Date.parse(lastHeartbeatAt)) {
        lastHeartbeatAt = event.timestamp;
        heartbeatContextOffset = previous?.startedOffset ?? 0;
      }
    }
    if (event.stage === 'preflight') {
      failure = null;
      preflightFailed = false;
    }
    const elapsed =
      event.kind === 'heartbeat' && Number.isFinite(event.elapsedMs)
        ? Math.max(0, event.elapsedMs)
        : 0;
    const sameAttempt =
      previous?.state === 'running' && (!stagesSinceGap || stagesSinceGap.has(event.stage));
    const startedAt = Math.min(timestamp - elapsed, sameAttempt ? previous.startedAt : timestamp);
    const waitingFor = displayText(event.detail)
      ? event.detail
      : ((event.kind === 'heartbeat' ? previous?.waitingFor : null) ?? null);
    stages.delete(event.stage);
    // A stage inferred from a heartbeat needs the full journal on replay.
    const startContext = event.kind === 'heartbeat' ? 0 : offset;
    const startedOffset = sameAttempt ? previous.startedOffset : startContext;
    stagesSinceGap?.add(event.stage);
    stages.set(event.stage, {
      ...event,
      startedAt,
      startedOffset,
      updatedAt: event.timestamp,
      waitingFor
    });
  }
  if (terminalFailure) return terminalFailure;
  if (failure) {
    if (snapshot) {
      const expiry = Date.parse(failure.updatedAt) + FAILURE_MAX_AGE_MS + 1;
      snapshot.validUntil = Math.min(snapshot.validUntil, expiry);
    }
    const { offset, contextOffset } = failure[FAILURE_OFFSET];
    return {
      ...failure,
      lastHeartbeatAt: lastHeartbeatAt ?? null,
      [FAILURE_OFFSET]: {
        offset,
        contextOffset: Math.min(contextOffset, heartbeatContextOffset ?? offset)
      }
    };
  }
  const recentStages = [...stages.values()]
    .reverse()
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const event = recentStages.find((item) => item.state === 'running') ?? recentStages[0];
  if (!event) return preflightStoppedAt === -Infinity ? null : { state: STOPPED_PREFLIGHT };
  return {
    runId: event.runId,
    stage: event.stage,
    state: event.state,
    index: event.index,
    total: event.total,
    label: displayText(event.label, 80),
    updatedAt: recentStages[0].updatedAt,
    stageStartedAt: event.state === 'running' ? event.startedAt : null,
    lastHeartbeatAt: lastHeartbeatAt ?? null,
    waitingFor: event.state === 'running' ? event.waitingFor : null
  };
}

function journalVersion({ dev, ino, size, mtimeMs, ctimeMs }) {
  return `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`;
}

function createFinishStatusReader(repoRoot, signal) {
  const roots = [...new Set([repoRoot, primaryCheckout(repoRoot)])];
  let cursor = 0;
  let recentCursor = 0;
  let activeFiles = new Set();
  let histories = new Map();
  const terminals = new Map();
  const inactive = new Map();
  let failures = new Map();
  let replays = new Map();
  let deferredReads = new Set();
  return async (now = Date.now()) => {
    const previousHistories = histories;
    histories = new Map();
    // Keep observed failures across scan batches while their journals still exist.
    const previousFailures = failures;
    failures = new Map();
    const previousReplays = replays;
    replays = new Map();
    const candidates = [];
    let active = null;
    let activeFile;
    let unknown = null;
    let scanLimited = false;
    const budget = { capacity: WATCH_READ_BUDGET, remaining: WATCH_READ_BUDGET };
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
          const file = path.join(directory, entry.name);
          try {
            const stat = fs.lstatSync(file);
            if (stat.isFile()) candidates.push({ root, id, startedAt, pid, file, stat });
          } catch (error) {
            if (error.code !== 'ENOENT') scanLimited = true;
          }
        }
      } catch (error) {
        if (error.code !== 'ENOENT') scanLimited = true;
      }
    }
    candidates.sort((a, b) => b.startedAt - a.startedAt || a.file.localeCompare(b.file));
    const newestWrites = [...candidates].sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    const selected = new Set(newestWrites.slice(0, 4));
    for (const candidate of candidates) {
      if (activeFiles.has(candidate.file)) selected.add(candidate);
      const previous = previousFailures.get(candidate.file);
      const replay = previousReplays.get(candidate.file);
      const replayAge = now - Date.parse(replay?.run.updatedAt);
      if (replayAge >= -5_000 && replayAge <= FAILURE_MAX_AGE_MS) {
        replays.set(candidate.file, replay);
      }
      if (!previous) continue;
      const { stat, run } = previous;
      const age = now - Date.parse(run.updatedAt);
      if (age < -5_000 || age > FAILURE_MAX_AGE_MS) continue;
      if (journalVersion(candidate.stat) === journalVersion(stat)) {
        failures.set(candidate.file, previous);
      } else if (!replays.has(candidate.file)) {
        // A changed journal requires replay before its failure can be shown again.
        replays.set(candidate.file, previous);
      }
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
    // Recent failures do not need a PID probe, but their scan must also be
    // bounded so a burst of writes cannot block repaint or cancellation.
    const otherRecent = newestWrites.filter(
      (candidate) =>
        !selected.has(candidate) &&
        now - Math.max(candidate.stat.mtimeMs, candidate.stat.ctimeMs) <= FAILURE_MAX_AGE_MS + 5_000
    );
    const recent = [];
    for (let scanned = 0; scanned < Math.min(otherRecent.length, RECENT_READ_BUDGET); scanned++) {
      recentCursor %= otherRecent.length;
      recent.push(otherRecent[recentCursor++]);
    }
    // Retry in FIFO order, independent of how often the journals are written.
    const listedFiles = new Set(candidates.map(({ file }) => file));
    for (const file of terminals.keys()) {
      if (!listedFiles.has(file)) terminals.delete(file);
    }
    for (const file of inactive.keys()) {
      if (!listedFiles.has(file)) inactive.delete(file);
    }
    const pending = new Map(
      [...deferredReads].filter((file) => listedFiles.has(file)).map((file, index) => [file, index])
    );
    const rank = ({ file }) => pending.get(file) ?? pending.size;
    const scanOrder = [...selected, ...recent].sort((a, b) => rank(a) - rank(b));
    const scanned = new Set(scanOrder);
    scanLimited ||= candidates.some((candidate) => {
      if (scanned.has(candidate)) return false;
      const verified = terminals.get(candidate.file);
      const version = journalVersion(candidate.stat);
      if (verified && journalVersion(verified.stat) === version) return false;
      return pending.has(candidate.file) || inactive.get(candidate.file) !== version;
    });
    deferredReads = new Set(pending.keys());
    for (const candidate of scanOrder) {
      const { root, id, file, stat } = candidate;
      deferredReads.delete(file);
      const verified = terminals.get(file);
      if (verified && journalVersion(verified.stat) === journalVersion(stat)) continue;
      const checkActive = selected.has(candidate);
      // A fallback tail can show the failure while omitting its earlier heartbeat.
      const previous = replays.get(file) ?? previousFailures.get(file);
      const age = now - Date.parse(previous?.run.updatedAt);
      const carry = age >= -5_000 && age <= FAILURE_MAX_AGE_MS ? previous : undefined;
      try {
        const cached = previousHistories.get(file);
        const readTail = () =>
          readEventTail(
            root,
            id,
            (events, options) => summarizeRun(events, now, undefined, options),
            budget
          );
        // A deferred replay needs the fresh budget before any tail read.
        const readHistoryFirst = cached || (carry && pending.has(file));
        const tail = readHistoryFirst ? null : readTail();
        if (!readHistoryFirst && !tail) {
          if (carry) replays.set(file, carry);
          deferredReads.add(file);
          scanLimited = true;
          continue;
        }
        let view = tail;
        let historyLimited = tail?.limited ?? false;
        if (readHistoryFirst || (tail.truncated && tail.run?.state !== FINISHED)) {
          const version = journalVersion(stat);
          const current = cached && now >= cached.readAt && now < cached.validUntil;
          let snapshot = cached;
          if (!current || cached.version !== version) {
            snapshot = { validUntil: Infinity, version, readAt: now };
            const result = readEventHistory(
              root,
              id,
              (history, options) => summarizeRun(history, now, snapshot, options),
              budget,
              carry
            );
            if (result) {
              replays.delete(file);
              Object.assign(snapshot, result);
            } else {
              if (carry) replays.set(file, carry);
              deferredReads.add(file);
              scanLimited = true;
              snapshot = null;
              view ??= readTail();
              if (!view) continue;
              // A partial read of the same journal cannot disprove the retained failure.
              if (
                view.run?.state !== FINISHED &&
                failures.has(file) &&
                journalVersion(view.stat) === version
              ) {
                continue;
              }
            }
          }
          if (snapshot) histories.set(file, snapshot);
          view = snapshot ?? view;
          historyLimited = snapshot ? snapshot.limited : true;
        }
        let { run } = view;
        failures.delete(file);
        if (run?.state === FINISHED || run?.state === TERMINAL_FAILURE) {
          terminals.set(file, {
            stat: view.stat,
            offset: run.offset,
            standalone: run.standalone,
            record: view.terminalRecord
          });
          replays.delete(file);
          continue;
        }
        const terminal = terminals.get(file);
        // A record outside the window may have been rewritten in place.
        if (
          view.truncated &&
          terminal?.standalone &&
          view.stat.dev === terminal.stat.dev &&
          view.stat.ino === terminal.stat.ino &&
          view.stat.size >= terminal.record.offset + terminal.record.length &&
          view.offset >= terminal.offset
        ) {
          const matches = matchesWatchRecord(root, id, terminal.record, view.stat, budget);
          if (matches === true) terminal.stat = view.stat;
          if (matches === null) {
            deferredReads.add(file);
            scanLimited = true;
          }
          if (matches !== false) continue;
        }
        terminals.delete(file);
        if (run?.state === STOPPED_PREFLIGHT) {
          inactive.set(file, journalVersion(view.stat));
          continue;
        }
        if (run && historyLimited) run = { ...run, historyLimited: true };
        if (run?.state === 'failed') {
          failures.set(file, { stat: view.stat, run, ...run[FAILURE_OFFSET] });
        } else if (checkActive) {
          probes.push({
            id,
            file,
            run,
            historyLimited,
            version: journalVersion(view.stat),
            owned: ownsJournal({ pid: candidate.pid, file, stat: view.stat }, signal)
          });
        } else if (inactive.get(file) !== journalVersion(view.stat)) scanLimited = true;
      } catch {
        failures.delete(file);
        if (carry) {
          replays.set(file, carry);
          deferredReads.add(file);
        }
        scanLimited = true;
      }
    }
    // Start the whole batch before waiting, then keep selection in scan order.
    const ownership = await Promise.allSettled(probes.map(({ owned }) => owned));
    if (signal?.aborted) return null;
    for (const [index, { id, file, run, historyLimited, version }] of probes.entries()) {
      const result = ownership[index];
      // Remember coverage between batches, while still rotating probes for unchanged journals.
      inactive.delete(file);
      if (result.status === 'rejected') {
        scanLimited = true;
        continue;
      }
      if (!result.value) {
        if (!deferredReads.has(file)) inactive.set(file, version);
        continue;
      }
      // Reserve one retained slot for the displayed writer and half the probes for discovery.
      if (activeFiles.size < PID_PROBE_BUDGET / 2 - 2) activeFiles.add(file);
      if (!run) {
        unknown ??= { runId: id, state: 'unknown', ...(historyLimited ? { historyLimited } : {}) };
      } else if (!active || Date.parse(run.updatedAt) > Date.parse(active.updatedAt)) {
        active = run;
        activeFile = file;
      }
    }
    if (activeFile) activeFiles.add(activeFile);
    if (!active && unknown) return { ...unknown, ...(scanLimited ? { scanLimited } : {}) };
    let recentFailure = null;
    for (const { run } of failures.values()) {
      if (!recentFailure || Date.parse(run.updatedAt) > Date.parse(recentFailure.updatedAt))
        recentFailure = run;
    }
    const run = active ?? recentFailure;
    if (!run) return scanLimited ? { state: 'scanning', scanLimited } : null;
    const { stageStartedAt, ...status } = run;
    delete status[FAILURE_OFFSET];
    return {
      ...status,
      ...(scanLimited ? { scanLimited } : {}),
      stageElapsedMs: stageStartedAt === null ? null : Math.max(0, now - stageStartedAt),
      lastHeartbeatAgeMs: run.lastHeartbeatAt
        ? Math.max(0, now - Date.parse(run.lastHeartbeatAt))
        : null
    };
  };
}

function renderFinishStatus(run, detailSeparator = ' · ', width = Infinity) {
  const simpleSummary = (detail, compact) => {
    const full = `GITGUARDEX FINISH · ${detail}`;
    const firstLine = full.split('\n', 1)[0];
    return clipWatchLine(firstLine, width) === firstLine ? full : compact.slice(0, width);
  };
  if (!run) return simpleSummary('no active run', 'idle');
  if (run.state === 'scanning') {
    return simpleSummary('scan limited; more runs unchecked', 'scanning');
  }
  const historyNote =
    (run.historyLimited ? 'older history unchecked · ' : '') +
    (run.scanLimited ? 'more runs unchecked · ' : '');
  const details = (detail) => {
    const withNotes = `${detailSeparator}${historyNote}${detail}`;
    if (!historyNote || width === Infinity) return withNotes;
    const line = withNotes.slice(withNotes.lastIndexOf('\n') + 1);
    return clipWatchLine(line, width) === line ? withNotes : detailSeparator + detail;
  };
  if (run.state === 'unknown') {
    const history = run.historyLimited ? `${detailSeparator}older history unchecked` : '';
    const scanNote = run.scanLimited ? ' · more runs unchecked' : '';
    return simpleSummary(`unknown stage${history}${scanNote}`, 'unknown');
  }
  const heading = `GITGUARDEX FINISH ${run.index}/${run.total} · ${run.label}`;
  const heartbeatAge =
    run.lastHeartbeatAgeMs === null ? null : formatElapsed(run.lastHeartbeatAgeMs);
  const heartbeat = heartbeatAge === null ? 'not yet reported' : `${heartbeatAge} ago`;
  // UTF-8 byte length is a conservative cell estimate for the timing suffix.
  const summary = (suffix, compactFailure) => {
    const headingWidth = width - Buffer.byteLength(suffix) - 1;
    if (headingWidth >= 1) return clipWatchLine(heading, headingWidth) + suffix;
    const timing = suffix.replace(/^ (?:· )?/, '');
    if (Buffer.byteLength(timing) <= width) return timing;
    if (compactFailure) {
      if (compactFailure.length <= width) return compactFailure;
      return width >= 'failed'.length ? 'failed' : '!';
    }
    if (heartbeatAge === null) return timing;
    const lastHeartbeat = `heartbeat ${heartbeat}`;
    if (lastHeartbeat.length <= width) return lastHeartbeat;
    return heartbeat.length <= width ? heartbeat : heartbeatAge;
  };
  if (run.failureDetail) {
    const lastHeartbeat = run.lastHeartbeatAgeMs === null ? '' : ` · heartbeat ${heartbeat}`;
    const compactFailure = heartbeatAge === null ? 'failed' : `failed ${heartbeatAge}`;
    return summary(` failed${lastHeartbeat}`, compactFailure) + details(run.failureDetail);
  }
  const elapsed = run.stageElapsedMs === null ? '—' : formatElapsed(run.stageElapsedMs);
  const detail =
    run.state === 'running'
      ? displayText(run.waitingFor, 180) || 'wait reason not reported'
      : run.state;
  return summary(` · elapsed ${elapsed} · heartbeat ${heartbeat}`) + details(detail);
}

async function watchFinishStatus({ target, json }) {
  if (process.platform === 'win32') throw new Error('gx status --watch: use WSL on Windows');
  const controller = new AbortController();
  const read = createFinishStatusReader(resolveRepoRoot(target), controller.signal);
  const stdout = process.stdout;
  const interactive = stdout.isTTY && !json;
  let drawn = false;
  const interrupt = () => {
    if (controller.signal.aborted) return;
    process.exitCode = 130;
    // A queued pipe write can keep the process alive even after aborting the loop.
    if (!stdout.isTTY && stdout.writableLength > 0) process.exit(130);
    controller.abort();
  };
  const terminate = () => {
    if (controller.signal.aborted) return;
    process.exitCode = 143;
    controller.abort();
  };
  const onOutputError = (error) => {
    if (error.code !== 'EPIPE' && !process.exitCode) process.exitCode = 1;
    controller.abort();
  };
  const write = async (output, signal) => {
    let unblock;
    try {
      await new Promise((resolve) => {
        unblock = () => resolve();
        if (signal?.aborted) return unblock();
        signal?.addEventListener('abort', unblock, { once: true });
        stdout.write(output, unblock);
      });
    } finally {
      signal?.removeEventListener('abort', unblock);
    }
  };
  process.on('SIGINT', interrupt);
  if (interactive) process.on('SIGTERM', terminate);
  stdout.on('error', onOutputError);
  try {
    while (!controller.signal.aborted) {
      const run = await read();
      if (controller.signal.aborted) break;
      let output;
      if (interactive) {
        const width = Math.max(1, (stdout.columns || 80) - 1);
        const oneRow = stdout.rows === 1;
        const separator = oneRow ? ' · ' : '\n  ';
        const [summary, detail = ''] = renderFinishStatus(run, separator, width).split('\n');
        const clip = (line) => clipWatchLine(line, width);
        // Reflow can move old rows above the cursor. Clear the private screen from home.
        const detailRow = oneRow ? '' : `\n\r${clip(detail)}`;
        output = `${drawn ? '' : '\x1b[?1049h'}\x1b[2J\x1b[H${clip(summary)}${detailRow}`;
        drawn = true;
      } else {
        output = `${json ? JSON.stringify({ finish: run }) : renderFinishStatus(run)}\n`;
      }
      await write(output, controller.signal);
      await delay(1000, undefined, { signal: controller.signal });
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    if (drawn && !stdout.destroyed) {
      // Try to restore the alternate screen without hanging on a stalled TTY.
      const deadline = setTimeout(
        () => process.exit(process.exitCode || 1),
        TTY_RESTORE_TIMEOUT_MS
      );
      try {
        await write('\x1b[?1049l');
      } finally {
        clearTimeout(deadline);
      }
    }
    // A failed write's callback can run before the stream emits its error.
    await new Promise((resolve) => setImmediate(resolve));
    process.removeListener('SIGINT', interrupt);
    if (interactive) process.removeListener('SIGTERM', terminate);
    stdout.removeListener('error', onOutputError);
  }
}

module.exports = { clipWatchLine, createFinishStatusReader, renderFinishStatus, watchFinishStatus };
