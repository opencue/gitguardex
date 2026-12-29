const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const git = require('../package/gitguardex/src/git');
const runtime = require('../package/gitguardex/src/core/runtime');
const pr = require('../package/gitguardex/src/pull-request');
const progress = require('../package/gitguardex/src/finish/progress');
const { enforceCiGate, waitForGreenCi, waitForPullRequestHead } = require('../package/gitguardex/src/finish/review-gate');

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
    assert.deepEqual(args, [...finishArgs, ...expectedFlags, '--no-auto-promote']);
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
    mergeCheckStatus: (_repo, number, base, head, names) => {
      calls.push(['merge checks', number, base, head, names]);
      return 'passed';
    },
    baselineFailures: () => ({ failing: new Set(['flaky']) }),
    waitForGreenCi: (_repo, _branch, options) => {
      calls.push([
        'ci',
        options.expectHeadSha,
        options.requireChecks,
        [...options.baselineFailures],
        options.checkNames
      ]);
      return {
        status: 'green',
        pr: { mergeStateStatus: 'CLEAN', successNames },
        mergeChecksPassed: options.verifyMergeChecks() === 'passed'
      };
    },
    waitForPullRequestHead: () => ({ status: 'current', pr: { headSha: 'head1', base: 'main' } }),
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
  assert.deepEqual(ok.calls, [
    'ready',
    ['ci', 'head1', true, ['flaky'], ['test', 'lint']],
    ['merge checks', 7, 'base1', 'head1', ['test', 'lint']]
  ]);
  assert.ok(ok.stages.some(([method, stage]) => method === 'skip' && stage === 'review'));

  // An unrelated green workflow does not stand in for the suite.
  const missing = harness({ mergeCheckStatus: () => 'unverified' }, ['docs', 'lint']);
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

test('CI gate requires checks on the exact test merge commit even when the base stays stable', () => {
  const checks = [
    { __typename: 'CheckRun', name: 'test', conclusion: 'SUCCESS' },
    { __typename: 'StatusContext', context: 'lint', state: 'SUCCESS' }
  ];
  const verify = (baseOid, headOid, pages = [checks]) => (...args) => pr.mergeCheckStatus(
    ...args,
    (_command, argv) => {
      assert.deepEqual(argv.slice(0, 2), ['api', 'graphql']);
      assert.deepEqual(argv.slice(2, 4), ['--paginate', '--slurp']);
      assert.ok(argv.includes('number=7'));
      return {
        status: 0,
        stdout: JSON.stringify(pages.map((nodes, index) => ({
          data: { repository: { pullRequest: { potentialMergeCommit: {
            oid: 'merge1',
            parents: { totalCount: 2, nodes: [{ oid: baseOid }, { oid: headOid }] },
            statusCheckRollup: { contexts: {
              totalCount: pages.reduce((count, page) => count + page.length, 0),
              pageInfo: { hasNextPage: index < pages.length - 1 },
              nodes
            } }
          } } } }
        })))
      };
    }
  );
  const reuse = { openPullRequest: () => ({ created: false, pr: {
    number: 7, headRefOid: 'head1', isDraft: false
  } }) };
  const fallback = (mergeCheckStatus) => harness({ ...reuse, mergeCheckStatus }).run().requiresLocalPreflight;
  assert.equal(fallback(verify('older-base', 'head1')), true);
  assert.equal(fallback(verify('base1', 'older-head')), true);
  assert.equal(fallback(verify('base1', 'head1', [checks.slice(0, 1)])), true);
  assert.equal(fallback(verify('base1', 'head1')), undefined);
  const unrelated = Array.from({ length: 98 }, (_, index) =>
    ({ __typename: 'StatusContext', context: `unrelated-${index}`, state: 'FAILURE' })
  );
  const firstPage = [...checks, ...unrelated];
  assert.equal(fallback(verify('base1', 'head1', [firstPage, unrelated.slice(0, 1)])), undefined);
  // A second context with the same name can prevent a pass, even on a later page.
  const failedLintRun = { __typename: 'CheckRun', name: 'lint', conclusion: 'FAILURE' };
  assert.equal(fallback(verify('base1', 'head1', [firstPage, [failedLintRun]])), true);
  const pendingTest = { ...checks[0], conclusion: null, status: 'IN_PROGRESS' };
  assert.equal(verify('base1', 'head1', [[pendingTest, checks[1]]])(
    '/repo', 7, 'base1', 'head1', ['test', 'lint']
  ), 'pending');
});

test('CI waiter keeps polling for missing named checks and accepts an unrelated red check', (t) => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-named-checks-'));
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
  const fakeGh = path.join(checkout, 'gh');
  fs.writeFileSync(fakeGh, '#!/bin/sh\ncat rollup.json\n', { mode: 0o755 });
  t.mock.getter(require('../package/gitguardex/src/context'), 'GH_BIN', () => fakeGh);
  const snapshot = {
    headRefOid: 'head1',
    baseRefName: 'main',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'UNSTABLE'
  };
  const check = (name, conclusion) => ({ __typename: 'CheckRun', name, conclusion });
  const writeRollup = (mergeStateStatus, ...checks) => fs.writeFileSync(
    path.join(checkout, 'rollup.json'),
    JSON.stringify([{ ...snapshot, mergeStateStatus, statusCheckRollup: checks }])
  );
  const unrelatedRed = check('docs', 'FAILURE');
  const namedGreen = check('test', 'SUCCESS');
  writeRollup('CLEAN', check('docs', 'SUCCESS'));
  let time = 0;
  const wait = (options = {}) => waitForGreenCi(checkout, 'agent/x', {
    checkNames: ['test'],
    expectHeadSha: 'head1',
    timeoutSeconds: 3,
    pollSeconds: 1,
    now: () => time,
    sleep: () => {
      time += 1000;
      writeRollup('UNSTABLE', unrelatedRed, ...(time >= 2000 ? [namedGreen] : []));
    },
    ...options
  });
  assert.equal(wait().status, 'green');
  assert.equal(time, 2000);
  writeRollup('UNSTABLE', unrelatedRed, check('test', 'FAILURE'));
  assert.equal(wait().status, 'checks-failed');
  writeRollup('BLOCKED', unrelatedRed, namedGreen);
  assert.equal(wait().status, 'merge-blocked');

  for (const state of ['DIRTY', 'BEHIND']) {
    writeRollup(state, unrelatedRed);
    assert.equal(wait({ sleep: () => assert.fail('known merge blocker') }).status, 'merge-blocked');
  }

  const runGate = (mergeCheckStatus) => harness({
    waitForGreenCi: (_repo, _branch, options) => wait({
      ...options,
      sleep: () => assert.fail('checks already settled')
    }),
    mergeCheckStatus
  }).run({ ciChecks: ['test'], agentQuiet: true });

  writeRollup('CLEAN', unrelatedRed, check('test', 'SKIPPED'));
  assert.equal(runGate(() => 'unverified').requiresLocalPreflight, true);

  for (const checks of [[unrelatedRed], [unrelatedRed, check('test', 'FAILURE')]]) {
    writeRollup('UNSTABLE', ...checks);
    assert.equal(runGate(() => 'passed').requiresLocalPreflight, undefined);
  }
  assert.throws(() => runGate(() => 'unverified'), /CI checks failed\/cancelled/);
});

test('CI gate rejects a retargeted PR before judging its checks against the original baseline', () => {
  const pending = {
    headSha: 'head1',
    base: 'main',
    checks: { total: 1, pending: 1 }
  };
  const retargeted = {
    ...pending,
    base: 'release',
    checks: { total: 1, failed: 1 },
    failedNames: ['test']
  };
  const snapshots = [pending, retargeted];
  const gate = harness({
    waitForGreenCi: (repo, branch, options) => waitForGreenCi(repo, branch, {
      ...options,
      getStatus: () => snapshots.shift(),
      sleep: () => {}
    }),
    mergeCheckStatus: () => {
      assert.equal(snapshots.length, 1, 'only inspect checks on the expected target');
      return 'unverified';
    }
  });
  assert.throws(() => gate.run(), /targets 'release', expected 'main'/);
});

test('CI gate keeps waiting for pending test merge checks regardless of the head rollup', () => {
  for (const [checks, initialState, mergeable = 'MERGEABLE'] of [
    [{ success: 1 }, 'CLEAN'],
    [{ failed: 1 }, 'UNSTABLE'],
    [{ cancelled: 1 }, 'BLOCKED'],
    [{ failed: 1 }, 'UNKNOWN', 'UNKNOWN']
  ]) {
    let time = 0;
    const result = waitForGreenCi('/repo', 'agent/x', {
      checkNames: ['test'],
      getStatus: () => ({
        mergeable: time ? 'MERGEABLE' : mergeable,
        mergeStateStatus: time ? 'UNSTABLE' : initialState,
        checks: { total: 1, ...checks },
        successNames: checks.success ? ['test'] : []
      }),
      verifyMergeChecks: () => time ? 'passed' : 'pending',
      now: () => time,
      sleep: () => { time += 1000; },
      timeoutSeconds: 2
    });
    assert.equal(time, 1000);
    assert.equal(result.status, 'green');
    assert.equal(result.mergeChecksPassed, true);
  }
});

test('CI gate accepts named checks on a replacement test merge commit after base advances', () => {
  let time = 0;
  const gate = harness({
    readBaseSha: () => time ? 'base2' : 'base1',
    mergeCheckStatus: (_repo, _number, base) => {
      if (!time) return 'pending';
      return base === 'base2' ? 'passed' : 'unverified';
    },
    waitForGreenCi: (repo, branch, options) => waitForGreenCi(repo, branch, {
      ...options,
      getStatus: () => ({
        headSha: 'head1',
        base: 'main',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'UNSTABLE',
        checks: { total: 0 },
        hasAnyChecks: true
      }),
      now: () => time,
      sleep: () => { time += 1000; },
      timeoutSeconds: 2
    })
  });
  assert.deepEqual(gate.run(), { prNumber: 7, reviewedHeadSha: 'head1', reviewedBaseSha: 'base2' });
  assert.equal(time, 1000);
});

test('CI gate checks a draft PR target before promoting it even when its head is current', () => {
  for (const base of ['main', 'release']) {
    const gate = harness({
      openPullRequest: () => ({
        pr: { number: 7, headRefOid: 'head1', baseRefName: 'main', isDraft: true }
      }),
      waitForPullRequestHead: (repo, branch, head, options) => waitForPullRequestHead(repo, branch, head, {
        ...options,
        getStatus: () => ({ headSha: 'head1', base }),
        sleep: () => assert.fail('head already current')
      })
    });
    if (base === 'main') {
      assert.equal(gate.run().requiresLocalPreflight, undefined);
      assert.ok(gate.calls.includes('ready'));
    } else {
      assert.throws(() => gate.run(), /targets 'release', expected 'main'/);
      assert.deepEqual(gate.calls, []);
    }
  }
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
