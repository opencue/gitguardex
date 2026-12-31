'use strict';

// gx land: do not touch the base while an inherited main incident is open.
// The incident state lives outside the clone, in XDG state, so this waits on
// a state file and an injected tip reader: no git, no GitHub, no commands.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FRESH_MS = 2 * 60 * 60 * 1000; // an incident is fresh for two hours
const BASE_OID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const ACTIVE = new Set(['MAIN_BLOCKED', 'AUTO_FIXING', 'RECHECK', 'NO_RESULT', 'DISABLED']);
const STATUSES = new Set([...ACTIVE, 'READY']);
const { stripVTControlCharacters } = require('node:util');

function defaultDir() {
  const root = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(root, 'gitguardex', 'main-health');
}

// Keep what reaches a terminal free of escapes and control characters.
function sanitize(text) {
  return stripVTControlCharacters(String(text))
    .replace(/\p{Cc}/gu, ' ')
    .trim()
    .slice(0, 180);
}

function readIncident(dir, base) {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(dir, base + '.json'), 'utf8'));
    if (
      typeof record?.base !== 'string' ||
      !BASE_OID.test(record.base) ||
      !STATUSES.has(record.status) ||
      (record.owner !== undefined && typeof record.owner !== 'string') ||
      (record.kind !== undefined && typeof record.kind !== 'string') ||
      !Number.isSafeInteger(record.updatedAt) ||
      record.updatedAt <= 0 ||
      record.updatedAt > Date.now()
    )
      return undefined;
    return record;
  } catch (error) {
    return error.code === 'ENOENT' ? null : undefined;
  }
}

// Record observed blockers outside the monitor's file. Distinct timestamp markers
// prevent competing land processes overwriting each other's newer evidence.
function observed(dir, base, branch) {
  const record = readIncident(dir, base);
  if (record === undefined || (record && record.base !== base)) return undefined;
  const folder = path.join(dir, 'observed');
  // Keep the resolution watermark as long as any earlier observation can be
  // fresh. A suspended reader can still publish its old marker after READY.
  if (record && Date.now() - record.updatedAt <= FRESH_MS) {
    const marker = base + '.' + record.updatedAt + (record.status === 'READY' ? '.ready' : '');
    fs.mkdirSync(path.join(folder, marker), { recursive: true, mode: 0o700 });
  }
  let newest = 0;
  let resolved = 0;
  try {
    for (const name of fs.readdirSync(folder)) {
      const match = /^([a-f0-9]{40}(?:[a-f0-9]{24})?)\.(\d+)(\.ready)?$/.exec(name);
      if (!match) continue;
      const time = Number(match[2]);
      const age = Date.now() - time;
      if (age < 0 && match[1] !== base) continue;
      if (age >= 0 && age <= FRESH_MS) {
        if (match[1] !== base) continue;
        const stat = fs.lstatSync(path.join(folder, name), { throwIfNoEntry: false });
        // A failed cleanup must never turn a forged future date into evidence.
        if (
          !stat?.isDirectory() ||
          (stat.birthtimeMs > 0 && time > Math.ceil(stat.birthtimeMs) + 10)
        )
          continue;
        if (match[3]) resolved = Math.max(resolved, time);
        else newest = Math.max(newest, time);
      } else {
        try {
          fs.rmdirSync(path.join(folder, name));
        } catch (error) {
          // Expired evidence can never become fresh. Quarantine unexpected
          // future entries without deleting any contents they may contain.
          if (age < 0 && error.code !== 'ENOENT') {
            try {
              fs.renameSync(
                path.join(folder, name),
                path.join(folder, name + '.invalid-' + require('node:crypto').randomUUID())
              );
            } catch (failure) {
              if (failure.code !== 'ENOENT') throw failure;
            }
          }
        }
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!record && resolved > newest) return { base, status: 'READY', updatedAt: resolved };
  if (
    newest > (record?.updatedAt ?? 0) ||
    (record?.status === 'READY' && newest === record.updatedAt)
  )
    return {
      base,
      status: 'MAIN_BLOCKED',
      updatedAt: newest,
      owner: 'unknown',
      kind: 'missing update'
    };
  if (branch && record?.owner === branch && /^agent\/[^/]+\/main-health-repair-/.test(branch))
    return { ...record, status: 'EXEMPT' };
  return record;
}

function mainBlocked(base, branch, dir = defaultDir()) {
  if (typeof base !== 'string' || !BASE_OID.test(base)) return true;
  const record = observed(dir, base, branch);
  return record === undefined || active(record, base);
}

function active(incident, base) {
  if (!incident || incident.base !== base) return false;
  if (!ACTIVE.has(incident.status)) return false;
  return Date.now() - incident.updatedAt <= FRESH_MS;
}

async function waitForMainHealth({
  base,
  branch,
  readTip,
  say,
  dir = defaultDir(),
  sleep = 15_000,
  attempts = 40
} = {}) {
  if (typeof base !== 'string' || !BASE_OID.test(base))
    throw new Error('waitForMainHealth: base must be a full lowercase 40 hex OID or 64 hex OID');
  if (typeof readTip !== 'function')
    throw new Error('waitForMainHealth: readTip must be a function');
  const log = typeof say === 'function' ? (text) => say(sanitize(text)) : () => {};

  const initial = base;
  const current = observed(dir, base, branch);
  if (current === undefined) return 'blocked';
  if (!active(current, base)) return 'proceed';
  log(`main health: ${base.slice(0, 12)} is ${current.status} (${current.kind}, ${current.owner})`);

  const known = new Map([[base, current]]);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const tip = readTip();
    if (typeof tip !== 'string' || !BASE_OID.test(tip))
      throw new Error('Cannot resolve base during health check');
    let next = observed(dir, tip, branch);
    // Missing or unreadable data for a known incident is not proof of resolution.
    if (next === undefined) return 'blocked';
    const prior = known.get(tip);
    if (
      active(prior, tip) &&
      (!next ||
        next.updatedAt < prior.updatedAt ||
        (next.status === 'READY' && next.updatedAt === prior.updatedAt))
    ) {
      fs.mkdirSync(path.join(dir, 'observed', tip + '.' + prior.updatedAt), {
        recursive: true,
        mode: 0o700
      });
      next = prior;
    }
    if (!active(next, tip)) return tip === initial ? 'proceed' : 'moved';
    known.set(tip, next);
    if (tip !== base) {
      base = tip;
      log(`main health: ${base.slice(0, 12)} is ${next.status} (${next.kind}, ${next.owner})`);
    }
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, sleep));
  }
  log(`main health: ${base.slice(0, 12)} still blocked after ${attempts} poll(s)`);
  return 'blocked';
}

module.exports = { waitForMainHealth, mainBlocked };
