const test = require('node:test');
const assert = require('node:assert');

const { evaluateReviewGate } = require('../package/gitguardex/src/review/pull-request');
const {
  waitForGreenCi,
  waitForPullRequestHead,
  runReviewGate,
} = require('../package/gitguardex/src/finish/review-gate');
const { parseFinishArgs } = require('../package/gitguardex/src/cli/args');

// ---- evaluateReviewGate (pure) ------------------------------------------

test('evaluateReviewGate blocks on high/critical, passes on empty/low/medium', () => {
  assert.deepEqual(evaluateReviewGate([]), { clean: true, blocking: [] });
  assert.equal(evaluateReviewGate(null).clean, true);
  assert.equal(
    evaluateReviewGate([{ severity: 'low' }, { severity: 'medium' }]).clean,
    true,
  );

  const high = evaluateReviewGate([{ severity: 'medium' }, { severity: 'high', path: 'a', line: 1, message: 'x' }]);
  assert.equal(high.clean, false);
  assert.equal(high.blocking.length, 1);

  assert.equal(evaluateReviewGate([{ severity: 'CRITICAL' }]).clean, false, 'severity match is case-insensitive');
});

test('evaluateReviewGate honors custom blockSeverities', () => {
  const r = evaluateReviewGate([{ severity: 'medium' }], { blockSeverities: ['medium', 'high', 'critical'] });
  assert.equal(r.clean, false);
});

// ---- waitForGreenCi (injected clock + status) ---------------------------

// A controllable clock: time only advances when the gate "sleeps".
function makeClock() {
  const clock = { t: 0 };
  return {
    now: () => clock.t,
    sleep: (seconds) => { clock.t += seconds * 1000; },
  };
}
function constStatus(snap) {
  return () => snap;
}
function seqStatus(snaps) {
  let i = 0;
  return () => snaps[Math.min(i++, snaps.length - 1)];
}
const GREEN = { checks: { failed: 0, pending: 0, total: 1 }, isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' };

test('waitForGreenCi returns green when settled + mergeable + has checks', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', { ...c, getStatus: constStatus(GREEN) });
  assert.equal(r.status, 'green');
});

test('waitForGreenCi lets checks register before it accepts green or BLOCKED', () => {
  const pending = { ...GREEN, checks: { failed: 0, pending: 1, total: 2 }, mergeStateStatus: 'BLOCKED' };
  const failed = { ...GREEN, checks: { failed: 1, pending: 0, total: 2 }, mergeStateStatus: 'UNSTABLE' };
  const early = [GREEN, { ...GREEN, mergeStateStatus: 'BLOCKED' }];
  for (const first of early) {
    for (const [last, status] of [[GREEN, 'green'], [failed, 'checks-failed']]) {
      const r = waitForGreenCi('repo', 'br', {
        ...makeClock(), pollSeconds: 15, registrationSeconds: 60, getStatus: seqStatus([first, pending, last]),
      });
      assert.equal(r.status, status);
    }
  }
  const c = makeClock();
  const blocked = waitForGreenCi('repo', 'br', {
    ...c, pollSeconds: 15, registrationSeconds: 60, getStatus: constStatus(early[1]),
  });
  assert.equal(blocked.status, 'merge-blocked');
  assert.equal(c.now(), 60_000);
});

test('waitForGreenCi fails closed on failed checks', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', {
    ...c, getStatus: constStatus({ checks: { failed: 1, pending: 0, total: 2 }, mergeable: 'MERGEABLE', isDraft: false }),
  });
  assert.equal(r.status, 'checks-failed');
});

test('waitForGreenCi waits through pending then returns green', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', {
    ...c,
    pollSeconds: 5,
    getStatus: seqStatus([
      {
        checks: { failed: 0, pending: 2, total: 2 },
        isDraft: false,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'BLOCKED',
      },
      GREEN,
    ]),
  });
  assert.equal(r.status, 'green');
});

test('waitForGreenCi blocks a check-less PR after the grace window (the promote->merge race guard)', () => {
  const c = makeClock();
  const noChecks = { checks: { failed: 0, pending: 0, total: 0 }, isDraft: false, mergeable: 'MERGEABLE' };
  const r = waitForGreenCi('repo', 'br', {
    ...c,
    pollSeconds: 15,
    noChecksGraceSeconds: 30,
    timeoutSeconds: 600,
    requireChecks: true,
    getStatus: constStatus(noChecks),
  });
  assert.equal(r.status, 'no-checks');
});

test('waitForGreenCi treats a freshly-promoted PR (checks not registered yet) as green once a check appears', () => {
  const c = makeClock();
  const noChecks = { checks: { failed: 0, pending: 0, total: 0 }, isDraft: false, mergeable: 'MERGEABLE' };
  const r = waitForGreenCi('repo', 'br', {
    ...c,
    pollSeconds: 15,
    noChecksGraceSeconds: 60,
    getStatus: seqStatus([noChecks, noChecks, GREEN]), // check registers before grace expires
  });
  assert.equal(r.status, 'green');
});

test('waitForGreenCi passes a check-less PR when --allow-no-checks (requireChecks false)', () => {
  const c = makeClock();
  const noChecks = { checks: { failed: 0, pending: 0, total: 0 }, isDraft: false, mergeable: 'MERGEABLE' };
  const r = waitForGreenCi('repo', 'br', { ...c, requireChecks: false, getStatus: constStatus(noChecks) });
  assert.equal(r.status, 'green');
});

test('disabled Actions fallback needs zero checks, the reviewed head and a positive GitHub merge verdict', () => {
  const zero = { ...GREEN, headSha: 'reviewed-sha', checks: { failed: 0, pending: 0, total: 0 } };
  for (const [snap, expected, probeCount] of [
    [zero, 'green', 1],
    [{ ...zero, mergeStateStatus: 'UNKNOWN' }, 'timeout', 0],
    [{ ...zero, mergeStateStatus: 'BLOCKED' }, 'merge-blocked', 0],
    [{ ...zero, headSha: 'unreviewed-sha' }, 'stale-head', 0],
    [{ ...zero, checks: { failed: 1, pending: 0, total: 1 } }, 'checks-failed', 0],
    [{ ...zero, checks: { failed: 0, pending: 1, total: 1 } }, 'timeout', 0],
  ]) {
    let calls = 0;
    const clock = makeClock();
    const result = waitForGreenCi('repo', 'br', {
      ...clock,
      expectHeadSha: 'reviewed-sha',
      noChecksGraceSeconds: 30,
      timeoutSeconds: 45,
      getStatus: constStatus(snap),
      disabledActionsFallback: () => {
        calls += 1;
        assert.equal(clock.now(), 30_000, 'wait for CI registration before probing');
        return true;
      },
    });
    assert.equal(result.status, expected);
    assert.equal(result.requiresLocalPreflight, expected === 'green' ? true : undefined);
    assert.equal(calls, probeCount);
  }
  assert.equal(waitForGreenCi('repo', 'br', {
    ...makeClock(),
    expectHeadSha: 'reviewed-sha',
    getStatus: constStatus(zero),
    disabledActionsFallback: () => false,
  }).status, 'no-checks');
});

test('disabled Actions fallback rechecks the PR for changes during the workflow probe', () => {
  const zero = { ...GREEN, headSha: 'reviewed-sha', checks: { failed: 0, pending: 0, total: 0 } };
  for (const [snapshotAfterProbe, expected] of [
    [{ ...zero, checks: { failed: 1, pending: 0, total: 1 } }, 'checks-failed'],
    [{ ...zero, checks: { failed: 0, pending: 1, total: 1 } }, 'timeout'],
    [{ ...zero, headSha: 'new-head' }, 'stale-head'],
    [{ ...zero, mergeStateStatus: 'BLOCKED' }, 'merge-blocked'],
  ]) {
    let probed = false;
    const result = waitForGreenCi('repo', 'br', {
      ...makeClock(),
      expectHeadSha: 'reviewed-sha',
      noChecksGraceSeconds: 30,
      timeoutSeconds: 45,
      getStatus: () => (probed ? snapshotAfterProbe : zero),
      disabledActionsFallback: () => {
        probed = true;
        return true;
      },
    });
    assert.equal(result.status, expected);
    assert.equal(result.requiresLocalPreflight, undefined);
  }
});

test('waitForGreenCi fails closed on a CANCELLED check (the H1 fail-open)', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', {
    ...c,
    getStatus: constStatus({
      checks: { failed: 0, cancelled: 1, pending: 0, success: 0, other: 0, total: 1 },
      isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    }),
  });
  assert.equal(r.status, 'checks-failed');
});

test('waitForGreenCi blocks on a non-mergeable mergeStateStatus (UNSTABLE/BLOCKED)', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', {
    ...c,
    getStatus: constStatus({
      checks: { failed: 0, cancelled: 0, pending: 0, success: 1, other: 0, total: 1 },
      isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE',
    }),
  });
  assert.equal(r.status, 'merge-blocked');
});

test('waitForGreenCi blocks UNSTABLE when a skipped check accompanies audited billing waivers', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', {
    ...c,
    getStatus: constStatus({
      checks: {
        failed: 0, cancelled: 0, pending: 0, success: 0, skipped: 1, waived: 2, other: 0, total: 3,
      },
      billingWaivedNames: ['build', 'review'],
      isDraft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'UNSTABLE',
    }),
  });

  assert.equal(r.status, 'merge-blocked');
});

test('waitForGreenCi passes without a GitHub verdict when a skipped check accompanies audited billing waivers', () => {
  // Skipped checks are now included in the allAccountedFor formula, so a PR
  // where every non-pending check is either success, waived, or skipped can
  // proceed even without a GitHub CLEAN verdict.
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', {
    ...c,
    pollSeconds: 60,
    timeoutSeconds: 120,
    getStatus: constStatus({
      checks: {
        failed: 0, cancelled: 0, pending: 0, success: 0, skipped: 1, waived: 2, other: 0, total: 3,
      },
      billingWaivedNames: ['build', 'review'],
      isDraft: false,
      mergeable: 'MERGEABLE',
    }),
  });

  assert.equal(r.status, 'green');
});

test('waitForGreenCi accepts UNSTABLE when every non-success check has an audited billing waiver', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', {
    ...c,
    getStatus: constStatus({
      checks: {
        failed: 0, cancelled: 0, pending: 0, success: 0, skipped: 0, waived: 2, other: 0, total: 2,
      },
      billingWaivedNames: ['build', 'review'],
      isDraft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'UNSTABLE',
    }),
  });

  assert.equal(r.status, 'green');
  assert.deepEqual(r.billingWaivedNames, ['build', 'review']);
});

test('waitForGreenCi does not let billing waivers override BLOCKED branch protection', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', {
    ...c,
    getStatus: constStatus({
      checks: { failed: 0, cancelled: 0, pending: 0, success: 0, waived: 1, other: 0, total: 1 },
      billingWaivedNames: ['build'],
      isDraft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'BLOCKED',
    }),
  });

  assert.equal(r.status, 'merge-blocked');
});

test('waitForGreenCi fails closed when waived-check names do not account for the waived count', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', {
    ...c,
    getStatus: constStatus({
      checks: { failed: 0, cancelled: 0, pending: 0, success: 0, waived: 2, other: 0, total: 2 },
      billingWaivedNames: ['build'],
      isDraft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
    }),
  });

  assert.equal(r.status, 'timeout');
});

test('waitForGreenCi will NOT pass an other-state check (ACTION_REQUIRED) without a GitHub verdict', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', {
    ...c,
    pollSeconds: 60,
    timeoutSeconds: 120,
    getStatus: constStatus({
      checks: { failed: 0, cancelled: 0, pending: 0, success: 0, other: 1, total: 1 },
      isDraft: false, mergeable: 'MERGEABLE', // no mergeStateStatus -> require all-success
    }),
  });
  assert.equal(r.status, 'timeout'); // never green: other>0 and no GitHub CLEAN verdict
});

test('waitForGreenCi passes an other-state check (NEUTRAL) when GitHub says CLEAN', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', {
    ...c,
    getStatus: constStatus({
      checks: { failed: 0, cancelled: 0, pending: 0, success: 0, other: 1, total: 1 },
      isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    }),
  });
  assert.equal(r.status, 'green');
});

test('waitForGreenCi times out when CI never settles', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', {
    ...c,
    pollSeconds: 30,
    timeoutSeconds: 120,
    getStatus: constStatus({ checks: { failed: 0, pending: 1, total: 1 }, isDraft: false, mergeable: 'UNKNOWN' }),
  });
  assert.equal(r.status, 'timeout');
});

test('waitForGreenCi refuses to call green on a head that is not the pushed commit', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', {
    ...c,
    pollSeconds: 30,
    timeoutSeconds: 120,
    expectHeadSha: 'new-sha',
    getStatus: constStatus({ ...GREEN, headSha: 'old-sha' }),
  });
  assert.equal(r.status, 'stale-head', 'green on the replaced commit is not green on ours');
});

test('waitForGreenCi fails closed when the snapshot carries no head sha at all', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', {
    ...c, pollSeconds: 30, timeoutSeconds: 120, expectHeadSha: 'new-sha', getStatus: constStatus(GREEN),
  });
  assert.equal(r.status, 'stale-head', 'unprovable freshness blocks, same as proven staleness');
});

test('waitForGreenCi goes green once the PR head catches up to the pushed commit', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', {
    ...c,
    pollSeconds: 30,
    timeoutSeconds: 300,
    expectHeadSha: 'new-sha',
    getStatus: seqStatus([
      { ...GREEN, headSha: 'old-sha' },
      { ...GREEN, headSha: 'new-sha' },
    ]),
  });
  assert.equal(r.status, 'green');
});

test('waitForGreenCi ignores head pinning when no commit was pushed mid-run', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', { ...c, getStatus: constStatus({ ...GREEN, headSha: 'any' }) });
  assert.equal(r.status, 'green');
});

test('waitForPullRequestHead waits until GitHub exposes the pushed commit', () => {
  const c = makeClock();
  const r = waitForPullRequestHead('repo', 'br', 'new-sha', {
    ...c,
    pollSeconds: 2,
    getStatus: seqStatus([
      { headSha: 'old-sha' },
      { headSha: 'new-sha' },
    ]),
  });

  assert.equal(r.status, 'current');
  assert.equal(r.pr.headSha, 'new-sha');
});

test('waitForPullRequestHead fails closed instead of reviewing a stale PR diff', () => {
  const c = makeClock();
  const r = waitForPullRequestHead('repo', 'br', 'new-sha', {
    ...c,
    pollSeconds: 2,
    timeoutSeconds: 4,
    getStatus: constStatus({ headSha: 'old-sha' }),
  });

  assert.equal(r.status, 'stale-head');
  assert.equal(r.pr.headSha, 'old-sha');
});

// ---- runReviewGate orchestration (injected deps) ------------------------

function gateDeps(over = {}) {
  return {
    openPullRequest: () => ({ pr: { number: 42 } }),
    readHeadSha: () => 'initial-sha',
    readBaseSha: () => 'base-sha',
    waitForPullRequestHead: (_repoRoot, _branch, expectedHeadSha) => ({
      status: 'current', pr: { headSha: expectedHeadSha },
    }),
    runPrReview: () => assert.fail('finish must not start an AI review'),
    runReviewFix: () => assert.fail('finish must not edit the branch'),
    markPullRequestReady: () => {},
    resolveOwnReviewThreads: () => ({ ok: true, resolved: 0 }),
    waitForGreenCi: () => ({ status: 'green', pr: { mergeStateStatus: 'CLEAN' } }),
    ...over,
  };
}
const gateArgs = { repoRoot: '/r', branch: 'agent/x/y', baseBranch: 'main', options: {} };

test('runReviewGate passes on green CI without a review', () => {
  assert.deepEqual(runReviewGate(gateArgs, gateDeps()), {
    prNumber: 42, reviewedHeadSha: 'initial-sha', reviewedBaseSha: 'base-sha',
  });
});

test('runReviewGate pins CI to the pushed commit and waits for checks to register', () => {
  let expected;
  runReviewGate(gateArgs, gateDeps({
    waitForGreenCi: (_repo, _branch, options) => {
      expected = options.expectHeadSha;
      assert.equal(options.registrationSeconds, 60);
      return { status: 'green', pr: { mergeStateStatus: 'CLEAN' } };
    },
  }));
  assert.equal(expected, 'initial-sha');
});

test('gated finish refreshes one PR status before CI and at the end without depending on publication', () => {
  const events = [];
  const publishEvidence = (cwd, number, options) => {
    events.push([
      cwd, number, options.expectedHead, options.expectedBase, options.expectedBaseBranch,
      options.gatePhase, options.checkingBody,
    ]);
    if (options.gatePhase === 'checking') return { body: 'published checking status' };
    throw new Error('comment write failed');
  };
  runReviewGate(gateArgs, gateDeps({
    publishEvidence,
    waitForGreenCi: () => {
      events.push('CI');
      return { status: 'green', pr: { mergeStateStatus: 'CLEAN' } };
    },
  }));
  assert.deepEqual(events.splice(0), [
    ['/r', '42', 'initial-sha', 'base-sha', 'main', 'checking', undefined], 'CI',
    ['/r', '42', 'initial-sha', 'base-sha', 'main', 'checked', 'published checking status'],
  ]);

  assert.throws(() => runReviewGate(gateArgs, gateDeps({
    publishEvidence,
    markPullRequestReady: () => { throw new Error('GitHub unavailable'); },
  })), /GitHub unavailable/);
  assert.deepEqual(events, [['/r', '42', 'initial-sha', 'base-sha', 'main', 'paused', undefined]]);
});

test('runReviewGate refuses missing base and source/base drift while CI runs', () => {
  let publications = 0;
  assert.throws(() => runReviewGate(gateArgs, gateDeps({
    readBaseSha: () => '',
    publishEvidence: () => { publications++; },
  })), /cannot resolve the remote base/);
  assert.equal(publications, 0, 'do not publish a gate phase without a known base');
  for (const key of ['readBaseSha', 'readHeadSha']) {
    let reads = 0;
    assert.throws(() => runReviewGate(gateArgs, gateDeps({
      [key]: () => (++reads === 1 ? 'before' : 'after'),
    })), /source or base changed/);
  }
});

test('one pass: close own threads, mark ready, preflight, CI; review flags change nothing', () => {
  for (const options of [
    {},
    { smart: true, gateAutofix: true, gateAutofixRounds: Infinity, reviewProvider: 'codex', reviewModel: 'x' },
  ]) {
    for (const isDraft of [true, false]) {
      const calls = [];
      runReviewGate({ ...gateArgs, options, preflight: () => calls.push('preflight') }, gateDeps({
        openPullRequest: () => {
          calls.push('pr');
          return { pr: { number: 42, isDraft, baseRefName: 'main', headRefOid: 'initial-sha' } };
        },
        waitForPullRequestHead: () => assert.fail('no extra poll for an already confirmed head'),
        resolveOwnReviewThreads: (number) => {
          calls.push(`threads ${number}`);
          return { ok: true, resolved: 175 };
        },
        markPullRequestReady: () => { calls.push('ready'); },
        waitForGreenCi: () => { calls.push('ci'); return { status: 'green', pr: {} }; },
      }));
      assert.deepEqual(calls, ['pr', 'threads 42', ...(isDraft ? ['ready'] : []), 'preflight', 'ci']);
    }
  }
});

test('a failure to close review threads leaves the decision to GitHub', () => {
  const deps = (status) => gateDeps({
    resolveOwnReviewThreads: () => ({ ok: false, resolved: 3, output: 'rate limited' }),
    waitForGreenCi: () => ({ status, pr: { mergeStateStatus: status === 'green' ? 'CLEAN' : 'BLOCKED' } }),
  });
  assert.equal(runReviewGate(gateArgs, deps('green')).prNumber, 42);
  assert.throws(() => runReviewGate(gateArgs, deps('merge-blocked')), /mergeStateStatus=BLOCKED/);
});

test('runReviewGate never waits for CI on a stale head or a PR it could not mark ready', () => {
  const waitForGreenCi = () => assert.fail('must not reach CI');
  assert.throws(() => runReviewGate(gateArgs, gateDeps({
    waitForGreenCi,
    waitForPullRequestHead: () => ({ status: 'stale-head', pr: { headSha: 'previous-sha' } }),
  })), /still reports head previous-sha.*initial-sha/s);
  assert.throws(() => runReviewGate(gateArgs, gateDeps({
    waitForGreenCi,
    markPullRequestReady: () => ({ ok: false, output: 'ready failed' }),
  })), /could not mark PR #42 ready[\s\S]*ready failed/);
});

test('runReviewGate reports billing-waived checks so callers can require local preflight', () => {
  const deps = gateDeps({
    waitForGreenCi: () => ({
      status: 'green',
      pr: { mergeStateStatus: 'UNSTABLE' },
      billingWaivedNames: ['build', 'review'],
    }),
  });

  assert.deepEqual(runReviewGate(gateArgs, deps), {
    prNumber: 42,
    billingChecksWaived: ['build', 'review'],
    requiresLocalPreflight: true,
    reviewedHeadSha: 'initial-sha',
    reviewedBaseSha: 'base-sha',
  });
});

test('runReviewGate returns the reviewed revision and requires local preflight when Actions is disabled', () => {
  const deps = gateDeps({
    waitForGreenCi: () => ({
      status: 'green',
      pr: { mergeStateStatus: 'CLEAN' },
      requiresLocalPreflight: true,
    }),
  });

  assert.deepEqual(runReviewGate(gateArgs, deps), {
    prNumber: 42,
    reviewedHeadSha: 'initial-sha',
    reviewedBaseSha: 'base-sha',
    requiresLocalPreflight: true,
  });
});

test('runReviewGate blocks when CI checks fail', () => {
  const deps = gateDeps({ waitForGreenCi: () => ({ status: 'checks-failed', pr: {} }) });
  assert.throws(() => runReviewGate(gateArgs, deps), /CI checks failed/);
});

test('runReviewGate blocks when GitHub reports the PR not mergeable', () => {
  const deps = gateDeps({ waitForGreenCi: () => ({ status: 'merge-blocked', pr: { mergeStateStatus: 'BLOCKED' } }) });
  assert.throws(() => runReviewGate(gateArgs, deps), /mergeStateStatus=BLOCKED/);
});

test('runReviewGate merge-blocked error includes actionable hint for DIRTY (conflicts)', () => {
  const deps = gateDeps({ waitForGreenCi: () => ({ status: 'merge-blocked', pr: { mergeStateStatus: 'DIRTY' } }) });
  assert.throws(
    () => runReviewGate(gateArgs, deps),
    (err) => /mergeStateStatus=DIRTY/.test(err.message) && /resolve conflicts/.test(err.message),
  );
});

test('runReviewGate merge-blocked error includes actionable hint for BEHIND (update branch)', () => {
  const deps = gateDeps({ waitForGreenCi: () => ({ status: 'merge-blocked', pr: { mergeStateStatus: 'BEHIND' } }) });
  assert.throws(
    () => runReviewGate(gateArgs, deps),
    (err) => /mergeStateStatus=BEHIND/.test(err.message) && /update the branch/.test(err.message),
  );
});

test('runReviewGate merge-blocked error includes actionable hint for UNSTABLE (failing checks)', () => {
  const deps = gateDeps({ waitForGreenCi: () => ({ status: 'merge-blocked', pr: { mergeStateStatus: 'UNSTABLE' } }) });
  assert.throws(
    () => runReviewGate(gateArgs, deps),
    (err) => /mergeStateStatus=UNSTABLE/.test(err.message) && /wait for non-required/.test(err.message),
  );
});

test('runReviewGate blocks a check-less PR unless --allow-no-checks', () => {
  const deps = gateDeps({ waitForGreenCi: () => ({ status: 'no-checks', pr: {} }) });
  assert.throws(() => runReviewGate(gateArgs, deps), /no CI checks/);
});

// ---- parseFinishArgs gate flags -----------------------------------------

test('parseFinishArgs: gate is OFF by default (backward compatible)', () => {
  const o = parseFinishArgs(['--via-pr', '--wait-for-merge', '--cleanup']);
  assert.equal(o.gateReview, false);
  assert.equal(o.reviewProvider, undefined, 'the reviewer can use its automatic default');
  assert.equal(o.allowNoChecks, false);
});

test('parseFinishArgs: --gate-review opts in; --no-gate-review / --skip-review-gate opt out', () => {
  assert.equal(parseFinishArgs(['--gate-review']).gateReview, true);
  assert.equal(parseFinishArgs(['--gate-review', '--no-gate-review']).gateReview, false);
  assert.equal(parseFinishArgs(['--gate-review', '--skip-review-gate']).gateReview, false);
});

test('parseFinishArgs: --review-provider validates and --allow-no-checks parses', () => {
  assert.equal(parseFinishArgs(['--gate-review', '--review-provider', 'claude']).reviewProvider, 'claude');
  assert.equal(parseFinishArgs(['--gate-review', '--allow-no-checks']).allowNoChecks, true);
  assert.throws(() => parseFinishArgs(['--review-provider', 'bogus']), /codex\|claude/);
});

test('parseFinishArgs: --review-model names the model, and demands a value', () => {
  assert.equal(parseFinishArgs([]).reviewModel, '', 'empty means the provider default');
  assert.equal(parseFinishArgs(['--gate-review', '--review-model', 'sonnet']).reviewModel, 'sonnet');
  assert.throws(() => parseFinishArgs(['--review-model']), /requires a model name/);
  assert.throws(() => parseFinishArgs(['--review-model', '--cleanup']), /requires a model name/);
});

test('parseFinishArgs: --review-timeout-ms sets the provider timeout, and demands a positive integer', () => {
  assert.equal(parseFinishArgs([]).reviewTimeoutMs, undefined);
  assert.equal(parseFinishArgs(['--gate-review', '--review-timeout-ms', '60000']).reviewTimeoutMs, 60_000);
  assert.throws(() => parseFinishArgs(['--review-timeout-ms']), /positive integer/);
  assert.throws(() => parseFinishArgs(['--review-timeout-ms', '0']), /positive integer/);
});

test('parseFinishArgs: CI waits for review by default; --no-gate-serial-ci opts into overlap', () => {
  assert.equal(parseFinishArgs(['--gate-review']).gateSerialCi, true);
  assert.equal(parseFinishArgs(['--gate-review'], { gateSerialCi: false }).gateSerialCi, false);
  assert.equal(parseFinishArgs(['--gate-review', '--gate-serial-ci']).gateSerialCi, true);
  assert.equal(parseFinishArgs(['--gate-serial-ci', '--no-gate-serial-ci']).gateSerialCi, false);
});

test('runReviewGate blocks when the PR head never catches up to the pushed commit', () => {
  const deps = gateDeps({ waitForGreenCi: () => ({ status: 'stale-head', pr: { headSha: 'old-sha' } }) });
  assert.throws(() => runReviewGate(gateArgs, deps), /still reports head old-sha/);
});

test('waitForGreenCi passes when all checks are skipped and GitHub says CLEAN', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', {
    ...c,
    getStatus: constStatus({
      checks: { failed: 0, cancelled: 0, pending: 0, success: 0, skipped: 2, other: 0, total: 2 },
      isDraft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
    }),
  });
  assert.equal(r.status, 'green');
});

test('waitForGreenCi passes without a GitHub verdict when checks are all success or skipped', () => {
  const c = makeClock();
  const r = waitForGreenCi('repo', 'br', {
    ...c,
    getStatus: constStatus({
      checks: { failed: 0, cancelled: 0, pending: 0, success: 1, skipped: 1, other: 0, total: 2 },
      isDraft: false,
      mergeable: 'MERGEABLE',
      // no mergeStateStatus — falls back to allAccountedFor
    }),
  });
  assert.equal(r.status, 'green');
});

