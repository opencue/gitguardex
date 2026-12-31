'use strict';

// gx land: do not touch the base while an inherited main incident is open.
// The incident state lives outside the clone, in XDG state, so this waits on
// a state file and an injected tip reader: no git or GitHub calls.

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

// If the monitor's state is read-only, use a separate user cache. Both
// locations share the same expiry rules. Never follow a redirected marker root.
function folders(dir) {
  const cache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  const key = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex');
  return [path.join(dir, 'observed'), path.join(cache, 'gitguardex', 'health-' + key)];
}

function directory(folder) {
  const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error('Invalid health state directory');
  return !!stat;
}

const publication = Symbol('publisher file version');
const retained = Symbol('original blocker receipts');
const superseded = Symbol('decisions predating this blocker');

function fileVersion(fd) {
  const stat = fs.fstatSync(fd, { bigint: true });
  return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.birthtimeNs, stat.size].join(':');
}

function readIncident(dir, base, retry = true, suffix = '.json', versioned = false) {
  try {
    const file = path.join(dir, base + suffix);
    if (!fs.lstatSync(file).isFile()) return undefined;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    let record;
    try {
      const version = fileVersion(fd);
      const data = fs.readFileSync(fd, 'utf8');
      // Never combine bytes from one report with another report's metadata.
      if (version !== fileVersion(fd))
        return retry ? readIncident(dir, base, false, suffix, versioned) : undefined;
      record = JSON.parse(data);
      record[publication] = version + ':' + (record.signature ?? '');
    } finally {
      fs.closeSync(fd);
    }
    if (
      record?.base !== base ||
      !STATUSES.has(record.status) ||
      (record.owner !== undefined && typeof record.owner !== 'string') ||
      (record.kind !== undefined && typeof record.kind !== 'string') ||
      !Number.isSafeInteger(record.updatedAt) ||
      record.updatedAt <= 0
    )
      return undefined;
    if (!versioned && ('incidentId' in record || 'revision' in record || 'resolves' in record)) {
      if (validRevision(record)) {
        if (ACTIVE.has(record.status)) decisions(dir, base, new Map(), record, identity(record));
        else if (record.resolves === record.incidentId && record.revision >= 2)
          decisions(
            dir,
            base,
            new Map(),
            record,
            record.updatedAt > Date.now() ? 'future' : 'partial'
          );
      }
      return undefined;
    }
    return record;
  } catch (error) {
    return error.code === 'ENOENT' ? null : undefined;
  }
}

function quarantine(file) {
  try {
    fs.renameSync(file, file + '.invalid-' + require('node:crypto').randomUUID());
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// A marker is immutable; independent waiters never replace a newer observation.
function persist(dir, name) {
  directory(dir);
  // A waiter may be replaying a previously validated receipt after rollback.
  const at = Math.max(Date.now(), Number(name.split('.')[1]));
  let failure;
  let stored = false;
  for (const folder of folders(dir)) {
    try {
      if (!directory(folder)) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      if (!directory(folder)) continue;
      const file = path.join(folder, name);
      const old = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!name.endsWith('.rejected')) {
        // Commit the observation time atomically. Directory mtime can be coarse
        // or change during cleanup, and is not proof of when a tip was checked.
        if (old?.isFile() && receipt(file, Number(name.split('.')[1]))) {
          stored = true;
          continue;
        }
        if (old && !old.isFile()) quarantine(file);
        const tmp = file + '.' + require('node:crypto').randomUUID();
        fs.writeFileSync(tmp, String(at), { flag: 'wx', mode: 0o600 });
        try {
          fs.renameSync(tmp, file);
        } finally {
          fs.rmSync(tmp, { force: true });
        }
        stored = true;
        continue;
      }
      if (old?.isDirectory()) {
        stored = true;
        continue;
      }
      if (old) quarantine(file);
      fs.mkdirSync(file, { recursive: true, mode: 0o700 });
      if (directory(file)) stored = true;
    } catch (error) {
      failure = error;
    }
  }
  if (stored) return;
  // The monitor's inbox already exists even when neither marker store can
  // create a directory. Only a hold (never an approval) can be spooled here.
  if (!name.endsWith('.resolved')) {
    const hold = path.join(dir, '.gx-hold-' + name);
    try {
      fs.writeFileSync(hold, '', { flag: 'wx', mode: 0o600 });
      return;
    } catch (error) {
      if (error.code === 'EEXIST') return;
      throw error;
    }
  }
  throw failure || new Error('Cannot persist health evidence');
}

function pendingId(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile()) throw new Error('Invalid pending observation');
  if (stat.size === 64n) {
    const id = fs.readFileSync(file, 'utf8');
    if (/^[a-f0-9]{64}$/.test(id)) return id;
  }
  // Old or damaged flags still hold, but retries must use the same identity.
  return require('node:crypto')
    .createHash('sha256')
    .update([file, stat.dev, stat.ino, stat.birthtimeNs].join(':'))
    .digest('hex');
}

function receipt(file, time) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 16) return false;
  const seen = Number(fs.readFileSync(file, 'utf8'));
  return Number.isSafeInteger(seen) && seen >= time && seen - time <= FRESH_MS;
}

function identity({ base, updatedAt, status, owner, kind }, version) {
  return require('node:crypto')
    .createHash('sha256')
    .update(JSON.stringify([base, updatedAt, status, owner, kind, version]))
    .digest('hex');
}

function remember(dir, record) {
  for (const time of record[superseded] ?? []) {
    if (Date.now() - time <= FRESH_MS) persist(dir, record.base + '.' + time + '.ready.rejected');
  }
  if (record[retained]) {
    for (const name of record[retained]) {
      if (Date.now() - Number(name.split('.')[0]) <= FRESH_MS)
        persist(dir, record.base + '.' + name);
    }
    return;
  }
  persist(
    dir,
    record.base +
      '.' +
      record.updatedAt +
      (record.status === 'READY'
        ? '.resolved'
        : '.' + identity(record, record[publication]) + '.blocked')
  );
}

// Bound a misdated report from the first observation, not the last poll.
// Keep the association until the original timestamp is itself obsolete.
function blockerTime(dir, record, now) {
  // Rewrites while the date is still in the future share the original
  // deadline. Once it arrives, only that publication inherits its old age.
  if (!record[publication] || record.status === 'READY')
    return anchor(dir, record, now, identity(record), now);
  const first = record.updatedAt > now ? anchor(dir, record, now, identity(record), now) : now;
  return anchor(dir, record, now, identity(record, record[publication]), first);
}

function anchor(dir, record, now, id, start) {
  const name = record.base + '.' + record.updatedAt + '.' + id + '.first';
  let first = record.updatedAt;
  let stored = false;
  const missing = [];
  for (const folder of [...folders(dir), dir]) {
    try {
      if (!directory(folder)) {
        if (record.updatedAt <= now) continue;
        fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
        if (!directory(folder)) continue;
      }
      const file = path.join(folder, folder === dir ? '.gx-hold-' + name : name);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) {
        missing.push(file);
        continue;
      }
      if (!stat.isFile() || stat.size > 16) continue;
      const seen = Number(fs.readFileSync(file, 'utf8'));
      if (Number.isSafeInteger(seen) && seen > 0 && seen <= record.updatedAt) {
        first = Math.min(first, seen);
        stored = true;
      }
    } catch {
      /* consult remaining copies */
    }
  }
  if (record.updatedAt > now || stored) {
    if (!stored) first = start;
    for (const file of missing) {
      try {
        fs.writeFileSync(file, String(first), { flag: 'wx', mode: 0o600 });
        stored = true;
      } catch {
        /* use surviving anchor */
      }
    }
  }
  if (!stored && record.updatedAt > now) {
    // When both stores are down, preserve at least a bounded emergency hold.
    remember(dir, { base: record.base, status: 'MAIN_BLOCKED', updatedAt: now });
    throw new Error('Cannot anchor future report');
  }
  return first;
}

// Only denied observations go to the inbox. Ignore other tips, and do
// not let a failed retry on one base hold a healthy replacement base.
function scan(dir, base) {
  const damaged = new Set();
  const receipts = new Map();
  const rejected = new Set();
  const future = new Set();
  const ready = [];
  const emergency = [];
  const blockers = new Set();
  const acknowledgements = new Set();
  const seals = new Map();
  const pending = new Map();
  let newest = 0;

  let incomplete = false;
  const otherTips = new Set();
  let inbox = [];
  try {
    if (directory(dir)) inbox = fs.readdirSync(dir);
  } catch {
    incomplete = true;
  }
  for (const name of inbox) {
    if (name.startsWith('incidents-')) otherTips.add(name.slice(10));
    if (name.startsWith('.gx-incident-')) otherTips.add(name.slice(13).split('.')[0]);
    const hold =
      /^\.gx-hold-([a-f0-9]{40}(?:[a-f0-9]{24})?)\.(\d+)\.((?:[a-f0-9]{64}\.)?blocked|(?:[a-f0-9]{64}\.)?pending|(?:ready|future)\.rejected|[a-f0-9]{64}\.first)$/.exec(
        name
      );
    if (!hold) continue;
    const time = Number(hold[2]);
    if (Date.now() - time > FRESH_MS) {
      try {
        fs.unlinkSync(path.join(dir, name));
      } catch {
        /* expired */
      }
    } else if (hold[1] === base) {
      if (hold[3].endsWith('pending')) pending.set(path.join(dir, name), time);
      else if (hold[3].endsWith('blocked')) {
        newest = Math.max(newest, time);
        blockers.add(time + '.' + hold[3]);
        emergency.push(path.join(dir, name));
      } else if (hold[3] === 'ready.rejected') rejected.add(time);
      else if (hold[3] === 'future.rejected') future.add(time);
    }
  }
  for (const folder of folders(dir)) {
    try {
      if (!directory(folder)) continue;
      for (const name of fs.readdirSync(folder)) {
        if (name.startsWith('incidents-')) otherTips.add(name.slice(10));
        const match =
          /^([a-f0-9]{40}(?:[a-f0-9]{24})?)\.(\d+)(\.pending|\.coverage|\.future|\.ready|\.(?:[a-f0-9]{64}\.)?blocked|\.resolved|\.\d+\.(?:[a-f0-9]{64}\.)?blocked\.resolved|\.[a-f0-9]{64}\.first)?(\.rejected)?$/.exec(
            name
          );
        if (!match) continue;
        const time = Number(match[2]);
        if (!Number.isSafeInteger(time) || time <= 0) continue;
        const age = Date.now() - time;
        const file = path.join(folder, name);
        if (age > FRESH_MS) {
          try {
            if (match[3] === '.pending' || match[3] === '.coverage' || match[3]?.endsWith('.first'))
              fs.unlinkSync(file);
            else if (
              (match[3]?.endsWith('.blocked') || match[3]?.endsWith('.resolved')) &&
              !match[4] &&
              fs.lstatSync(file).isFile()
            )
              fs.unlinkSync(file);
            else fs.rmdirSync(file);
          } catch {
            /* expired regardless of cleanup */
          }
        } else if (match[3] === '.pending') {
          if (match[1] === base) pending.set(file, time);
        } else if (match[3] === '.coverage' || match[3]?.endsWith('.first')) {
          if (match[1] === base && match[3] === '.coverage') {
            const entries = readCoverage(file);
            const prior = seals.get(time);
            if (!entries) damaged.add(time);
            else if (prior && !sameCoverage(prior, entries)) rejected.add(time);
            else seals.set(time, entries);
          }
          continue;
        } else if (match[4]) {
          if (match[1] === base && match[3] === '.ready') rejected.add(time);
          if (match[1] === base && match[3] === '.future') future.add(time);
        } else if (match[3]?.endsWith('.resolved') && match[3] !== '.resolved') {
          if (match[1] === base && receipt(file, time)) acknowledgements.add(name);
        } else if (match[3]?.endsWith('.blocked') || match[3] === '.resolved') {
          if (match[1] !== base) continue;
          // A damaged blocker still holds its own timestamp, not later resolutions.
          if (match[3]?.endsWith('.blocked')) {
            if (!receipts.get(name)) {
              try {
                receipts.set(name, receipt(file, time));
              } catch {
                // A failed read is not evidence that the clock is wrong.
                incomplete = true;
              }
            }
          } else if (receipt(file, time)) ready.push(time);
        } else if (age < 0) {
          try {
            fs.rmdirSync(file);
          } catch (error) {
            if (error.code !== 'ENOENT') {
              try {
                quarantine(file);
              } catch {
                /* unverified entries cannot resolve an incident */
              }
            }
          }
        }
      }
    } catch {
      incomplete = true;
    }
  }
  if (!incomplete) {
    for (const tip of otherTips) {
      if (tip === base || !BASE_OID.test(tip)) continue;
      const states = new Map();
      const { entries, failure } = readReceipts(dir, tip, states, inbox);
      if (!failure) pruneReceipts(dir, tip, states, entries);
    }
  }
  // Resolve the original timestamp once per blocker across both stores.
  for (const [name, valid] of receipts) {
    const [, timestamp, ...suffix] = name.split('.');
    const time = Number(timestamp);
    if (!valid && incomplete && time > Date.now()) continue;
    const at = valid ? time : blockerTime(dir, { base, updatedAt: time }, Date.now());
    if (Date.now() - at <= FRESH_MS) {
      newest = Math.max(newest, at);
      blockers.add(at + '.' + suffix.join('.'));
    }
  }
  // A broken seal cannot be broadened on replay. Only deny its own
  // decision, and only if neither replica supplied a valid snapshot.
  if (!incomplete) for (const time of damaged) if (!seals.has(time)) rejected.add(time);
  // A legacy pending file represents one outage. Read-only cleanup must not mint
  // a different blocker on every retry or invalidate its subsequent repair.
  if (!incomplete)
    for (const [file, updatedAt] of pending) {
      const id = pendingId(file);
      const now = Date.now();
      const at = anchor(dir, { base, updatedAt }, now, id, now);
      if (now - at > FRESH_MS) continue;
      const key = at + '.' + id + '.blocked';
      persist(dir, base + '.' + key);
      blockers.add(key);
      newest = Math.max(newest, at);
      try {
        fs.unlinkSync(file);
      } catch {
        /* same key next time */
      }
    }
  for (const time of rejected) persist(dir, base + '.' + time + '.ready.rejected');
  // A future observation is provisional: an unavailable receipt may
  // prove this was an already committed READY during clock rollback.
  for (const time of future) {
    persist(dir, base + '.' + time + '.future.rejected');
    if (!ready.includes(time)) rejected.add(time);
  }
  return { newest, ready, rejected, incomplete, blockers, acknowledgements, seals, emergency };
}

// Distinguish invalid seal contents from I/O failures. An unreadable
// store can still contain unseen blockers and must fail closed.
function readCoverage(file) {
  if (!fs.lstatSync(file).isFile()) return null;
  const raw = fs.readFileSync(file, 'utf8');
  try {
    const entries = JSON.parse(raw);
    if (
      !Array.isArray(entries) ||
      !entries.every(
        (item) => typeof item === 'string' && /^\d+\.(?:[a-f0-9]{64}\.)?blocked$/.test(item)
      )
    )
      return null;
    return new Set(entries);
  } catch {
    return null;
  }
}

function sameCoverage(a, b) {
  return a.size === b.size && [...a].every((item) => b.has(item));
}

// Bind the first validation to an immutable set before any per-blocker
// writes. A retry may finish those writes but cannot add a later incident.
function sealCoverage(dir, base, time, blockers) {
  const name = base + '.' + time + '.coverage';
  const stores = folders(dir);
  const damaged = new Set();
  let snapshot;
  // Inspect every surviving copy before writing anything to a recovered store.
  for (const folder of stores) {
    if (!directory(folder)) continue;
    const file = path.join(folder, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    const covered = readCoverage(file);
    if (!covered) {
      damaged.add(file);
      continue;
    }
    if (snapshot && !sameCoverage(snapshot, covered)) return false;
    snapshot = covered;
  }
  if (damaged.size && !snapshot) return false;
  const contents = JSON.stringify([...(snapshot ?? blockers)].sort());
  let saved = false;
  for (const folder of stores) {
    const file = path.join(folder, name);
    if (!directory(folder)) {
      try {
        fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      } catch {
        continue;
      }
      if (!directory(folder)) continue;
    }
    const repair = damaged.has(file);
    if (repair && !fs.lstatSync(file).isFile()) continue;
    if (repair || !fs.lstatSync(file, { throwIfNoEntry: false })) {
      const tmp = file + '.' + require('node:crypto').randomUUID();
      try {
        fs.writeFileSync(tmp, contents, { flag: 'wx', mode: 0o600 });
        // Only replace damaged content when an intact peer supplied it.
        if (repair) fs.renameSync(tmp, file);
        else fs.linkSync(tmp, file);
      } catch (error) {
        if (error.code !== 'EEXIST') continue;
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    }
    const savedCoverage = readCoverage(file);
    if (!savedCoverage || !sameCoverage(savedCoverage, snapshot ?? blockers)) return false;
    saved = true;
  }
  // A rejected replay must also restore the original (narrower) seal.
  if (snapshot) for (const at of blockers) if (!snapshot.has(at)) return false;
  return saved;
}

// Without flock, use per-process tickets instead of a lock that can be
// orphaned on crash. A chooser is visible before it picks its position.
function ticketOwner(pid) {
  let start;
  if (process.platform === 'linux') {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } else if (process.platform === 'win32') {
    const shell = path.join(
      process.env.SystemRoot,
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    );
    start = require('node:child_process').execFileSync(
      shell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-Process -Id ' + Number(pid) + ').StartTime.Ticks'
      ],
      { timeout: 3000 }
    );
  } else {
    start = require('node:child_process').execFileSync(
      '/bin/ps',
      ['-p', String(pid), '-o', 'lstart='],
      { timeout: 3000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }
    );
  }
  return require('node:crypto').createHash('sha256').update(start).digest('hex');
}

function withTicket(run) {
  const root = lockRoot();
  const prefix = '.gx-main-health-ticket-';
  const id =
    process.pid + '-' + ticketOwner(process.pid) + '-' + require('node:crypto').randomUUID();
  const others = () =>
    fs.readdirSync(root).flatMap((entry) => {
      if (!entry.startsWith(prefix)) return [];
      const name = entry.slice(prefix.length);
      const m = /^(\d+)-([a-f0-9-]+)\.(\d+)$/.exec(name);
      if (!m || name.startsWith(id + '.')) return [];
      try {
        process.kill(Number(m[1]), 0);
        if (!m[2].startsWith(ticketOwner(Number(m[1])) + '-')) return [];
      } catch (error) {
        if (error.code === 'ESRCH' || error.code === 'ENOENT') return [];
        throw error;
      }
      return [{ id: name.split('.')[0], ticket: Number(m[3]) }];
    });
  let file = path.join(root, prefix + id + '.0');
  fs.closeSync(fs.openSync(file, 'wx', 0o600));
  try {
    const ticket = others().reduce((n, item) => Math.max(n, item.ticket), 0) + 1;
    const next = path.join(root, prefix + id + '.' + ticket);
    fs.renameSync(file, next);
    file = next;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 150; i++) {
      if (
        !others().some((item) => item.ticket < ticket || (item.ticket === ticket && item.id < id))
      )
        return run();
      Atomics.wait(wait, 0, 0, 20);
    }
    throw new Error('Health observation busy');
  } finally {
    fs.unlinkSync(file);
  }
}

// The Haszno monitor runs on Linux. Serialize each short observation across
// GX processes, not the network refresh or the sleep between polls. The fd
// stays open in the parent and the kernel releases it on exit, even on crash.
function lockRoot() {
  // One private namespace per user, independent of the permissions or
  // availability of either replica. Never switch locks on a write failure.
  const uid = process.getuid?.();
  const root =
    uid === undefined
      ? path.join(os.tmpdir(), 'gx-main-health')
      : path.join('/tmp', '.gx-main-health-' + uid);
  if (!directory(root)) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || (uid !== undefined && (stat.uid !== uid || stat.mode & 0o077)))
    throw new Error('Invalid health lock directory');
  return root;
}

function serialized(run) {
  if (typeof process.getuid !== 'function' || !fs.existsSync('/usr/bin/flock'))
    return withTicket(run);
  const fd = fs.openSync(
    path.join(lockRoot(), '.gx-main-health.lock'),
    fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    0o600
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid()) throw new Error('Invalid health lock');
    require('node:child_process').execFileSync('/usr/bin/flock', ['-w', '3', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
      timeout: 4000
    });
    return run();
  } finally {
    fs.closeSync(fd);
  }
}

// Read the names before the unlocked snapshot. Only decisions already
// present at that point can be invalidated by a repeated publication.
// A concurrent repair committed after the snapshot remains untouched.
function priorDecisions(dir, base) {
  const prior = [];
  let complete = true;
  for (const folder of folders(dir)) {
    try {
      if (!directory(folder)) continue;
      for (const name of fs.readdirSync(folder)) {
        if (
          !name.startsWith(base + '.') ||
          !(name.endsWith('.coverage') || name.endsWith('.blocked.resolved'))
        )
          continue;
        const time = Number(name.split('.')[1]);
        if (Number.isSafeInteger(time) && time > 0 && Date.now() - time <= FRESH_MS)
          prior.push({ folder, name, time });
      }
    } catch {
      complete = false;
    }
  }
  return { prior, complete };
}

function invalidateRepeat(dir, record, { prior, complete }) {
  const key = record.updatedAt + '.' + identity(record, record[publication]) + '.blocked';
  for (const { folder, name, time } of prior) {
    if (time <= record.updatedAt) continue;
    const prefix = record.base + '.' + time;
    try {
      if (name === prefix + '.coverage') {
        const seal = readCoverage(path.join(folder, name));
        if (!seal) complete = false;
        if (!seal?.has(key)) continue;
      } else if (name !== prefix + '.' + key + '.resolved') continue;
      persist(dir, prefix + '.ready.rejected');
    } catch {
      complete = false;
    }
  }
  if (!complete) uncertain(dir, record);
}

// A legacy report has no publisher ID. Keep one independent denial per
// publication during an outage, even if the publisher removes it immediately.
function uncertain(dir, record) {
  const name =
    record.base + '.' + record.updatedAt + '.' + identity(record, record[publication]) + '.pending';
  try {
    fs.writeFileSync(
      path.join(dir, '.gx-hold-' + name),
      require('node:crypto').randomBytes(32).toString('hex'),
      { flag: 'wx', mode: 0o600 }
    );
  } catch (error) {
    if (error.code !== 'EEXIST')
      remember(dir, { ...record, [publication]: require('node:crypto').randomUUID() });
  }
}

function repairOwner(record, branch) {
  return branch && record.owner === branch && /^agent\/[^/]+\/main-health-repair-/.test(branch);
}

// Append immutable observations, never a mutable "latest" cursor. This
// makes concurrent readers idempotent and keeps unrelated IDs independent.
const INCIDENT_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function validRevision(record) {
  return (
    typeof record?.incidentId === 'string' &&
    INCIDENT_ID.test(record.incidentId) &&
    Number.isSafeInteger(record.revision) &&
    record.revision > 0
  );
}

function track(states, id, revision, kind, observedAt) {
  let time = observedAt;
  const prior = states.get(id);
  // Reconcile deadlines in either replica order. Revision determines
  // content; a denial cannot shorten a still-live predecessor's window.
  if (!prior || prior.revision < revision) {
    if (prior && kind !== 'ready' && !released(prior))
      for (const at of prior.variants.values()) time = Math.max(time, at);
    states.set(id, { revision, variants: new Map([[kind, time]]) });
  } else if (prior.revision > revision) {
    if (kind !== 'ready' && !released(prior))
      for (const [key, at] of prior.variants) prior.variants.set(key, Math.max(at, time));
  } else {
    // The full pair completes a partial READY at the same revision. A
    // future-dated rejection, unlike a missing half, is never upgraded.
    if (kind === 'partial' && prior.variants.has('ready')) return;
    if (kind === 'ready') prior.variants.delete('partial');
    prior.variants.set(kind, Math.max(time, prior.variants.get(kind) ?? time));
  }
}

function spoolDenial(file) {
  try {
    fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return fs.lstatSync(file).isFile();
}

function replicate(dir, base, states) {
  let failed = false;
  for (const [id, state] of states)
    for (const [kind, time] of state.variants) {
      let stored = false;
      for (const root of [...folders(dir), dir]) {
        if (root === dir && (stored || kind === 'ready')) break;
        try {
          if (!directory(root)) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
          const folder = path.join(root, 'incidents-' + base);
          if (!directory(folder)) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
          const entry = path.join(folder, id + '.' + state.revision + '.' + kind + '.' + time);
          if (!directory(entry)) fs.mkdirSync(entry, { recursive: true, mode: 0o700 });
          stored ||= directory(entry);
        } catch {
          /* consult the peer */
        }
      }
      if (!stored && kind !== 'ready') {
        try {
          if (directory(dir))
            stored = spoolDenial(
              path.join(
                dir,
                '.gx-incident-' + base + '.' + id + '.' + state.revision + '.' + kind + '.' + time
              )
            );
        } catch {
          // Still attempt every remaining denial.
        }
      }
      if (!stored) failed = true;
    }
  // An unavailable approval replica must not prevent spooling later denials.
  if (failed) throw new Error('Cannot retain incident');
}

function readReceipts(dir, base, states, inbox) {
  // Read before writing: an already anchored future report must not create
  // a new receipt every time a different landing process sees it.
  const entries = [];
  let failure;
  const prefix = '.gx-incident-' + base + '.';
  for (const root of [...folders(dir), dir, null]) {
    const folder = root ? path.join(root, 'incidents-' + base) : dir;
    try {
      if ((root && !directory(root)) || !directory(folder)) continue;
      for (const entry of (!root && inbox) || fs.readdirSync(folder)) {
        if (!root && !entry.startsWith(prefix)) continue;
        const name = root ? entry : entry.slice(prefix.length);
        const [id, rev, kind, stamp, ...extra] = name.split('.');
        const revision = Number(rev);
        const time = Number(stamp);
        if (
          extra.length ||
          !Number.isSafeInteger(time) ||
          time <= 0 ||
          !validRevision({ incidentId: id, revision }) ||
          !/^(?:ready|partial|future|[a-f0-9]{64})$/.test(kind) ||
          (root
            ? !directory(path.join(folder, name))
            : kind === 'ready' || !fs.lstatSync(path.join(folder, entry)).isFile())
        )
          throw new Error('Invalid incident receipt');
        track(states, id, revision, kind, time);
        entries.push({ folder, name: entry, id, revision, kind, time });
      }
    } catch (error) {
      failure = error;
    }
  }
  return { entries, failure };
}

// Never drop the first-seen anchor of a still published incident. A stale
// mirror could otherwise start a fresh two-hour hold on every observation.
function pruneReceipts(dir, base, states, entries, record) {
  const cutoff = Date.now() - FRESH_MS;
  const expired = new Set();
  for (const [id, state] of states)
    if (id !== record?.incidentId && [...state.variants.values()].every((at) => at < cutoff))
      expired.add(id);
  for (const entry of entries) if (entry.time >= cutoff) expired.delete(entry.id);
  if (!expired.size) return;
  for (const suffix of ['.incident', '.json']) {
    const report = readIncident(dir, base, true, suffix, true);
    if (report === undefined) return;
    if (report) expired.delete(report.incidentId);
  }
  for (const id of expired) states.delete(id);
  for (const { folder, name, id } of entries) {
    if (!expired.has(id)) continue;
    try {
      if (folder === dir) fs.unlinkSync(path.join(folder, name));
      else fs.rmdirSync(path.join(folder, name));
    } catch {
      // Only remove the immutable names from this scan.
    }
  }
  if (!states.size)
    for (const root of [...folders(dir), dir]) {
      try {
        if (directory(root)) fs.rmdirSync(path.join(root, 'incidents-' + base));
      } catch {
        // A concurrent publication or a read-only directory wins.
      }
    }
}

function decisions(dir, base, states, record, decision) {
  const { entries, failure } = readReceipts(dir, base, states);
  if (!failure) pruneReceipts(dir, base, states, entries, record);
  // An incomplete scan may preserve a blocker, never grant permission.
  if (record && (!failure || decision !== 'ready')) {
    const prior = states.get(record.incidentId);
    if (
      !prior ||
      prior.revision < record.revision ||
      (prior.revision === record.revision && !prior.variants.has(decision))
    ) {
      const rollback =
        prior?.revision === record.revision &&
        ((decision === 'future' && released(prior)) ||
          ((decision === 'ready' || decision === 'partial') && prior.variants.has('future')));
      if (!rollback) {
        // For denials, measure the safety window from first observation.
        // An absent node may hold newer evidence even after a successful scan.
        const time = decision === 'ready' ? record.updatedAt : Date.now();
        track(states, record.incidentId, record.revision, decision, time);
      }
    }
  }
  replicate(dir, base, states);
  if (failure) throw failure;
  // Only compact entries we actually read. The emergency inbox is
  // denial-only: retire its old copy once a normal replica holds the repair.
  const inbox = path.join(dir, 'incidents-' + base);
  for (const { folder, name, id, revision, kind, time } of entries) {
    const current = states.get(id);
    if (!current) continue;
    if (folder !== dir && current.revision === revision && current.variants.get(kind) === time)
      continue;
    try {
      const destinations =
        folder === dir || (folder === inbox && released(current))
          ? folders(dir).map((root) => path.join(root, 'incidents-' + base))
          : [folder];
      const copied = destinations.some((destination) =>
        [...current.variants].every(([key, at]) =>
          directory(path.join(destination, id + '.' + current.revision + '.' + key + '.' + at))
        )
      );
      if (copied) {
        if (folder === dir) fs.unlinkSync(path.join(folder, name));
        else fs.rmdirSync(path.join(folder, name));
      }
    } catch {
      // Read-only replicas and concurrent cleanup are harmless.
    }
  }
  return states;
}

function released(state) {
  return state.variants.size === 1 && state.variants.has('ready');
}

function settled(state) {
  const now = Date.now();
  if (released(state)) return state.variants.get('ready') <= now;
  return [...state.variants.values()].every((time) => now - time > FRESH_MS);
}

function retainObservation(dir, base, history, record) {
  if (!record) return;
  if (validRevision(record)) {
    if (ACTIVE.has(record.status)) decisions(dir, base, history, record, identity(record));
    else if (record.resolves === record.incidentId && record.revision >= 2)
      decisions(dir, base, history, record, record.updatedAt > Date.now() ? 'future' : 'partial');
    return;
  }
  if ('incidentId' in record) return;
  if (active(record, base)) {
    const updatedAt = blockerTime(dir, record, Date.now());
    if (Date.now() - updatedAt <= FRESH_MS) {
      const hold = { ...record, updatedAt };
      // A mixed publication may never reach the legacy lock. Revoke
      // identical earlier coverage while the actual blocker is still known.
      const prior = priorDecisions(dir, base);
      remember(dir, hold);
      invalidateRepeat(dir, hold, prior);
      return hold;
    }
  } else if (record.status === 'READY' && record.updatedAt > Date.now()) {
    persist(dir, base + '.' + record.updatedAt + '.future.rejected');
    blockerTime(dir, record, Date.now());
  }
}

function retainPair(dir, base, history, mirror, journal) {
  // A damaged replica must not prevent spooling the other publication.
  try {
    return retainObservation(dir, base, history, mirror);
  } finally {
    retainObservation(dir, base, history, journal);
  }
}

// File metadata identifies a local observation, not the publisher's JSON.
function sameReport(left, right) {
  if (!left || !right) return left === right;
  const a = { ...left };
  const b = { ...right };
  delete a[publication];
  delete b[publication];
  return require('node:util').isDeepStrictEqual(a, b);
}

// The monitor is the only writer. A terminal READY is a receipt for its own
// incident, never for a timestamp. The JSON mirror is committed last.
function published(dir, base, branch, history, orphan) {
  // With no journal, the JSON may be legacy. Its first read must be under
  // the legacy lock; only a versioned orphan is routed back here.
  const journal = orphan ? null : readIncident(dir, base, true, '.incident', true);
  if (!orphan && journal === null) return null;
  const mirror = orphan ?? readIncident(dir, base, true, '.json', true);
  const record = journal ?? orphan;
  if (!validRevision(record)) {
    try {
      return retainObservation(dir, base, history, mirror);
    } finally {
      // Invalid input is still a chance to repair the surviving replica.
      decisions(dir, base, history);
    }
  }
  const ready = record.status === 'READY';
  const agrees = journal && mirror && sameReport(mirror, journal);
  if (!agrees && journal) {
    // Surface legacy evidence too: the versioned journal is already in history.
    const legacy = retainPair(dir, base, history, mirror, journal);
    if (legacy) return legacy;
  }
  if (ready && (record.resolves !== record.incidentId || record.revision < 2)) {
    decisions(dir, base, history);
    return undefined;
  }
  if (!ready && record.resolves !== undefined) {
    retainObservation(dir, base, history, record);
    return undefined;
  }
  // An incomplete READY is not an approval. Wait for the missing half or
  // age it out, without overwriting the last confirmed incident revision.
  const partial = ready && !agrees;
  const decision = !ready ? identity(record) : record.updatedAt > Date.now() ? 'future' : 'ready';
  const states = decisions(
    dir,
    base,
    history,
    record,
    partial && decision === 'ready' ? 'partial' : decision
  );
  const own = states.get(record.incidentId);
  let expired = false;
  const cleaned =
    partial &&
    (mirror === null || journal === null) &&
    released(own) &&
    own.revision === record.revision &&
    decision === 'ready';
  if (partial && !cleaned && own.revision <= record.revision) {
    if (mirror === undefined) return undefined;
    // Losing a half does not create a new revision or a second deadline.
    if (!settled(own)) return undefined;
    expired = true;
  } else {
    // Replayed lower revisions cannot reopen a terminal decision. They
    // also cannot authorize an exemption from a newer outstanding hold.
    expired =
      settled(own) && (own.revision > record.revision || !released(own)) && mirror !== undefined;
    if (
      !expired &&
      ((!agrees && !cleaned) ||
        decision === 'future' ||
        own.revision !== record.revision ||
        own.variants.size !== 1 ||
        !own.variants.has(decision))
    )
      return undefined;
  }
  if (ready || expired || repairOwner(record, branch)) {
    if (ready && !settled(own)) return undefined;
    const legacy = scan(dir, base);
    if (legacy.incomplete) return undefined;
    if (legacy.newest || legacy.ready.some((time) => time > Date.now())) {
      const inspect = () => inspectIncident(dir, base, branch, null);
      const older = orphan ? inspect() : serialized(inspect);
      if (older === undefined || active(older, base)) return undefined;
    }
    for (const [id, state] of states)
      if (id !== record.incidentId && !settled(state)) return undefined;
  }
  const current = readIncident(dir, base, true, '.incident', true);
  const copy = readIncident(dir, base, true, '.json', true);
  if (!sameReport(current, journal) || !sameReport(copy, mirror)) {
    return retainPair(dir, base, history, copy, current);
  }
  if (expired) return { ...record, status: 'EXPIRED' };
  if (!ready)
    return {
      ...record,
      updatedAt: own.variants.get(decision),
      status: repairOwner(record, branch) ? 'EXEMPT' : record.status
    };
  return record;
}

function observed(dir, base, branch, history = new Map()) {
  let entered = false;
  try {
    if (!directory(dir) && !directory(folders(dir)[1]) && !history.size) return null;
    const report = published(dir, base, branch, history);
    if (report !== null) return report;
    return serialized(() => {
      entered = true;
      const read = () => (directory(dir) ? readIncident(dir, base) : null);
      const snapshot = directory(dir) ? readIncident(dir, base, true, '.json', true) : null;
      if (validRevision(snapshot)) return published(dir, base, branch, history, snapshot);
      if (
        snapshot &&
        ('incidentId' in snapshot || 'revision' in snapshot || 'resolves' in snapshot)
      ) {
        decisions(dir, base, history);
        return undefined;
      }
      // Record the legacy denial before a damaged versioned store can interrupt the scan.
      retainObservation(dir, base, history, snapshot);
      const pending = ![...decisions(dir, base, history).values()].every(settled);
      const version = snapshot && identity(snapshot, snapshot[publication]);
      // Record the independent legacy outcome even if a versioned hold
      // still forbids landing. The two repairs can arrive in either order.
      const result = inspectIncident(dir, base, pending ? null : branch, snapshot);
      if (result === undefined || active(result, base)) return result;
      // A cached approval, owner exemption and missing report all authorize
      // progress. Check the publication again after all evidence repairs.
      const current = read();
      if (current === undefined) return undefined;
      if (version !== (current && identity(current, current[publication]))) {
        if (current) inspectIncident(dir, base, branch, current, true);
        return undefined;
      }
      const appeared = directory(dir) ? readIncident(dir, base, true, '.incident', true) : null;
      if (appeared !== null) {
        retainObservation(dir, base, history, appeared);
        return undefined;
      }
      if (pending || ![...decisions(dir, base, history).values()].every(settled)) return undefined;
      return result;
    });
  } catch {
    // Lock contention must not erase a publication. Spool denials only;
    // approval and recovery always require the serialized observation.
    if (!entered)
      try {
        const prior = priorDecisions(dir, base);
        const current = directory(dir) ? readIncident(dir, base) : null;
        const now = Date.now();
        if (active(current, base)) {
          // Use exactly the same publication key as the lock holder. A late
          // write must be idempotent even if READY was committed in between.
          current.updatedAt = blockerTime(dir, current, now);
          if (active(current, base)) {
            remember(dir, current);
            invalidateRepeat(dir, current, prior);
          }
        } else if (current?.status === 'READY' && current.updatedAt > now) {
          persist(dir, base + '.' + current.updatedAt + '.future.rejected');
          blockerTime(dir, current, now);
        }
      } catch {
        /* no writable evidence store */
      }
    return undefined;
  }
}

function legacyHold(base, { newest, blockers, seals, rejected, incomplete }) {
  // Wall time alone cannot order observations across a clock rollback.
  // A cached READY only covers blockers actually seen during that check.
  const uncovered = [];
  for (const [time, coverage] of seals)
    if ([...blockers].some((name) => !coverage.has(name))) uncovered.push(time);
  return {
    base,
    status: 'MAIN_BLOCKED',
    updatedAt: newest,
    owner: 'unknown',
    kind: 'missing update',
    [retained]: [...blockers],
    [superseded]: incomplete ? [] : [...new Set([...rejected, ...uncovered])]
  };
}

function inspectIncident(dir, base, branch, initial, retry = false) {
  let record = initial && { ...initial };
  const now = Date.now();
  if (record && active(record, base)) {
    // An untrusted future date may not extend a hold beyond the freshness window.
    record.updatedAt = blockerTime(dir, record, now);
    if (active(record, base)) remember(dir, record);
  }
  if (record?.status === 'READY' && record.updatedAt > now) {
    // Check direct receipts before the general scan. A broken store must not
    // prevent the other one recording the denial.
    const key = base + '.' + record.updatedAt;
    const validated = folders(dir).some((folder) => {
      try {
        return directory(folder) && receipt(path.join(folder, key + '.resolved'), record.updatedAt);
      } catch {
        return false;
      }
    });
    // Deny the publication without skipping restoration of retained holds.
    if (!validated) persist(dir, key + '.future.rejected');
    record = validated || now - blockerTime(dir, record, now) <= FRESH_MS ? undefined : null;
  }
  const snapshot = scan(dir, base);
  const { newest, ready, rejected, incomplete, blockers, acknowledgements, seals } = snapshot;

  if (incomplete && active(record, base)) uncertain(dir, record);
  const missing = () => legacyHold(base, snapshot);
  if (newest) remember(dir, missing());
  // Restore all immutable evidence before deciding whether the live report
  // is usable. A denied observation may be the only chance to repair a store.
  for (const name of acknowledgements) persist(dir, name);
  for (const time of new Set(ready)) remember(dir, { base, status: 'READY', updatedAt: time });
  const ack = (time, blocked) => base + '.' + time + '.' + blocked + '.resolved';
  let resolved = 0;
  // Interrupted publications may already have written acknowledgements.
  const candidates = new Set([...ready, ...seals.keys()]);
  for (const name of acknowledgements) candidates.add(Number(name.split('.')[1]));
  for (const time of candidates) {
    if (rejected.has(time)) continue;
    // The publisher is active again. Even a byte-identical publication on a
    // coarse filesystem must invalidate its earlier acknowledgement.
    if (
      active(record, base) &&
      time > record.updatedAt &&
      (seals
        .get(time)
        ?.has(record.updatedAt + '.' + identity(record, record[publication]) + '.blocked') ||
        acknowledgements.has(
          ack(time, record.updatedAt + '.' + identity(record, record[publication]) + '.blocked')
        ))
    ) {
      persist(dir, base + '.' + time + '.ready.rejected');
      rejected.add(time);
      continue;
    }
    // Surviving acknowledgements prove validation began, not that any
    // extra blockers belonged to it. Never re-seal with a broader set.
    if (
      !incomplete &&
      !seals.has(time) &&
      [...blockers].some((at) => !acknowledgements.has(ack(time, at)))
    ) {
      persist(dir, base + '.' + time + '.ready.rejected');
      rejected.add(time);
      continue;
    }
    const sealed = seals.has(time) && sealCoverage(dir, base, time, blockers);
    if (!ready.includes(time) || time > now || time <= newest) continue;
    if (sealed || [...blockers].every((at) => acknowledgements.has(ack(time, at)))) {
      // Restore only the original, sealed decision, never a broader approval.
      for (const at of blockers)
        if (!acknowledgements.has(ack(time, at))) persist(dir, ack(time, at));
      resolved = Math.max(resolved, time);
    }
  }
  // Only a committed decision covering this snapshot can retire its inbox holds.
  const retireEmergency = () => {
    for (const file of snapshot.emergency) {
      try {
        fs.unlinkSync(file);
      } catch {
        // A read-only inbox will be retried on the next validated decision.
      }
    }
  };
  if (!incomplete && resolved > newest && !active(record, base)) retireEmergency();
  if (incomplete || record === undefined) return undefined;
  if (
    (!record || now - record.updatedAt > FRESH_MS) &&
    ready.some((time) => time > now && !rejected.has(time))
  )
    return undefined;
  // A decision that does not cover the current blockers cannot be allowed
  // to extend its scope after both replica directories are reset.
  if (active(record, base)) {
    record[superseded] = [...new Set([...candidates, ...rejected])];
    record[retained] = [...blockers];
  }
  if (
    record?.status === 'READY' &&
    resolved > record.updatedAt &&
    !ready.includes(record.updatedAt)
  ) {
    persist(dir, base + '.' + record.updatedAt + '.ready.rejected');
    rejected.add(record.updatedAt);
  }
  if (
    !active(record, base) &&
    resolved > newest &&
    (resolved > (record?.updatedAt ?? 0) ||
      ready.includes(record?.updatedAt) ||
      rejected.has(record?.updatedAt))
  )
    return { base, status: 'READY', updatedAt: resolved };
  if (record) {
    const age = Date.now() - record.updatedAt;
    if (age < 0) return undefined;
    if (age <= FRESH_MS && record.status === 'READY') {
      if (record.updatedAt <= newest) return missing();
      if (rejected.has(record.updatedAt)) {
        if (now - blockerTime(dir, record, now) <= FRESH_MS) return newest ? missing() : undefined;
        return newest > 0 && newest >= resolved ? missing() : null;
      }
      // Replaying the same READY must never expand its original coverage.
      if (ready.includes(record.updatedAt)) {
        if (resolved !== record.updatedAt) return newest ? missing() : undefined;
        return record;
      }
      const current = readIncident(dir, base);
      if (current?.status !== 'READY' || current.updatedAt !== record.updatedAt) {
        if (
          active(current, base) ||
          (current?.status === 'READY' && current.updatedAt > Date.now()) ||
          (!retry && current?.status === 'READY')
        )
          inspectIncident(dir, base, branch, current, true);
        return undefined;
      }
      if (!sealCoverage(dir, base, record.updatedAt, blockers))
        return resolved > newest
          ? { base, status: 'READY', updatedAt: resolved }
          : newest
            ? missing()
            : undefined;
      // Publish READY last: interrupted coverage writes can be retried.
      if (record.updatedAt > newest) {
        for (const at of blockers) persist(dir, ack(record.updatedAt, at));
      }
      remember(dir, record);
      retireEmergency();
    }
  }
  if (active(record, base) && repairOwner(record, branch)) return { ...record, status: 'EXEMPT' };
  if (
    newest > (record?.updatedAt ?? 0) ||
    (record?.status === 'READY' && newest === record.updatedAt)
  )
    return missing();
  return record;
}

function mainBlocked(base, branch, dir = defaultDir()) {
  if (typeof base !== 'string' || !BASE_OID.test(base)) return true;
  const history = new Map();
  const record = observed(dir, base, branch, history);
  if (history.size && (record === undefined || active(record, base))) {
    // Even a denied landing may be the last reader of a surviving replica.
    try {
      const live = active(record, base) && !record.incidentId ? record : null;
      if (live || scan(dir, base).newest) serialized(() => inspectIncident(dir, base, null, live));
    } catch {
      return true;
    }
  }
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
  const histories = new Map();
  const known = new Map();
  const observe = (oid, failedRestore = false) => {
    if (!histories.has(oid)) histories.set(oid, new Map());
    const history = histories.get(oid);
    let report;
    if (failedRestore) {
      // An incomplete restore cannot authorize a new seal or retire a hold.
      const mirror = readIncident(dir, oid, true, '.json', true);
      const journal = readIncident(dir, oid, true, '.incident', true);
      try {
        report = retainObservation(dir, oid, history, mirror);
      } catch {
        if (active(mirror, oid) && !('incidentId' in mirror)) report = mirror;
      }
      try {
        retainObservation(dir, oid, history, journal);
      } catch {
        // Keep the independent mirror in memory even if the journal cannot spool.
      }
    } else report = observed(dir, oid, branch, history);
    if (!history.size || (report !== undefined && !active(report, oid))) return report;
    // Keep both protocols independently, before the caller handles polling
    // or a failed restore. A journal can hide a legacy blocker, and a mixed
    // pair carries only the raw mirror, not its superseded approvals.
    const live = active(report, oid) && !report.incidentId ? report : null;
    let snapshot;
    try {
      snapshot = scan(dir, oid);
    } catch {
      if (live && !known.has(oid)) known.set(oid, live);
      return undefined;
    }
    if (live || snapshot.newest) {
      const prior = known.get(oid);
      const hold = legacyHold(oid, snapshot);
      const keys = live
        ? (live[retained] ?? [
            live.updatedAt + '.' + identity(live, live[publication]) + '.blocked'
          ])
        : [];
      known.set(oid, {
        ...hold,
        ...live,
        updatedAt: Math.max(snapshot.newest, prior?.updatedAt ?? 0, live?.updatedAt ?? 0),
        [retained]: [...new Set([...(prior?.[retained] ?? []), ...hold[retained], ...keys])],
        [superseded]: [
          ...new Set([
            ...(prior?.[superseded] ?? []),
            ...(live?.[superseded] ?? []),
            ...(live ? snapshot.ready : []),
            ...snapshot.rejected,
            ...hold[superseded],
            ...(live ? priorDecisions(dir, oid).prior.map(({ time }) => time) : [])
          ])
        ]
      });
    }
    if (failedRestore) return undefined;
    try {
      if (!live && !snapshot.newest) return report;
      const legacy = serialized(() => inspectIncident(dir, oid, null, live));
      if (active(legacy, oid)) known.set(oid, legacy);
      else if (legacy?.status === 'READY') known.delete(oid);
      if (live && active(legacy, oid)) return legacy;
    } catch {
      return undefined;
    }
    return report;
  };
  const current = observe(base);
  if (current === undefined) {
    if (!histories.get(base).size) return 'blocked';
  } else {
    if (!active(current, base)) return 'proceed';
    log(
      `main health: ${base.slice(0, 12)} is ${current.status} (${current.kind}, ${current.owner})`
    );
    if (!current.incidentId) known.set(base, current);
  }
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let tip;
    let failedRestore = false;
    try {
      tip = readTip();
    } finally {
      // A failed fetch must not lose any remembered blocker after a state reset.
      for (const [oid, history] of histories) {
        try {
          replicate(dir, oid, history);
        } catch {
          if (tip === oid) failedRestore = true;
        }
      }
      for (const [oid, incident] of known) {
        if (!incident.incidentId && active(incident, oid)) {
          try {
            // Replaying the same immutable denial requires no approval lock.
            remember(dir, incident);
          } catch {
            // A failed refresh must keep its original error. A different
            // healthy base is independent of this tip's storage failure.
            if (tip === oid) failedRestore = true;
          }
        }
      }
    }
    if (typeof tip !== 'string' || !BASE_OID.test(tip))
      throw new Error('Cannot resolve base during health check');
    let next = observe(tip, failedRestore);
    // Missing or unreadable data for a known incident is not proof of resolution.
    const prior = known.get(tip);
    if (failedRestore || next === undefined) {
      // A split publication during a live wait is not a resolution. Give the
      // publisher the rest of the original poll budget to finish its write.
      if (!histories.get(tip)?.size || attempt === attempts) return 'blocked';
      await new Promise((resolve) => setTimeout(resolve, sleep));
      continue;
    }
    if (
      next?.status !== 'EXEMPT' &&
      !next?.incidentId &&
      active(prior, tip) &&
      (!next ||
        next.updatedAt < prior.updatedAt ||
        (next.status === 'READY' && next.updatedAt === prior.updatedAt))
    ) {
      next = prior;
    }
    if (!active(next, tip)) return tip === initial ? 'proceed' : 'moved';
    if (!next.incidentId && prior) {
      next[superseded] = [...new Set([...(prior[superseded] ?? []), ...(next[superseded] ?? [])])];
    }
    if (!next.incidentId) known.set(tip, next);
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
