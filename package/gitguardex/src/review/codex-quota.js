'use strict';

// Asks the ChatGPT backend how much of the signed-in Codex account's quota is
// used — the same `wham/usage` endpoint Codex's own /status and the recodee
// usage HUD read. The review gate runs synchronously, so the request runs in a
// short-lived child process. Any failure answers "unknown" (null): the caller
// then keeps Codex and relies on the error-time fallback.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const DEFAULT_TIMEOUT_MS = 5000;

function codexAuth(env = process.env) {
  const home = env.CODEX_HOME || path.join(os.homedir(), '.codex');
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'));
    const tokens = auth && auth.tokens;
    if (!tokens || typeof tokens.access_token !== 'string' || !tokens.access_token) return null;
    return {
      accessToken: tokens.access_token,
      accountId: typeof tokens.account_id === 'string' ? tokens.account_id : ''
    };
  } catch (_) {
    return null;
  }
}

// The token travels in the child's environment, never on its command line.
const FETCH_SCRIPT = `
const headers = { Authorization: 'Bearer ' + process.env.GX_CODEX_TOKEN, Accept: 'application/json' };
if (process.env.GX_CODEX_ACCOUNT) headers['ChatGPT-Account-Id'] = process.env.GX_CODEX_ACCOUNT;
fetch(process.env.GX_CODEX_USAGE_URL, { headers, signal: AbortSignal.timeout(Number(process.env.GX_CODEX_TIMEOUT)) })
  .then(async (r) => { if (!r.ok) { process.exitCode = 2; return; } process.stdout.write(JSON.stringify(await r.json())); })
  .catch(() => { process.exitCode = 3; });
`;

function pick(env, names) {
  const out = {};
  for (const name of names) if (env[name]) out[name] = env[name];
  return out;
}

function fetchUsage(
  auth,
  { env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS, spawn = spawnSync } = {}
) {
  const result = spawn(process.execPath, ['-e', FETCH_SCRIPT], {
    encoding: 'utf8',
    timeout: timeoutMs + 1000,
    env: {
      PATH: env.PATH || '',
      ...pick(env, [
        'HTTPS_PROXY',
        'https_proxy',
        'NO_PROXY',
        'no_proxy',
        'NODE_EXTRA_CA_CERTS',
        'SSL_CERT_FILE'
      ]),
      GX_CODEX_TOKEN: auth.accessToken,
      GX_CODEX_ACCOUNT: auth.accountId,
      GX_CODEX_USAGE_URL: env.GX_CODEX_USAGE_URL || USAGE_URL,
      GX_CODEX_TIMEOUT: String(timeoutMs)
    }
  });
  if (!result || result.status !== 0 || !result.stdout) return null;
  try {
    return JSON.parse(result.stdout);
  } catch (_) {
    return null;
  }
}

// Name a window by its length; the primary/secondary order differs between plans.
function windowName(fallback, seconds) {
  if (typeof seconds !== 'number' || seconds <= 0) return fallback;
  if (seconds % 604800 === 0) return seconds === 604800 ? 'weekly' : `${seconds / 604800}w`;
  if (seconds % 86400 === 0) return `${seconds / 86400}d`;
  return `${Math.round(seconds / 3600)}h`;
}

function windowState(fallback, window, nowMs) {
  if (!window || typeof window.used_percent !== 'number') return null;
  const name = windowName(fallback, window.limit_window_seconds);
  let resetAt = null;
  if (typeof window.reset_at === 'number') resetAt = new Date(window.reset_at * 1000);
  else if (typeof window.reset_after_seconds === 'number')
    resetAt = new Date(nowMs + window.reset_after_seconds * 1000);
  return { name, usedPercent: window.used_percent, resetAt };
}

/** Reduce a wham/usage payload to { exhausted, windows, blocking }. */
function quotaFromUsage(payload, nowMs = Date.now()) {
  const limits = payload && payload.rate_limit;
  if (!limits) return null;
  const windows = [
    windowState('primary', limits.primary_window, nowMs),
    windowState('secondary', limits.secondary_window, nowMs)
  ].filter(Boolean);
  if (!windows.length) return null;
  const blocking = windows.filter((w) => w.usedPercent >= 100);
  return { exhausted: blocking.length > 0, windows, blocking };
}

/**
 * Codex quota for the signed-in account, or null when it cannot be read
 * (no login, offline, unexpected payload, GX_CODEX_QUOTA_CHECK=0).
 */
// One answer per process for a few minutes: the finish gate reviews up to
// several fix rounds and must not block on a fresh request (or an offline
// timeout) every round.
const CACHE_MS = 5 * 60 * 1000;
let cached = null;

function codexQuotaStatus(deps = {}) {
  const env = deps.env || process.env;
  if (env.GX_CODEX_QUOTA_CHECK === '0') return null;
  const now = deps.nowMs || Date.now();
  const useCache = !deps.fetchUsage && !deps.auth;
  if (useCache && !deps.fresh && cached && now - cached.at < CACHE_MS) return cached.status;
  const auth = (deps.auth || codexAuth)(env);
  const status = auth
    ? quotaFromUsage((deps.fetchUsage || fetchUsage)(auth, { env, timeoutMs: deps.timeoutMs }), now)
    : null;
  if (useCache) cached = { at: now, status };
  return status;
}

function describeQuota(status) {
  if (!status) return 'Codex quota unknown';
  const parts = (status.exhausted ? status.blocking : status.windows).map(
    (w) =>
      `${w.name} ${Math.round(w.usedPercent)}%${w.resetAt ? ` (resets ${w.resetAt.toISOString()})` : ''}`
  );
  return `Codex quota ${status.exhausted ? 'exhausted' : 'available'}: ${parts.join(', ')}`;
}

module.exports = {
  codexAuth,
  codexQuotaStatus,
  describeQuota,
  fetchUsage,
  quotaFromUsage,
  USAGE_URL
};
