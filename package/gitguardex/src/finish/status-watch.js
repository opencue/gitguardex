const fs = require('node:fs');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { resolveRepoRoot } = require('../git');
const { FINISH_RUN_ID_RE, primaryCheckout } = require('./event-location');
const { finishEventDirectory, readEventTail } = require('./events');
const { formatElapsed } = require('./heartbeat');

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FAILURE_MAX_AGE_MS = 60_000;
const VISIBLE_STATES = new Set(['running', 'complete', 'skipped']);

function livePid(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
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

function summarizeRun(events, now, alive) {
  let latest = null;
  let failure = null;
  let lastHeartbeatAt = null;
  const stages = new Map();
  for (const event of events) {
    const timestamp = Date.parse(event.timestamp);
    if (!Number.isFinite(timestamp)) continue;
    if (event.kind === 'preflight-test-summary') {
      const age = now - timestamp;
      const failureDetail = displayText(event.detail, 680);
      if (
        event.stage === 'preflight' &&
        event.state === 'failed' &&
        age >= -5_000 &&
        age <= FAILURE_MAX_AGE_MS &&
        failureDetail
      ) {
        failure = {
          runId: event.runId,
          stage: 'preflight',
          state: 'failed',
          index: 2,
          total: 8,
          label: 'Local preflight',
          updatedAt: event.timestamp,
          stageElapsedMs: null,
          lastHeartbeatAt,
          lastHeartbeatAgeMs: null,
          waitingFor: null,
          failureDetail
        };
      }
      continue;
    }
    if (event.state === 'finished') return null;
    if (event.state === 'failed' || event.kind === 'guard-failure') return failure;
    if (event.stage === 'preflight' && event.state === 'complete') failure = null;
    if (
      !Number.isSafeInteger(event.index) ||
      !Number.isSafeInteger(event.total) ||
      event.index < 1 ||
      event.index > event.total ||
      !event.label ||
      !VISIBLE_STATES.has(event.state)
    )
      continue;
    const previous = stages.get(event.stage);
    if (event.kind === 'heartbeat') {
      if (previous && previous.state !== 'running') continue;
      lastHeartbeatAt = event.timestamp;
    }
    const elapsed =
      event.kind === 'heartbeat' && Number.isFinite(event.elapsedMs)
        ? Math.max(0, event.elapsedMs)
        : 0;
    const startedAt = Math.min(
      timestamp - elapsed,
      previous?.state === 'running' ? previous.startedAt : timestamp
    );
    latest = event;
    stages.set(event.stage, { ...event, startedAt });
  }
  if (failure || !alive || !latest || now - Date.parse(latest.timestamp) > MAX_AGE_MS)
    return failure;
  const event =
    [...stages.values()]
      .filter((item) => item.state === 'running')
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0] || latest;
  return {
    runId: event.runId,
    stage: event.stage,
    state: event.state,
    index: event.index,
    total: event.total,
    label: displayText(event.label, 80),
    updatedAt: latest.timestamp,
    stageElapsedMs: event.state === 'running' ? Math.max(0, now - event.startedAt) : null,
    lastHeartbeatAt,
    lastHeartbeatAgeMs: lastHeartbeatAt ? Math.max(0, now - Date.parse(lastHeartbeatAt)) : null,
    waitingFor: event.state === 'running' ? displayText(event.detail, 180) || null : null
  };
}

function createFinishStatusReader(repoRoot) {
  const roots = [...new Set([repoRoot, primaryCheckout(repoRoot)])];
  return (now = Date.now()) => {
    let active = null;
    let recentFailure = null;
    for (const root of roots) {
      let candidates;
      try {
        candidates = fs
          .readdirSync(finishEventDirectory(root), { withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
          .map((entry) => entry.name.slice(0, -6))
          .filter((id) => FINISH_RUN_ID_RE.test(id))
          .map((id) => {
            const [, time, pid] = id.split('-');
            return { id, startedAt: Number.parseInt(time, 36), pid: Number(pid) };
          })
          .filter(
            ({ startedAt, pid }) =>
              Number.isSafeInteger(startedAt) && Number.isSafeInteger(pid) && pid > 0
          )
          .sort((a, b) => b.startedAt - a.startedAt);
      } catch {
        continue;
      }
      let liveReads = 0;
      let exitedReads = 0;
      for (const { id, pid } of candidates) {
        if (liveReads === 32 && exitedReads === 8) break;
        const alive = livePid(pid);
        if (alive ? liveReads === 32 : exitedReads === 8) continue;
        if (alive) liveReads += 1;
        else exitedReads += 1;
        try {
          const run = summarizeRun(readEventTail(root, id), now, alive);
          if (run?.state === 'failed') {
            if (!recentFailure || Date.parse(run.updatedAt) > Date.parse(recentFailure.updatedAt))
              recentFailure = run;
          } else if (run && (!active || Date.parse(run.updatedAt) > Date.parse(active.updatedAt))) {
            active = run;
          }
        } catch {
          // Finish journals can rotate or disappear independently of each other.
        }
      }
    }
    return active ?? recentFailure;
  };
}

function renderFinishStatus(run, detailSeparator = ' · ') {
  if (!run) return 'GITGUARDEX FINISH · no active run';
  const heading = `GITGUARDEX FINISH ${run.index}/${run.total} · ${run.label}`;
  if (run.failureDetail) return `${heading} failed${detailSeparator}${run.failureDetail}`;
  const elapsed = run.stageElapsedMs === null ? '—' : formatElapsed(run.stageElapsedMs);
  const heartbeat =
    run.lastHeartbeatAgeMs === null
      ? 'not yet reported'
      : `${formatElapsed(run.lastHeartbeatAgeMs)} ago`;
  const detail = run.state === 'running' ? run.waitingFor || 'wait reason not reported' : run.state;
  return `${heading} · elapsed ${elapsed} · heartbeat ${heartbeat}${detailSeparator}${detail}`;
}

async function watchFinishStatus({ target, json }) {
  const read = createFinishStatusReader(resolveRepoRoot(target));
  const controller = new AbortController();
  const stdout = process.stdout;
  const interactive = stdout.isTTY && !json;
  let drawn = false;
  const interrupt = () => {
    process.exitCode = 130;
    controller.abort();
  };
  const onOutputError = (error) => {
    if (error.code !== 'EPIPE') process.exitCode = 1;
    controller.abort();
  };
  process.once('SIGINT', interrupt);
  stdout.on('error', onOutputError);
  try {
    while (!controller.signal.aborted) {
      const run = read();
      let output;
      if (interactive) {
        const [summary, detail = ''] = renderFinishStatus(run, '\n  ').split('\n');
        const width = Math.max(1, (stdout.columns || 80) - 1);
        const clip = (line) => clipWatchLine(line, width);
        output = `${drawn ? '\x1b[1A' : ''}\r\x1b[2K${clip(summary)}\n\r\x1b[2K${clip(detail)}`;
        drawn = true;
      } else {
        output = `${json ? JSON.stringify({ finish: run }) : renderFinishStatus(run)}\n`;
      }
      if (!stdout.write(output)) await once(stdout, 'drain', { signal: controller.signal });
      await delay(1000, undefined, { signal: controller.signal });
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    process.removeListener('SIGINT', interrupt);
    if (interactive && process.exitCode === 130) stdout.write('\n');
    stdout.removeListener('error', onOutputError);
  }
}

module.exports = { clipWatchLine, createFinishStatusReader, renderFinishStatus, watchFinishStatus };
