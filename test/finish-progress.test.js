const { test, assert } = require('./helpers/install-test-helpers');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { runReviewGate } = require('../package/gitguardex/src/finish/review-gate');
const { readEventPage, readStatePage } = require('../package/gitguardex/src/finish/events');
const { createFinishProgress, summarizeFinishRun } = require('../package/gitguardex/src/finish/progress');

function cleanGateDeps() {
  return {
    openPullRequest: () => ({ pr: { number: 7, isDraft: true } }),
    readHeadSha: () => 'head-sha',
    readBaseSha: () => 'base-sha',
    waitForPullRequestHead: () => ({ status: 'current', pr: { headSha: 'head-sha' } }),
    runPrReview: () => ({ findings: [], posted: true }),
    resolveOutdatedReviewThreads: () => ({ ok: true, resolved: 0 }),
    markPullRequestReady: () => ({ ok: true }),
    waitForGreenCi: () => ({ status: 'green', pr: { mergeStateStatus: 'CLEAN' } }),
  };
}

test('finish progress is an append-only visual checklist suitable for Codex transcripts', () => {
  const lines = [];
  const progress = createFinishProgress({
    branch: 'agent/test/checklist',
    baseBranch: 'main',
    write: (line) => lines.push(line),
  });

  progress.start('review', 'round 1/2');
  progress.complete('review', 'clean');
  progress.skip('autofix', 'not needed');
  progress.finish('cleanup', 'best-effort cleanup finished; inspect warnings above');

  assert.equal(lines[0], '[gx:finish] ╭─ 🚀 GX FINISH · agent/test/checklist → main');
  assert.match(lines.join('\n'), /│ ⬜ 1\/8  Prepare branch/);
  assert.match(lines.join('\n'), /├─ 🔄 4\/8  AI review · round 1\/2/);
  assert.match(lines.join('\n'), /├─ ✅ 4\/8  AI review · clean/);
  assert.match(lines.join('\n'), /├─ ⏭ 5\/8  Review autofix · not needed/);
  assert.match(lines.join('\n'), /╰─ 0\/8 ready/);
  assert.match(lines.join('\n'), /╰─ 🏁 8\/8  Cleanup · best-effort cleanup finished/);
});

test('finish progress persists private structured JSONL events for agent polling', (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-finish-events-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));

  const progress = createFinishProgress({
    repoRoot,
    branch: 'agent/test/checklist',
    baseBranch: 'main',
    write: () => {},
  });
  progress.start('review', 'round 1/2');
  progress.complete('review', 'clean');

  const eventFile = progress.eventEnv.GUARDEX_FINISH_EVENT_FILE;
  const events = fs.readFileSync(eventFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));

  assert.equal(fs.statSync(path.dirname(eventFile)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(eventFile).mode & 0o777, 0o600);
  assert.equal(events[0].schemaVersion, 1);
  assert.equal(events[0].state, 'started');
  assert.equal(events[0].branch, 'agent/test/checklist');
  assert.equal(events.at(-1).stage, 'review');
  assert.equal(events.at(-1).state, 'complete');
  assert.equal(events.at(-1).detail, 'clean');
  assert.equal(events.at(-1).recovery, undefined);
});

test('a killed finish keeps a readable checkpoint without inventing a failure reason', (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-finish-interrupted-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const result = spawnSync(
    process.execPath,
    ['-e', `
      const { createFinishProgress } = require(process.argv[1]);
      const progress = createFinishProgress({
        repoRoot: process.argv[2], branch: 'agent/test/recovery', baseBranch: 'main', write: () => {}
      });
      progress.start('ci', 'waiting for required GitHub checks');
      require('node:fs').writeSync(1, progress.eventEnv.GUARDEX_FINISH_RUN_ID);
      process.kill(process.pid, 'SIGKILL');
    `, require.resolve('../package/gitguardex/src/finish/progress'), repoRoot],
    { encoding: 'utf8', timeout: 10_000 },
  );
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  const page = readStatePage(repoRoot, result.stdout.trim());
  const ci = page.stages.find(({ stage }) => stage === 'ci');
  assert.equal(ci.state, 'running');
  assert.equal(ci.detail, 'waiting for required GitHub checks');
  assert.deepEqual(ci.recovery, {
    outcome: 'unconfirmed',
    reason: 'No completed outcome recorded yet',
    nextAction: 'Refresh checks and required approvals on the current PR head before retrying gated finish.',
  });
});

test('tmux finishes record their server and pane without breaking polling or quiet logs', (t) => {
  const { repoRoot, worktree } = linkedCheckout(t);
  const script = `
    const { createFinishProgress, summarizeFinishRun } = require(process.argv[1]);
    const progress = createFinishProgress({ repoRoot: process.argv[2], quiet: true, write: () => {} });
    progress.start('review', 'running');
    const summary = summarizeFinishRun({
      eventFile: progress.eventEnv.GUARDEX_FINISH_EVENT_FILE, status: 1, stderr: 'blocked',
    });
    console.log(JSON.stringify({ runId: progress.eventEnv.GUARDEX_FINISH_RUN_ID, logFile: summary.logFile }));
  `;
  const invoke = (pane) => JSON.parse(execFileSync(process.execPath, [
    '-e', script, require.resolve('../package/gitguardex/src/finish/progress'), worktree,
  ], {
    encoding: 'utf8',
    env: { ...process.env, TMUX: '/tmp/socket,with-comma,42,1', TMUX_PANE: pane, OMX_TMUX_HUD_LEADER_PANE: '%9' },
  }));
  const { runId, logFile } = invoke('%7');
  assert.match(runId, /-tmux-42-p7$/);
  assert.equal(readEventPage(repoRoot, runId).events.at(-1).stage, 'review');
  assert.equal(readEventPage(worktree, runId).events.at(-1).stage, 'review');
  assert.equal(logFile, path.join(repoRoot, '.omx', 'state', 'finish-runs', `${runId}.jsonl.output.log`));
  assert.match(fs.readFileSync(logFile, 'utf8'), /blocked/);
  assert.match(invoke('%7/../bad').runId, /^finish-[a-z0-9]+-[0-9]+-[a-f0-9]{8}$/);
});

test('failed finish phases preserve the reported cause and an advisory next action', (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-finish-failed-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const progress = createFinishProgress({ repoRoot, write: () => {} });
  progress.start('ci', 'waiting for required GitHub checks');
  progress.fail('ci', 'mergeStateStatus=BLOCKED');
  const { alerts } = readStatePage(repoRoot, progress.eventEnv.GUARDEX_FINISH_RUN_ID);
  assert.deepEqual(alerts.at(-1).recovery, {
    outcome: 'failed',
    reason: 'mergeStateStatus=BLOCKED',
    nextAction: 'Refresh checks and required approvals on the current PR head before retrying gated finish.',
  });
});

test('an exception after review completion records why finish stopped, then rethrows', (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-finish-thrown-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const progress = createFinishProgress({ repoRoot, write: () => {} });
  const error = new Error('Source or base changed during review');
  assert.throws(() => progress.trackFailure(() => {
    progress.start('review', 'round 1/2');
    progress.complete('review', 'clean review posted');
    progress.skip('autofix', 'not needed');
    throw error;
  }), error);
  const { stages, alerts } = readStatePage(repoRoot, progress.eventEnv.GUARDEX_FINISH_RUN_ID);
  assert.equal(stages.find(({ stage }) => stage === 'review').state, 'complete');
  assert.equal(alerts.at(-1).stage, 'review');
  assert.equal(alerts.at(-1).recovery?.reason, error.message);
  assert.match(alerts.at(-1).recovery?.nextAction, /current PR head and base/);
});

test('overlapping preflight does not take ownership of an unreported CI failure', (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-finish-overlapping-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const progress = createFinishProgress({ repoRoot, write: () => {} });
  const error = new Error('The saved review changed during CI');
  assert.throws(() => progress.trackFailure(() => {
    progress.start('ci', 'waiting for required GitHub checks');
    progress.start('preflight', 'final verification');
    progress.complete('preflight', 'passed');
    throw error;
  }), error);
  const { stages, alerts } = readStatePage(repoRoot, progress.eventEnv.GUARDEX_FINISH_RUN_ID);
  assert.equal(stages.find(({ stage }) => stage === 'preflight').state, 'complete');
  assert.equal(alerts.at(-1).stage, 'ci');
  assert.equal(alerts.at(-1).recovery?.reason, error.message);
});

function linkedCheckout(t) {
  const repoRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gx-finish-hud-')));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: repoRoot,
    stdio: 'pipe',
  });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial', '--allow-empty');
  const worktree = path.join(repoRoot, 'linked checkout');
  git('worktree', 'add', '--detach', worktree);
  return { repoRoot, worktree };
}

test('linked finishes appear in the primary checkout HUD without breaking worktree polling', (t) => {
  const { repoRoot, worktree } = linkedCheckout(t);
  const progress = createFinishProgress({ repoRoot: worktree, write: () => {} });
  const runId = progress.eventEnv.GUARDEX_FINISH_RUN_ID;
  const eventFile = progress.eventEnv.GUARDEX_FINISH_EVENT_FILE;
  assert.equal(eventFile, path.join(repoRoot, '.omx', 'state', 'finish-runs', `${runId}.jsonl`));
  assert.equal(fs.statSync(eventFile).nlink, 1);
  const elsewhere = path.join(worktree, 'not-omx');
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.join(worktree, '.omx'));
  const first = readEventPage(worktree, runId);
  progress.start('review', 'round 1/2');
  const next = readEventPage(repoRoot, runId, first.cursor);
  assert.equal(next.events.at(-1).stage, 'review');
  assert.equal(next.events.at(-1).state, 'running');
});

test('an unsafe primary state directory does not stop worktree finish tracking', (t) => {
  const { repoRoot, worktree } = linkedCheckout(t);
  const target = path.join(repoRoot, 'not-omx');
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(repoRoot, '.omx'));
  const progress = createFinishProgress({ repoRoot: worktree, write: () => {} });
  const runId = progress.eventEnv.GUARDEX_FINISH_RUN_ID;
  assert.equal(progress.eventEnv.GUARDEX_FINISH_EVENT_FILE,
    path.join(worktree, '.omx', 'state', 'finish-runs', `${runId}.jsonl`));
  assert.equal(readEventPage(worktree, runId).events[0].state, 'started');
  assert.deepEqual(fs.readdirSync(target), []);
});

test('agent-quiet finish emits live structured heartbeats without narrative output', async (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-finish-quiet-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const lines = [];
  const progress = createFinishProgress({
    repoRoot,
    branch: 'agent/test/quiet',
    baseBranch: 'main',
    quiet: true,
    write: (line) => lines.push(line),
    heartbeat: () => lines.push('custom heartbeat output'),
    heartbeatIntervalMs: 25,
  });

  progress.start('review', 'round 1/2');
  const eventFile = progress.eventEnv.GUARDEX_FINISH_EVENT_FILE;
  const deadline = Date.now() + 3_000;
  try {
    assert.equal(lines.length, 1, 'quiet mode must not call the custom heartbeat');
    while (!fs.readFileSync(eventFile, 'utf8').includes('"kind":"heartbeat"') && Date.now() < deadline) {
      await delay(25);
    }
  } finally {
    progress.complete('review', 'clean');
  }

  assert.equal(lines.length, 1, 'quiet mode exposes its run once, without a narrative checklist');
  const started = JSON.parse(lines[0].replace('[gx:finish] ', ''));
  assert.equal(started.runId, progress.eventEnv.GUARDEX_FINISH_RUN_ID);
  assert.equal(started.eventFile, path.relative(repoRoot, progress.eventEnv.GUARDEX_FINISH_EVENT_FILE));
  const events = fs.readFileSync(eventFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const heartbeat = events.find((event) => event.kind === 'heartbeat' && event.stage === 'review'
    && event.state === 'running' && event.elapsedMs >= 25);
  assert.ok(heartbeat, 'quiet mode must keep the HUD heartbeat live');
  const lastStage = events.filter((event) => event.kind !== 'heartbeat').at(-1);
  assert.equal(lastStage.stage, 'review');
  assert.equal(lastStage.state, 'complete');

  // The worker can finish an in-flight write after the main process settles the stage.
  fs.appendFileSync(eventFile, JSON.stringify(heartbeat) + '\n');

  assert.deepEqual(summarizeFinishRun({
    eventFile: progress.eventEnv.GUARDEX_FINISH_EVENT_FILE,
    branch: 'agent/test/quiet',
    baseBranch: 'main',
    stdout: 'PR: https://github.com/acme/repo/pull/42',
    status: 0,
  }), {
    branch: 'agent/test/quiet',
    base: 'main',
    result: 'success',
    stages: { review: 'complete: clean' },
    pr: 'https://github.com/acme/repo/pull/42',
  });
});

test('agent-quiet finish heartbeat worker writes nothing to stderr', (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-finish-quiet-stderr-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, ['-e', `
    const { readFileSync } = require('node:fs');
    const { createFinishProgress } = require(process.argv[1]);
    const progress = createFinishProgress({
      repoRoot: process.argv[2], branch: 'agent/test/quiet', baseBranch: 'main',
      quiet: true, write: () => {}, heartbeatIntervalMs: 25,
    });
    progress.start('review', 'waiting for heartbeat');
    const timer = setInterval(() => {
      if (!readFileSync(progress.eventEnv.GUARDEX_FINISH_EVENT_FILE, 'utf8').includes('"kind":"heartbeat"')) return;
      clearInterval(timer);
      progress.complete('review', 'clean');
    }, 25);
  `, require.resolve('../package/gitguardex/src/finish/progress'), repoRoot], { encoding: 'utf8', timeout: 5_000 });

  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
});

test('agent-quiet failure summaries keep only a bounded output tail', () => {
  const noisyOutput = Array.from({ length: 20 }, (_, index) => `line-${index}`).join('\n');
  const summary = summarizeFinishRun({
    branch: 'agent/test/failure',
    baseBranch: 'main',
    stderr: noisyOutput,
    status: 1,
  });

  assert.equal(summary.result, 'failed');
  assert.equal(summary.error.split('\n').length, 12);
  assert.equal(summary.error.startsWith('line-8'), true);
  assert.equal(summary.error.endsWith('line-19'), true);
  assert.ok(summary.error.length <= 2_000);
});

test('quiet successful cleanup preserves warnings with a private full output log', (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-quiet-warnings-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const progress = createFinishProgress({ repoRoot, quiet: true, write: () => {} });
  const warning = 'Warning: cleanup retained active worktree';
  const stdout = `${warning}\n${'successful detail\n'.repeat(30)}`;
  const result = summarizeFinishRun({
    eventFile: progress.eventEnv.GUARDEX_FINISH_EVENT_FILE, stdout, status: 0,
  });
  assert.equal(result.result, 'success');
  assert.deepEqual(result.warnings, [warning]);
  assert.equal(result.warningCount, 1);
  assert.ok(fs.readFileSync(result.logFile, 'utf8').includes(stdout));
  assert.equal(fs.statSync(result.logFile).mode & 0o777, 0o600);
});

test('agent-quiet gate removes only successful narration, not decisions or blockers', () => {
  const output = [];
  const originalLog = console.log;
  console.log = (...args) => output.push(args.join(' '));
  try {
    const input = { repoRoot: '/tmp', branch: 'agent/test/quiet', baseBranch: 'main' };
    const normal = runReviewGate(input, cleanGateDeps());
    assert.ok(output.length > 0);
    output.length = 0;
    assert.deepEqual(runReviewGate({ ...input, options: { agentQuiet: true } }, cleanGateDeps()), normal);
    assert.deepEqual(output, []);
    assert.throws(() => runReviewGate({ ...input, options: { agentQuiet: true } }, {
      ...cleanGateDeps(),
      runPrReview: () => ({
        posted: true,
        findings: [{ severity: 'critical', path: 'auth.js', line: 1, message: 'missing check' }],
      }),
    }), /missing check/);
    assert.throws(() => runReviewGate({ ...input, options: { agentQuiet: true } }, {
      ...cleanGateDeps(),
      runPrReview: () => ({ posted: false, findings: [] }),
    }), /not posted/);
  } finally {
    console.log = originalLog;
  }
});

test('review gate reports PR, review, autofix, and CI checklist transitions', () => {
  const events = [];
  const progress = {
    start: (stage) => events.push(`start:${stage}`),
    complete: (stage) => events.push(`complete:${stage}`),
    skip: (stage) => events.push(`skip:${stage}`),
  };

  runReviewGate({
    repoRoot: '/tmp',
    branch: 'agent/test/checklist',
    baseBranch: 'main',
    options: {},
    progress,
  }, cleanGateDeps());

  assert.deepEqual(events, [
    'start:pr',
    'complete:pr',
    'start:review',
    'complete:review',
    'skip:autofix',
    'start:ci',
    'complete:ci',
  ]);
});
