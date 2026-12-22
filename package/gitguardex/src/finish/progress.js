const STAGES = [
  ['prepare', 'Prepare branch'],
  ['preflight', 'Local preflight'],
  ['pr', 'Push and open PR'],
  ['review', 'AI review'],
  ['autofix', 'Review autofix'],
  ['ci', 'CI checks'],
  ['merge', 'Merge'],
  ['cleanup', 'Cleanup'],
];

const SYMBOLS = {
  pending: '⬜',
  running: '🔄',
  complete: '✅',
  skipped: '⏭',
  failed: '❌',
  finished: '🏁',
};

const TIMED_STAGES = new Set(['review', 'autofix']);

const RECOVERY_ACTIONS = {
  prepare: 'Inspect the worktree and pending changes before retrying finish.',
  preflight: 'Inspect the local check output and correct the failure before retrying finish.',
  pr: 'Check whether the branch was pushed and the PR already exists before retrying finish.',
  review: 'Check the current PR head and base and the posted review before retrying gated finish.',
  autofix: 'Check the repair commit and whether it was pushed before applying another fix.',
  ci: 'Refresh checks and required approvals on the current PR head before retrying gated finish.',
  merge: 'Check whether GitHub already merged the PR before retrying gated finish.',
  cleanup: 'Confirm the PR merged and the worktree is safe to remove before retrying cleanup.',
};

function recoveryFields(stage, state, detail) {
  if (state !== 'running' && state !== 'failed') return {};
  return {
    recovery: {
      outcome: state === 'failed' ? 'failed' : 'unconfirmed',
      reason: state === 'failed' ? (detail || 'Stage failed') : 'No completed outcome recorded yet',
      nextAction: RECOVERY_ACTIONS[stage],
    },
  };
}

function createRunId(branch) {
  const digest = crypto.createHash('sha256').update(String(branch || '')).digest('hex').slice(0, 8);
  // TMUX ends in server PID and session index; pane IDs are server-wide.
  const serverPid = process.env.TMUX?.match(/,([1-9]\d*),\d+$/)?.[1];
  const pane = process.env.TMUX_PANE?.match(/^%(0|[1-9]\d*)$/)?.[1];
  const scope = serverPid && pane ? `-tmux-${serverPid}-p${pane}` : '';
  return `finish-${Date.now().toString(36)}-${process.pid}-${digest}${scope}`;
}

function createPrivateDirectory(repoRoot, components) {
  let current = repoRoot;
  for (const component of components) {
    current = path.join(current, component);
    try {
      fs.mkdirSync(current, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`unsafe finish progress directory: ${current}`);
    }
  }
  return current;
}

function createEventStream(repoRoot, branch, baseBranch) {
  if (!repoRoot) return null;
  const primary = primaryCheckout(repoRoot);
  return openEventStream(repoRoot, primary, branch, baseBranch)
    || (primary !== repoRoot ? openEventStream(repoRoot, repoRoot, branch, baseBranch) : null);
}

function openEventStream(repoRoot, stateRoot, branch, baseBranch) {
  try {
    const directory = createPrivateDirectory(stateRoot, EVENT_DIRECTORY);
    const directoryDescriptor = fs.openSync(
      directory,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
    );
    try {
      fs.fchmodSync(directoryDescriptor, 0o700);
    } finally {
      fs.closeSync(directoryDescriptor);
    }
    const runId = createRunId(branch);
    const filePath = path.join(directory, `${runId}.jsonl`);
    const descriptor = fs.openSync(
      filePath,
      fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_EXCL
        | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
      0o600,
    );
    try {
      fs.fchmodSync(descriptor, 0o600);
    } catch (error) {
      fs.closeSync(descriptor);
      throw error;
    }
    // Keep one race-free append target for this one-shot CLI process. Heartbeat
    // children inherit this descriptor; the OS closes it when the command exits.
    return {
      runId,
      filePath,
      relativePath: path.relative(repoRoot, filePath),
      descriptor,
      event: {
        schemaVersion: 1,
        runId,
        branch,
        baseBranch,
      },
      write(event) {
        try {
          fs.writeSync(descriptor, `${JSON.stringify({
            schemaVersion: 1,
            runId,
            timestamp: new Date().toISOString(),
            branch,
            baseBranch,
            ...event,
          })}\n`);
        } catch (_error) {
          // Observability remains fail-open after initialization too (disk
          // full, state directory removed mid-run, or transient I/O failure).
        }
      },
    };
  } catch (_error) {
    // Progress persistence is observability only. It must never block a merge
    // gate or turn a successful cleanup into a failed finish.
    return null;
  }
}

/**
 * Append-only finish progress for terminals and agent transcripts. Rewriting a
 * single ANSI dashboard looks good in a TTY but disappears from Codex's
 * captured tool output, so every transition is a durable line instead.
 */
function createFinishProgress({
  repoRoot,
  branch,
  baseBranch,
  write,
  persistEvents = true,
  now = Date.now,
  heartbeat,
  heartbeatIntervalMs = 15_000,
  quiet = false,
} = {}) {
  const sink = write || ((line) => process.stderr.write(`${line}\n`));
  const output = quiet ? () => {} : sink;
  const clock = typeof now === 'function' ? now : Date.now;
  const eventStream = persistEvents ? createEventStream(repoRoot, branch, baseBranch) : null;
  const heartbeatFactory = quiet
    ? (eventStream ? startStageHeartbeat : null)
    : (heartbeat === undefined && !write ? startStageHeartbeat : heartbeat);
  if (quiet && eventStream) {
    sink(`[gx:finish] ${JSON.stringify({ runId: eventStream.runId, eventFile: eventStream.relativePath })}`);
  }
  const stageMap = new Map(STAGES.map(([id, label], index) => [id, {
    index: index + 1,
    label,
    state: 'pending',
    detail: '',
  }]));
  const stageStartedAt = new Map();
  let activeTimedStage = '';
  let stopActiveHeartbeat = null;
  let lastPrimaryStage = 'prepare';
  let failures = 0;

  output(`[gx:finish] ╭─ 🚀 GX FINISH · ${branch || 'current branch'} → ${baseBranch || 'configured base'}`);
  if (eventStream) {
    eventStream.write({ stage: 'finish', state: 'started', index: 0, total: STAGES.length, label: 'GX Finish', detail: '' });
  }
  for (const [, stage] of stageMap) {
    output(`[gx:finish] │ ${SYMBOLS.pending} ${stage.index}/${STAGES.length}  ${stage.label}`);
    if (eventStream) {
      eventStream.write({
        stage: STAGES[stage.index - 1][0],
        state: 'pending',
        index: stage.index,
        total: STAGES.length,
        label: stage.label,
        detail: '',
      });
    }
  }
  output(`[gx:finish] ╰─ 0/${STAGES.length} ready`);
  if (eventStream) {
    output(`[gx:finish]    📡 events · ${eventStream.relativePath}`);
  }

  function stopTimedStage() {
    try {
      if (stopActiveHeartbeat) stopActiveHeartbeat();
    } catch (_error) {
      // Progress is observability only; teardown errors remain fail-open.
    }
    stopActiveHeartbeat = null;
    if (activeTimedStage) stageStartedAt.delete(activeTimedStage);
    activeTimedStage = '';
  }

  function update(id, state, detail = '', displaySuffix = '') {
    const stage = stageMap.get(id);
    if (!stage) return false;
    const normalizedDetail = String(detail || '').trim();
    if (stage.state === state && stage.detail === normalizedDetail) return false;
    stage.state = state;
    stage.detail = normalizedDetail;
    // Skips do not advance the gate. Preflight can overlap CI and reports
    // its own failures; it must not inherit a subsequent gate exception.
    if (state !== 'skipped' && id !== 'preflight') lastPrimaryStage = id;
    if (state === 'failed') failures += 1;
    const connector = id === 'cleanup' && state !== 'running' ? '╰─' : '├─';
    output(
      `[gx:finish] ${connector} ${SYMBOLS[state]} ${stage.index}/${STAGES.length}  ${stage.label}`
      + `${normalizedDetail ? ` · ${normalizedDetail}` : ''}${displaySuffix}`,
    );
    if (eventStream) {
      eventStream.write({
        stage: id,
        state,
        index: stage.index,
        total: STAGES.length,
        label: stage.label,
        detail: normalizedDetail,
        ...recoveryFields(id, state, normalizedDetail),
      });
    }
    return true;
  }

  function start(id, detail) {
    const stage = stageMap.get(id);
    if (!stage) return;
    const normalizedDetail = String(detail || '').trim();
    if (stage.state === 'running' && stage.detail === normalizedDetail) return;

    stopTimedStage();
    const startAt = clock();
    if (!update(id, 'running', normalizedDetail) || !TIMED_STAGES.has(id)) return;

    activeTimedStage = id;
    stageStartedAt.set(id, startAt);
    if (!heartbeatFactory) return;
    try {
      stopActiveHeartbeat = heartbeatFactory({
        stage: id,
        index: stage.index,
        total: STAGES.length,
        label: stage.label,
        detail: normalizedDetail,
        intervalMs: heartbeatIntervalMs,
        startAt,
        ...(quiet ? { terminalOutput: false } : {}),
        ...(eventStream ? {
          eventDescriptor: eventStream.descriptor,
          event: { ...eventStream.event, ...recoveryFields(id, 'running', normalizedDetail) },
        } : {}),
      });
    } catch (_error) {
      // Progress is observability only; a heartbeat failure cannot block finish.
      stopActiveHeartbeat = null;
    }
  }

  function settle(id, state, detail) {
    let displaySuffix = '';
    if (TIMED_STAGES.has(id) && stageStartedAt.has(id)) {
      displaySuffix = ` · ⏱ ${formatElapsed(clock() - stageStartedAt.get(id))}`;
    }
    if (activeTimedStage === id) stopTimedStage();
    update(id, state, detail, displaySuffix);
  }

  // Gate checks may throw after a stage reports success (e.g. the base moves).
  // Preserve the error without replacing a more specific phase failure.
  function trackFailure(operation) {
    const previousFailures = failures;
    try {
      return operation();
    } catch (error) {
      if (failures === previousFailures) {
        const reason = String(error?.message || 'Finish stopped').split('\n', 1)[0].slice(0, 500);
        const stage = stageMap.get(lastPrimaryStage);
        if (stage.state === 'complete') {
          // A later guard can stop finish without undoing a completed check.
          eventStream?.write({
            ...stage,
            stage: lastPrimaryStage,
            total: STAGES.length,
            kind: 'guard-failure',
            ...recoveryFields(lastPrimaryStage, 'failed', reason),
          });
        } else {
          settle(lastPrimaryStage, error?.code === 'already-landed' ? 'skipped' : 'failed', reason);
        }
      }
      throw error;
    }
  }

  return {
    start,
    trackFailure,
    complete: (id, detail) => settle(id, 'complete', detail),
    skip: (id, detail) => settle(id, 'skipped', detail),
    fail: (id, detail) => settle(id, 'failed', detail),
    finish: (id, detail) => settle(id, 'finished', detail),
    eventEnv: eventStream ? {
      GUARDEX_FINISH_INTERNAL_EVENTS: '1',
      GUARDEX_FINISH_EVENT_FILE: eventStream.filePath,
      GUARDEX_FINISH_RUN_ID: eventStream.runId,
      GUARDEX_FINISH_EVENT_BRANCH: String(branch || ''),
      GUARDEX_FINISH_EVENT_BASE: String(baseBranch || ''),
    } : {},
  };
}

function readFinishEvents(filePath) {
  if (!filePath) return [];
  try {
    return fs.readFileSync(filePath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (_error) {
    return [];
  }
}

function persistFinishOutput(eventFile, stdout, stderr) {
  const name = path.basename(eventFile);
  const parsed = path.parse(name);
  if (parsed.ext !== '.jsonl' || !FINISH_RUN_ID_RE.test(parsed.name)) {
    throw new Error('unsafe finish log name');
  }
  const root = path.resolve(path.dirname(eventFile), '../../..');
  const directory = createPrivateDirectory(root, EVENT_DIRECTORY);
  if (path.resolve(eventFile) !== path.join(directory, name)) throw new Error('unsafe finish log path');
  const file = path.join(directory, `${name}.output.log`);
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT
    | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, `--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`);
  } finally {
    fs.closeSync(fd);
  }
  return file;
}

/** Build one bounded machine-readable result from a captured finish run. */
function summarizeFinishRun({
  eventFile,
  branch,
  baseBranch,
  stdout = '',
  stderr = '',
  status = 0,
} = {}) {
  const events = readFinishEvents(eventFile);
  const latest = new Map();
  for (const event of events) {
    // An in-flight heartbeat may arrive after the stage completes; it is not a transition.
    if (!event?.stage || event.stage === 'finish' || event.kind === 'heartbeat') continue;
    latest.set(event.stage, event);
  }
  const stages = {};
  for (const [id] of STAGES) {
    const event = latest.get(id);
    if (!event || event.state === 'pending') continue;
    stages[id] = event.detail ? `${event.state}: ${event.detail}` : event.state;
  }
  const combined = `${stdout}\n${stderr}`;
  const pr = combined.match(/https:\/\/github\.com\/[^\s]+\/pull\/\d+/)?.[0] || undefined;
  const result = {
    branch: branch || '',
    base: baseBranch || '',
    result: status === 0 ? 'success' : 'failed',
    stages,
  };
  if (pr) result.pr = pr;
  const warnings = combined.split('\n').map((line) => line.trim())
    .filter((line) => /\bwarn(?:ing)?\b|⚠|retained|manual (?:cleanup|repair)|\[gitguardex\] OpenViking context write unavailable/i.test(line));
  if (warnings.length) {
    result.warningCount = warnings.length;
    result.warnings = warnings.slice(-10).map((line) => line.slice(0, 500));
  }
  if (eventFile && (status !== 0 || warnings.length)) {
    try {
      result.logFile = persistFinishOutput(eventFile, stdout, stderr);
    } catch (_error) {
      result.logWarning = 'Could not persist full finish output; bounded diagnostics follow';
    }
  }
  if (status !== 0) {
    const lines = combined.split('\n').map((line) => line.trim()).filter(Boolean);
    const tail = lines.slice(-12).join('\n');
    if (tail) result.error = tail.slice(-2_000);
  }
  return result;
}

module.exports = {
  STAGES,
  createEventStream,
  createFinishProgress,
  summarizeFinishRun,
};
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { EVENT_DIRECTORY, FINISH_RUN_ID_RE, primaryCheckout } = require('./event-location');
const { formatElapsed, startHeartbeat: startStageHeartbeat } = require('./heartbeat');
