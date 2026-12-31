'use strict';

// gx land: do not touch the base while an inherited main incident is open.
// The incident state lives outside the clone, in XDG state, so this waits on
// a state file and an injected tip reader: no git, no GitHub, no commands.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FRESH_MS = 2 * 60 * 60 * 1000; // an incident is fresh for two hours
const BASE_OID = /^[a-f0-9]{40}$/;
const ACTIVE = new Set(['MAIN_BLOCKED', 'AUTO_FIXING', 'RECHECK', 'NO_RESULT', 'DISABLED']);
const STATUSES = new Set([...ACTIVE, 'READY']);
const { stripVTControlCharacters } = require('node:util');

function defaultDir() {
  const root = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(root, 'gitguardex', 'main-health');
}

// Keep what reaches a terminal free of escapes and control characters.
function sanitize(text) {
  return stripVTControlCharacters(String(text)).replace(/\p{Cc}/gu, ' ').trim().slice(0, 180);
}

function readIncident(dir, base) {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(dir, base + '.json'), 'utf8'));
    if (typeof record?.base !== 'string' || !BASE_OID.test(record.base) || !STATUSES.has(record.status) ||
        (record.owner !== undefined && typeof record.owner !== 'string') ||
        (record.kind !== undefined && typeof record.kind !== 'string') ||
        !Number.isSafeInteger(record.updatedAt) || record.updatedAt <= 0 ||
        record.updatedAt > Date.now()) return undefined;
    return record;
  } catch (error) {
    return error.code === 'ENOENT' ? null : undefined;
  }
}

function active(incident, base) {
  if (!incident || incident.base !== base) return false;
  if (!ACTIVE.has(incident.status)) return false;
  return Date.now() - incident.updatedAt <= FRESH_MS;
}

async function waitForMainHealth({
  base,
  readTip,
  say,
  dir = defaultDir(),
  sleep = 15_000,
  attempts = 40
} = {}) {
  if (typeof base !== 'string' || !BASE_OID.test(base))
    throw new Error('waitForMainHealth: base must be a full lowercase 40 hex OID');
  if (typeof readTip !== 'function')
    throw new Error('waitForMainHealth: readTip must be a function');
  const log = typeof say === 'function'
    ? (text) => say(sanitize(text))
    : () => {};

  const current = readIncident(dir, base);
  if (current === undefined) return 'blocked';
  if (!active(current, base)) return 'proceed';
  log(`main health: ${base.slice(0, 12)} is ${current.status} (${current.kind}, ${current.owner})`);

  const known = new Map([[base, current]]);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const tip = readTip();
    if (typeof tip !== 'string' || !BASE_OID.test(tip)) throw new Error('Cannot resolve base during health check');
    const next = readIncident(dir, tip);
    // Missing or unreadable data for a known incident is not proof of resolution.
    if (next === undefined || (next && next.base !== tip)) return 'blocked';
    const previous = known.get(tip);
    const latest = previous && (!next || next.updatedAt < previous.updatedAt) ? previous : next;
    if (!active(latest, tip)) return tip === base ? 'proceed' : 'moved';
    known.set(tip, latest);
    if (tip !== base) {
      base = tip;
      log(`main health: ${base.slice(0, 12)} is ${latest.status} (${latest.kind}, ${latest.owner})`);
    }
    if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, sleep));
  }
  log(`main health: ${base.slice(0, 12)} still blocked after ${attempts} poll(s)`);
  return 'blocked';
}

module.exports = { waitForMainHealth };
