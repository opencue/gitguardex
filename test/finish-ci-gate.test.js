const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const git = require('../package/gitguardex/src/git');
const runtime = require('../package/gitguardex/src/core/runtime');
const pr = require('../package/gitguardex/src/pull-request');
const progress = require('../package/gitguardex/src/finish/progress');
const { enforceCiGate } = require('../package/gitguardex/src/finish/review-gate');

test('without named CI checks, branch finish leaves the local preflight in charge whatever the workflows', (t) => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-finish-preflight-'));
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
  const workflows = path.join(checkout, '.github', 'workflows');
  fs.mkdirSync(workflows, { recursive: true });
  const workflowFile = path.join(workflows, 'ci.yml');

  t.mock.method(git, 'resolveRepoRoot', () => checkout);
  t.mock.method(git, 'resolveFinishBaseBranch', () => 'main');
  t.mock.method(git, 'listAgentWorktrees', () => []);
  t.mock.method(progress, 'createFinishProgress', () => ({
    eventEnv: {},
    start() {},
    complete() {},
    skip() {},
    trackFailure: (action) => action()
  }));
  t.mock.method(pr, 'openPullRequest', () =>
    assert.fail('CLI must hand off to preflight before opening a PR')
  );
  const invoke = t.mock.method(runtime, 'invokePackageAsset', () => {});
  const { branch } = require('../package/gitguardex/src/cli/commands/branch');

  const finishArgs = ['--branch', 'agent/x', '--via-pr'];
  const finish = (flags, expectedFlags = flags) => {
    const callsBefore = invoke.mock.callCount();
    branch(['finish', ...finishArgs, ...flags]);
    assert.equal(invoke.mock.callCount(), callsBefore + 1);
    const [asset, args, { env }] = invoke.mock.calls.at(-1).arguments;
    assert.equal(asset, 'branchFinish');
    assert.deepEqual(args, [...finishArgs, ...expectedFlags]);
    assert.equal(env.GUARDEX_FINISH_GATE_DONE, '0');
    assert.equal(env.GUARDEX_FINISH_REVIEWED_HEAD, '');
    assert.equal(env.GUARDEX_FINISH_REVIEWED_BASE, '');
  };

  finish([]);
  const unrelatedJob =
    'jobs:\n  unrelated:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n';
  for (const trigger of [
    'on: [pull_request]\n',
    'on:\n  pull_request:\n    branches: [other-base]\n    types: [closed]\n',
    'on: push # pull_request\n',
    'on:\n  pull_request: {}\n',
    '"on": pull_request\n'
  ]) {
    fs.writeFileSync(workflowFile, trigger + unrelatedJob);
    finish([]);
    finish(['--allow-no-checks'], []);
  }
  finish(['--no-preflight']);
  finish(['--preflight']);
});

test('named CI checks come from env or git config, and explicit preflight choices win', () => {
  const { finishCiChecks } = require('../package/gitguardex/src/cli/commands/branch');
  const config = (value) => () => value;
  const pr = ['--via-pr'];

  assert.deepEqual(finishCiChecks('/repo', pr, {}, config('test, lint ,test')), ['test', 'lint']);
  assert.deepEqual(
    finishCiChecks('/repo', ['--mode', 'pr'], { GUARDEX_FINISH_CI_CHECKS: 'ci' }, config('x')),
    ['ci']
  );
  assert.deepEqual(finishCiChecks('/repo', pr, { GUARDEX_FINISH_CI_CHECKS: '' }, config('x')), []);
  assert.deepEqual(finishCiChecks('/repo', pr, {}, config('')), []);
  for (const flags of [
    [],
    ['--via-pr', '--preflight'],
    ['--via-pr', '--no-preflight'],
    ['--via-pr', '--direct-only'],
    ['--via-pr', '--no-push']
  ]) {
    assert.deepEqual(finishCiChecks('/repo', flags, {}, config('test')), [], flags.join(' '));
  }
  assert.deepEqual(
    finishCiChecks('/repo', pr, { GUARDEX_FINISH_PREFLIGHT: 'true' }, config('test')),
    []
  );
});

function harness(overrides = {}, successNames = ['test', 'lint', 'docs']) {
  const calls = [];
  const stages = [];
  const progressStub = Object.fromEntries(
    ['start', 'complete', 'skip', 'fail'].map((method) => [
      method,
      (stage, detail) => stages.push([method, stage, detail])
    ])
  );
  const bases = ['base1', 'base1'];
  const deps = {
    openPullRequest: () => ({ pr: { number: 7, headRefOid: 'head1', isDraft: true } }),
    markPullRequestReady: () => {
      calls.push('ready');
    },
    readHeadSha: () => 'head1',
    readBaseSha: () => bases.shift(),
    baselineFailures: () => ({ failing: new Set(['flaky']) }),
    waitForGreenCi: (_repo, _branch, options) => {
      calls.push([
        'ci',
        options.expectHeadSha,
        options.requireChecks,
        [...options.baselineFailures]
      ]);
      return { status: 'green', pr: { mergeStateStatus: 'CLEAN', successNames } };
    },
    waitForPullRequestHead: () => assert.fail('head already current'),
    ...overrides
  };
  const run = (options = { gateBaseline: true, ciChecks: ['test', 'lint'], agentQuiet: true }) =>
    enforceCiGate(
      {
        repoRoot: '/repo',
        worktreePath: '/wt',
        branch: 'agent/x',
        baseBranch: 'main',
        options,
        progress: progressStub
      },
      deps
    );
  return { calls, stages, bases, run };
}

test('CI gate skips the local preflight only when every named check passed on the pushed head', () => {
  const ok = harness();
  assert.deepEqual(ok.run(), { prNumber: 7, reviewedHeadSha: 'head1', reviewedBaseSha: 'base1' });
  assert.deepEqual(ok.calls, ['ready', ['ci', 'head1', true, ['flaky']]]);
  assert.ok(ok.stages.some(([method, stage]) => method === 'skip' && stage === 'review'));

  // An unrelated green workflow does not stand in for the suite.
  const missing = harness({}, ['docs', 'lint']);
  assert.equal(missing.run().requiresLocalPreflight, true);
  assert.ok(
    missing.stages.some(([, stage, detail]) => stage === 'ci' && /did not pass: test/.test(detail))
  );

  // CI tested an older base: run the suite locally against the new one.
  const moved = harness();
  moved.bases.splice(0, 2, 'base1', 'base2');
  assert.deepEqual(moved.run(), {
    prNumber: 7,
    reviewedHeadSha: 'head1',
    reviewedBaseSha: 'base2',
    requiresLocalPreflight: true
  });

  const disabled = harness({
    waitForGreenCi: () => ({
      status: 'green',
      requiresLocalPreflight: true,
      pr: { successNames: ['test', 'lint'] }
    })
  });
  assert.equal(disabled.run().requiresLocalPreflight, true);

  assert.throws(() => harness().run({ ciChecks: [' '] }), /no named CI checks/);
});

test('CI gate refuses to merge on red CI or a stale PR head', () => {
  const failed = harness({
    waitForGreenCi: () => ({ status: 'checks-failed', newFailures: ['test'] })
  });
  assert.throws(() => failed.run(), /CI checks failed\/cancelled on PR #7/);
  assert.ok(failed.stages.some(([method, stage]) => method === 'fail' && stage === 'ci'));

  const stale = harness({
    openPullRequest: () => ({ pr: { number: 7, headRefOid: 'old', isDraft: false } }),
    waitForPullRequestHead: () => ({ status: 'stale-head', pr: { headSha: 'old' } })
  });
  assert.throws(() => stale.run(), /still reports head old/);
  assert.ok(!stale.calls.includes('ready'));
});
