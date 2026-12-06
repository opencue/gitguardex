'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const quota = require('../package/gitguardex/src/review/codex-quota');
const prReview = require('../package/gitguardex/src/pr-review');
const { parsePrReviewArgs } = require('../package/gitguardex/src/cli/args');

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const usage = (primary, secondary) => ({
  plan_type: 'plus',
  rate_limit: {
    primary_window: {
      used_percent: primary,
      reset_after_seconds: 3600,
      limit_window_seconds: 18000
    },
    secondary_window: {
      used_percent: secondary,
      reset_at: NOW / 1000 + 86400,
      limit_window_seconds: 604800
    }
  }
});

test('quotaFromUsage marks the account exhausted when any window is at 100%', () => {
  assert.equal(quota.quotaFromUsage(usage(40, 70), NOW).exhausted, false);
  const weekly = quota.quotaFromUsage(usage(40, 100), NOW);
  assert.equal(weekly.exhausted, true);
  assert.deepEqual(
    weekly.blocking.map((w) => w.name),
    ['weekly']
  );
  assert.equal(weekly.blocking[0].resetAt.toISOString(), '2026-12-06T12:00:00.000Z');
  const fiveHour = quota.quotaFromUsage(usage(100, 10), NOW);
  assert.equal(fiveHour.blocking[0].resetAt.toISOString(), '2026-12-05T13:00:00.000Z');
  assert.match(
    quota.describeQuota(fiveHour),
    /exhausted: 5h 100% \(resets 2026-12-05T13:00:00\.000Z\)/
  );
});

test('windows are named by their length, not by their position', () => {
  const status = quota.quotaFromUsage(
    {
      rate_limit: {
        primary_window: {
          used_percent: 100,
          limit_window_seconds: 604800,
          reset_after_seconds: 60
        },
        secondary_window: { used_percent: 5 }
      }
    },
    NOW
  );
  assert.deepEqual(
    status.windows.map((w) => w.name),
    ['weekly', 'secondary']
  );
});

test('quotaFromUsage answers unknown for payloads without usable windows', () => {
  assert.equal(quota.quotaFromUsage(null), null);
  assert.equal(quota.quotaFromUsage({ rate_limit: {} }), null);
  assert.equal(
    quota.quotaFromUsage({ rate_limit: { primary_window: { used_percent: null } } }),
    null
  );
});

test('codexAuth reads the token from CODEX_HOME/auth.json and tolerates a missing login', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-codex-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.equal(quota.codexAuth({ CODEX_HOME: home }), null);
  fs.writeFileSync(
    path.join(home, 'auth.json'),
    JSON.stringify({ tokens: { access_token: 'tok', account_id: 'acc' } })
  );
  assert.deepEqual(quota.codexAuth({ CODEX_HOME: home }), { accessToken: 'tok', accountId: 'acc' });
  fs.writeFileSync(path.join(home, 'auth.json'), '{ not json');
  assert.equal(quota.codexAuth({ CODEX_HOME: home }), null);
});

test('fetchUsage passes the token only through the child environment', () => {
  let seen;
  const spawn = (cmd, args, opts) => {
    seen = { cmd, args, opts };
    return { status: 0, stdout: JSON.stringify(usage(1, 2)) };
  };
  const payload = quota.fetchUsage(
    { accessToken: 'secret-token', accountId: 'acc' },
    { env: { PATH: '/bin' }, spawn }
  );
  assert.equal(payload.rate_limit.primary_window.used_percent, 1);
  assert.equal(
    seen.args.join(' ').includes('secret-token'),
    false,
    'token is not on the command line'
  );
  assert.equal(seen.opts.env.GX_CODEX_TOKEN, 'secret-token');
  assert.equal(seen.opts.env.GX_CODEX_USAGE_URL, quota.USAGE_URL);
  assert.equal(
    quota.fetchUsage({ accessToken: 't' }, { spawn: () => ({ status: 2, stdout: '' }) }),
    null
  );
  assert.equal(
    quota.fetchUsage({ accessToken: 't' }, { spawn: () => ({ status: 0, stdout: 'oops' }) }),
    null
  );
});

test('fetchUsage forwards proxy and CA settings but no empty proxy variable', () => {
  let env;
  const spawn = (_c, _a, opts) => {
    env = opts.env;
    return { status: 2, stdout: '' };
  };
  quota.fetchUsage(
    { accessToken: 't' },
    { env: { PATH: '/bin', NO_PROXY: 'localhost', NODE_EXTRA_CA_CERTS: '/ca.pem' }, spawn }
  );
  assert.equal(env.NO_PROXY, 'localhost');
  assert.equal(env.NODE_EXTRA_CA_CERTS, '/ca.pem');
  assert.equal('HTTPS_PROXY' in env, false);
});

test('codexQuotaStatus is unknown without a login and can be switched off', () => {
  let fetched = 0;
  const fetchUsage = () => {
    fetched++;
    return usage(100, 0);
  };
  assert.equal(quota.codexQuotaStatus({ env: {}, auth: () => null, fetchUsage }), null);
  assert.equal(
    quota.codexQuotaStatus({
      env: { GX_CODEX_QUOTA_CHECK: '0' },
      auth: () => ({ accessToken: 't' }),
      fetchUsage
    }),
    null
  );
  assert.equal(fetched, 0);
  assert.equal(
    quota.codexQuotaStatus({ env: {}, auth: () => ({ accessToken: 't' }), fetchUsage, nowMs: NOW })
      .exhausted,
    true
  );
});

test('default PR review goes straight to Claude when the Codex quota is exhausted', (t) => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-review-quota-'));
  t.after(() => fs.rmSync(target, { recursive: true, force: true }));
  const diff = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-old\n+new';
  const runCase = (status, provider) => {
    const calls = [];
    const options = parsePrReviewArgs(['--pr', '42']);
    const result = prReview.runPrReview(
      {
        ...options,
        ...(provider ? { provider } : {}),
        target,
        artifact: 'review.md',
        prLens: false,
        abide: false
      },
      {
        codexQuota: () => status,
        run(_cmd, args) {
          calls.push(args[0]);
          if (args[0] === 'pr') return { status: 0, stdout: diff };
          return { status: 0, stdout: '{"findings":[]}' };
        }
      }
    );
    return { provider: result.provider, calls };
  };
  const exhausted = quota.quotaFromUsage(usage(100, 50), NOW);
  assert.deepEqual(runCase(exhausted), { provider: 'claude', calls: ['pr', '--safe-mode'] });
  assert.deepEqual(runCase(quota.quotaFromUsage(usage(60, 50), NOW)), {
    provider: 'codex',
    calls: ['pr', 'exec']
  });
  assert.deepEqual(
    runCase(null),
    { provider: 'codex', calls: ['pr', 'exec'] },
    'unknown quota keeps Codex'
  );
  assert.deepEqual(
    runCase(exhausted, 'codex'),
    { provider: 'codex', calls: ['pr', 'exec'] },
    'explicit --provider codex is honoured'
  );
});

test('a Codex failure with uncaptured stderr falls back to Claude only when a fresh quota check says exhausted', (t) => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-review-quota-exit-'));
  t.after(() => fs.rmSync(target, { recursive: true, force: true }));
  const diff = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-old\n+new';
  const exhausted = quota.quotaFromUsage(usage(100, 50), NOW);
  const available = quota.quotaFromUsage(usage(60, 50), NOW);
  // Non-quiet runs inherit stderr, so the quota error line never reaches gx.
  const runCase = (answers, provider) => {
    const calls = [];
    const probes = [];
    const options = parsePrReviewArgs(['--pr', '42']);
    const run = () =>
      prReview.runPrReview(
        { ...options, ...(provider ? { provider } : {}), target, artifact: 'review.md', prLens: false, abide: false },
        {
          codexQuota: (opts) => {
            probes.push(Boolean(opts.fresh));
            return answers[probes.length - 1];
          },
          run(_cmd, args) {
            calls.push(args[0]);
            if (args[0] === 'pr') return { status: 0, stdout: diff };
            if (args[0] === 'exec') return { status: 1, stdout: '' };
            return { status: 0, stdout: '{"findings":[]}' };
          }
        }
      );
    try {
      return { provider: run().provider, calls, probes };
    } catch (error) {
      return { error: error.message.split('\n')[0], calls, probes };
    }
  };
  assert.deepEqual(runCase([available, exhausted]), {
    provider: 'claude',
    calls: ['pr', 'exec', '--safe-mode'],
    probes: [false, true]
  });
  assert.deepEqual(
    runCase([available, available]),
    { error: 'codex review failed', calls: ['pr', 'exec'], probes: [false, true] },
    'a Codex failure with quota left stays fail-closed'
  );
  assert.deepEqual(
    runCase([null, null]),
    { error: 'codex review failed', calls: ['pr', 'exec'], probes: [false, true] },
    'unknown quota stays fail-closed'
  );
  assert.deepEqual(
    runCase([exhausted, exhausted], 'codex'),
    { error: 'codex review failed', calls: ['pr', 'exec'], probes: [] },
    'explicit --provider codex never falls back'
  );
});
