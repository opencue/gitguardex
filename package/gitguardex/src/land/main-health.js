'use strict';

// gx land: do not touch the base while an inherited main incident is open.
// The incident state lives outside the clone, in XDG state, so this waits on
// a state file and an injected tip reader: no git, no GitHub, no commands.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FRESH_MS = 2 * 60 * 60 * 1000; // an incident is fresh for two hours
const BASE_OID = /^[a-f0-9]{40}$/;
const ACTIVE = new Set(['MAIN_BLOCKED', 'AUTO_FIXING']);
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
  let raw;
  try { raw = fs.readFileSync(path.join(dir, base + '.json'), 'utf8'); }
  catch { return null; }
  let incident;
  try { incident = JSON.parse(raw); }
  catch { return null; }
  return incident && typeof incident === 'object' ? incident : null;
}

function active(incident, base) {
  if (!incident || incident.base !== base) return false;
  if (!ACTIVE.has(incident.status)) return false;
  const updatedAt = Number(incident.updatedAt);
  if (!Number.isFinite(updatedAt)) return false;
  const age = Date.now() - updatedAt;
  return age >= 0 && age <= FRESH_MS;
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

  const incident = readIncident(dir, base);
  if (!active(incident, base)) {
    return 'proceed';
  }

  const { status, kind = '', owner = '' } = incident;
  log(`main health: ${base.slice(0, 12)} is ${status} (${sanitize(kind)}, ${sanitize(owner)}), waiting for up to ${attempts} poll(s)`);

  let current = incident;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const next = readIncident(dir, base);
    if (!active(next, base)) {
      log(`main health: ${base.slice(0, 12)} incident expired or resolved`);
      return 'proceed';
    }
    current = next;
    const tip = readTip();
    if (tip !== base) return 'moved';
    if (attempt === attempts) break;
    await new Promise((resolve) => setTimeout(resolve, Number(sleep) || 0));
  }
  log(`main health: ${base.slice(0, 12)} still ${current.status} after ${attempts} poll(s)`);
  return 'blocked';
}

module.exports = { waitForMainHealth };
