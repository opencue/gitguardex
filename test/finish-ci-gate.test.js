const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { ciReplacesPreflight } = require('../package/gitguardex/src/cli/commands/branch');
const { enforceCiGate } = require('../package/gitguardex/src/finish/review-gate');

function checkout(t, workflow) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-ci-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (workflow) {
    fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.github', 'workflows', 'ci.yml'), workflow);
  }
  return dir;
}

test('pull-request CI replaces the local preflight only when nothing chose otherwise', (t) => {
  const block = checkout(t, 'name: CI\non:\n  pull_request:\n    types: [opened]\njobs: {}\n');
  const inline = checkout(t, 'on: [push, pull_request]\njobs: {}\n');
  const pushOnly = checkout(t, 'on:\n  push:\n    branches: [main]\njobs: {}\n');
  const none = checkout(t);
  const env = {};

  assert.equal(ciReplacesPreflight(block, ['--via-pr'], env), true);
  assert.equal(ciReplacesPreflight(inline, ['--mode', 'pr'], env), true);
  assert.equal(ciReplacesPreflight(pushOnly, ['--via-pr'], env), false);
  assert.equal(ciReplacesPreflight(none, ['--via-pr'], env), false);
  assert.equal(ciReplacesPreflight(block, [], env), false, 'not a PR finish');
  assert.equal(ciReplacesPreflight(block, ['--via-pr', '--preflight'], env), false);
  assert.equal(ciReplacesPreflight(block, ['--via-pr', '--no-preflight'], env), false);
  assert.equal(ciReplacesPreflight(block, ['--via-pr', '--direct-only'], env), false);
  assert.equal(ciReplacesPreflight(block, ['--via-pr', '--no-push'], env), false);
  assert.equal(
    ciReplacesPreflight(block, ['--via-pr'], { GUARDEX_FINISH_PREFLIGHT: 'true' }),
    false
  );
  assert.equal(
    ciReplacesPreflight(block, ['--via-pr'], { GUARDEX_FINISH_CI_REPLACES_PREFLIGHT: '0' }),
    false
  );
});

function harness(overrides = {}) {
  const calls = [];
  const stages = [];
  const progress = Object.fromEntries(
    ['start', 'complete', 'skip', 'fail'].map((method) => [
      method,
      (stage, detail) => stages.push([method, stage, detail])
    ])
  );
  const deps = {
    openPullRequest: () => ({ pr: { number: 7, headRefOid: 'head1', isDraft: true } }),
    markPullRequestReady: () => {
      calls.push('ready');
    },
    readHeadSha: () => 'head1',
    readBaseSha: () => {
      calls.push('base');
      return 'base1';
    },
    baselineFailures: () => ({ failing: new Set(['lint']) }),
    waitForGreenCi: (_repo, _branch, options) => {
      calls.push(['ci', options.expectHeadSha, [...options.baselineFailures]]);
      return { status: 'green', pr: { mergeStateStatus: 'CLEAN' } };
    },
    waitForPullRequestHead: () => assert.fail('head already current'),
    ...overrides
  };
  const run = (options = { gateBaseline: true }) =>
    enforceCiGate(
      {
        repoRoot: '/repo',
        worktreePath: '/wt',
        branch: 'agent/x',
        baseBranch: 'main',
        options,
        progress
      },
      deps
    );
  return { calls, stages, run };
}

test('CI gate marks the PR ready, waits for green CI, then pins head and the current base', () => {
  const { calls, stages, run } = harness();
  assert.deepEqual(run(), { prNumber: 7, reviewedHeadSha: 'head1', reviewedBaseSha: 'base1' });
  // The base is read after CI settles, so merges that landed meanwhile do not stop the finish.
  assert.deepEqual(calls, ['ready', ['ci', 'head1', ['lint']], 'base']);
  assert.ok(stages.some(([method, stage]) => method === 'skip' && stage === 'review'));
  assert.ok(stages.some(([method, stage]) => method === 'complete' && stage === 'ci'));
});

test('CI gate refuses to merge when CI fails and keeps the local preflight when checks never ran', () => {
  const failed = harness({
    waitForGreenCi: () => ({ status: 'checks-failed', newFailures: ['test'] })
  });
  assert.throws(() => failed.run(), /CI checks failed\/cancelled on PR #7/);
  assert.ok(failed.stages.some(([method, stage]) => method === 'fail' && stage === 'ci'));

  const disabled = harness({
    waitForGreenCi: () => ({ status: 'green', requiresLocalPreflight: true })
  });
  assert.equal(disabled.run().requiresLocalPreflight, true);

  const stale = harness({
    openPullRequest: () => ({ pr: { number: 7, headRefOid: 'old', isDraft: false } }),
    waitForPullRequestHead: () => ({ status: 'stale-head', pr: { headSha: 'old' } })
  });
  assert.throws(() => stale.run(), /still reports head old/);
  assert.ok(!stale.calls.includes('ready'));
});
