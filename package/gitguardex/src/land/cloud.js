'use strict';

// Only an authenticated SSH submitter can enqueue work. PR text, labels and
// comments are never instructions. Checks and provider come from the server.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const os = require('node:os');
const { readTickets, takeTicket } = require('./queue');

function destination(value) {
  if (value === 'claude') return ['claude'];
  const match = /^([a-zA-Z0-9][\w.@-]*):(\/[\w./-]+)$/.exec(value || '');
  if (!match) throw new Error('configure guardex.landCloud as ssh-alias:/absolute/server/clone');
  return match.slice(1);
}

// Non-interactive SSH often omits user-installed tools from PATH. Extend it
// only with fixed, user-owned locations, never with the repository itself.
function sshArgs(host, dir, command) {
  return ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', host,
    'cd ' + dir + ' && PATH="$PATH:$HOME/.local/share/gx-cloud/node_modules/.bin:$HOME/.local/bin" gx ' + command];
}

function submit([host, dir], job) {
  if (host === 'claude' && !dir) return require('./claude-cloud').submit(job);
  const result = spawnSync('ssh', sshArgs(host, dir, 'land --receive'), {
    input: JSON.stringify(job), encoding: 'utf8', timeout: 60000
  });
  if (result.status !== 0 || !result.stdout.trim().endsWith('queued ' + job.head)) {
    const reason = result.status === 255 ? 'SSH transport failed' :
      result.error?.code || (result.stderr || '').match(/another cloud worker owns this branch|invalid cloud request or wrong server repository\/base|expected an unheld draft at the submitted commit|worker notification or cleanup still pending|worker target changed|use a dedicated GitHub worker clone/)?.[0] || 'no acknowledgement';
    throw new Error('cloud handoff unconfirmed (' + reason + '); the job may still merge. Inspect the server queue and PR #' + job.number +
      ' before resubmitting the same draft');
  }
}

function key(branch) {
  return crypto.createHash('sha256').update(branch).digest('hex');
}

function save(file, job) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(job), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function lock(dir, id, purpose = id) {
  const tickets = path.join(dir, id);
  const ticket = takeTicket(tickets, purpose);
  if (readTickets(tickets).length !== 1) {
    ticket.release();
    return null;
  }
  return ticket;
}

function receive({ dir, slug, base, git, root, hub, protectedBranches }) {
  const { repo, branch, number, head, base: target, autofix } = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (repo !== slug || target !== base || !Number.isSafeInteger(number) || number < 1 ||
      typeof head !== 'string' || !/^[a-f0-9]{40}$/.test(head) || typeof branch !== 'string' ||
      branch.startsWith('-') || branch === base || protectedBranches.includes(branch) ||
      !git(root, ['check-ref-format', 'refs/heads/' + branch], { allowFailure: true }).ok)
    throw new Error('invalid cloud request or wrong server repository/base');
  const ticket = lock(dir, key(branch));
  if (!ticket) throw new Error('another cloud worker owns this branch');
  try {
    const pr = hub.list(branch, 'open').find((item) => item.number === number && !item.isCrossRepository);
    if (!pr?.isDraft || pr.headRefOid !== head || pr.baseRefName !== base || pr.autoMergeRequest ||
        /guardex:merge-hold/.test(pr.body || '') || pr.reviewDecision === 'CHANGES_REQUESTED')
      throw new Error('expected an unheld draft at the submitted commit');
    const file = path.join(dir, key(branch) + '.json');
    const previous = fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'));
    if (previous && (previous.repo !== repo || previous.base !== base || previous.branch !== branch))
      throw new Error('worker target changed; inspect the existing queue before submitting');
    if (previous?.finished) throw new Error('worker notification or cleanup still pending');
    const same = previous && previous.number === number && (previous.head === head || previous.pushing === head);
    if (!same) save(file, { id: crypto.randomUUID(), repo, branch, number, head, base, autofix: autofix === true, attempts: 0 });
    else if (previous.autofix !== (autofix === true) || previous.promoted || previous.promoting || previous.pushing) {
      const time = fs.statSync(file).mtime;
      // Only a new, explicit submission of a verified draft can reauthorize
      // promotion. Reconcile a published head without refilling its budget.
      delete previous.promoting;
      delete previous.promoted;
      delete previous.pushing;
      save(file, { ...previous, head, autofix: autofix === true });
      fs.utimesSync(file, time, time);
    }
    console.log('queued ' + head);
  } finally {
    ticket.release();
  }
}

function pending(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return fs.readdirSync(dir).filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
    .map((name) => path.join(dir, name))
    .map((file) => ({ file, time: fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs }))
    .filter(({ time }) => time !== undefined).sort((a, b) => a.time - b.time);
}

function capacity(max, free) {
  // Conservative total slot ceiling: reserve 1 GiB and charge every
  // active worker, including those still starting their checks.
  return Math.max(0, Math.min(max, Math.floor((free / 2 ** 30 - 1) / 2)));
}

function available() {
  if (process.platform === 'linux') {
    const match = /^MemAvailable:\s+(\d+)/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    if (match) return Number(match[1]) * 1024;
  }
  return os.freemem();
}

// Each worker has its own signal handlers and check process group. The
// child owns the slot so killing or restarting the timer cannot free it.
async function dispatch(server, raw = '1', single) {
  if (!/^([1-9]|1\d|20)$/.test(raw)) throw new Error('guardex.landWorkers must be 1–20');
  const { dir } = server;
  const pendingJobs = pending(dir);
  if (!pendingJobs.length) return;
  const count = capacity(Number(raw), available());
  if (!count) {
    // Terminal cleanup does not start checks. Re-read under the job lock
    // before acting: a new submission could replace a finished record.
    return watch(server, 'low-memory');
  }
  if (single) {
    // Serialize only the reservation. Every child keeps its own durable
    // ticket until its checks stop, independent of the dispatcher's life.
    const slots = path.join(dir, 'slots');
    let admission;
    for (let i = 0; i < 80 && !admission; i++) {
      admission = lock(dir, 'admission');
      if (!admission) await new Promise((resolve) => setTimeout(resolve, 25 + Math.random() * 75));
    }
    if (!admission) throw new Error('worker admission busy; jobs remain queued');
    let slot;
    try {
      if (readTickets(slots).length < capacity(Number(raw), available())) slot = takeTicket(slots, 'worker');
    } finally {
      admission.release();
    }
    if (!slot) return watch(server, 'busy');
    try {
      return await watch(server);
    } finally {
      slot.release();
    }
  }
  const free = count - readTickets(path.join(dir, 'slots')).length;
  if (free <= 0) return watch(server, 'busy');
  const jobs = pendingJobs.filter(({ file }) => !readTickets(file.slice(0, -5)).length).slice(0, free);
  const codes = await Promise.all(jobs.map(({ file }) => new Promise((resolve) => {
    const child = spawn(process.execPath, [process.argv[1], 'land', '--watch'], {
      cwd: server.root, stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...process.env, GUARDEX_LAND_ITEM: path.basename(file) }
    });
    child.once('error', () => resolve(96));
    child.once('close', (code) => resolve(code ?? 96));
  })));
  const status = batchStatus(codes);
  if (status) process.exitCode = status;
}

function batchStatus(codes) {
  return codes.find((code) => code && ![75, 96].includes(code)) || Math.max(0, ...codes);
}

function readJob(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function snapshotRecord(file) {
  try {
    const job = readJob(file);
    if (job === undefined) return;
    const receipt = file.endsWith('.last');
    if (typeof job?.branch === 'string' && job.branch && typeof job.head === 'string' && /^[a-f0-9]{40}$/.test(job.head) &&
        ((!receipt && job.id === undefined) || (typeof job.id === 'string' && job.id.trim())) &&
        ((!receipt && job.outcome === undefined) || ['merged', 'stopped', 'unknown'].includes(job.outcome)) &&
        Number.isSafeInteger(job.number) && job.number > 0 && Number.isSafeInteger(job.attempts) && job.attempts >= 0 &&
        (job.repairs === undefined || (Number.isSafeInteger(job.repairs) && job.repairs >= 0 && job.repairs <= 3)) &&
        (job.held === undefined || typeof job.held === 'boolean') &&
        (receipt ? job.finished === true : job.finished === undefined || typeof job.finished === 'boolean')) return job;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  console.error('Skipping malformed cloud status: ' + path.basename(file));
}

function snapshot(dir) {
  if (!fs.existsSync(dir)) return [];
  const rows = [];
  const ids = new Set(fs.readdirSync(dir).filter((s) => /^[a-f0-9]{64}\.(last|json)$/.test(s)).map((s) => s.slice(0, 64)));
  for (const id of ids) {
    const file = path.join(dir, id);
    // A job publishes its receipt before retiring its queue file. Read
    // around that file so both rows correspond to one submission boundary.
    let active;
    let last;
    let before;
    let reads = 0;
    do {
      reads++;
      before = snapshotRecord(file + '.last');
      active = snapshotRecord(file + '.json');
      last = snapshotRecord(file + '.last');
    } while (before?.id !== last?.id && reads < 4);
    if (before?.id !== last?.id) {
      console.error('Skipping changing cloud status: ' + id);
      continue;
    }
    for (const job of [active, last]) {
      if (!job || (job === last && active?.id && active.id === last.id)) continue;
      const state = job === last ? job.outcome : job.finished ? 'cleanup' :
        readTickets(file).some((ticket) => ticket.branch === 'worker') ? 'running' :
        job.held ? 'held' : job.attempts ? 'retry' : 'queued';
      rows.push({ number: job.number, branch: job.branch, head: job.head, state,
        outcome: job.outcome ?? (active?.id && active.id === last?.id ? last.outcome : undefined),
        attempts: job.attempts, repairs: job.repairs || 0 });
    }
  }
  return rows;
}

async function dashboard(dir, options, remote) {
  if (remote?.[0] === 'claude' && !remote[1])
    throw new Error('Claude Cloud jobs run independently. Follow the session URL and GitHub PR printed at handoff.');
  const live = options.live && process.stdout.isTTY && !options.json;
  do {
    let rows;
    if (live) console.clear();
    if (remote) {
      const [host, clone] = remote;
      const result = spawnSync('ssh', sshArgs(host, clone, 'jobs --local --json'), {
        encoding: 'utf8', timeout: 15000, maxBuffer: 64 * 1024 * 1024
      });
      if (result.stderr) console.error(result.stderr.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '').trimEnd());
      if (result.status !== 0) throw new Error('cloud job lookup failed');
      rows = JSON.parse(result.stdout);
    } else rows = snapshot(dir);
    if (options.json) return console.log(JSON.stringify(rows));
    console.log('PR  STATE  ATTEMPTS  REPAIRS  HEAD  BRANCH');
    for (const row of rows) {
      const state = row.state === 'cleanup' && row.outcome ? row.outcome + '/cleanup' : row.state;
      console.log(('#' + row.number + '  ' + state + '  ' + row.attempts + '  ' + row.repairs +
        '  ' + row.head.slice(0, 12) + '  ' + row.branch).replace(/[\x00-\x1f\x7f-\x9f]/g, ''));
    }
    if (live) await new Promise((resolve) => setTimeout(resolve, 5000));
  } while (live);
}

async function watch({ dir, slug, base, root, hub, git, run, blocked }, cleanupOnly) {
  let ticket;
  let needsSlot = false;
  const next = pending(dir).find(({ file }) => {
    if (process.env.GUARDEX_LAND_ITEM && path.basename(file) !== process.env.GUARDEX_LAND_ITEM) return false;
    ticket = lock(dir, path.basename(file, '.json'), cleanupOnly ? 'cleanup' : 'worker');
    if (!ticket) return false;
    let keep = false;
    try {
      if (!cleanupOnly) keep = fs.existsSync(file);
      else {
        const job = readJob(file);
        if (job !== undefined && (!job || typeof job.branch !== 'string' || !Number.isSafeInteger(job.attempts)))
          throw new SyntaxError('invalid queue record');
        keep = job?.finished === true;
        if (job && !keep) needsSlot = true;
      }
      return keep;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      fs.renameSync(file, file + '.invalid-' + Date.now());
      console.error('Quarantined malformed cloud job: ' + path.basename(file));
      return false;
    } finally {
      if (!keep) ticket.release();
    }
  });
  if (!next && cleanupOnly === 'low-memory' && needsSlot)
    throw new Error('insufficient available memory; jobs remain queued');
  if (!next) return;
  const { file } = next;
  try {
    let job;
    try {
      job = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!job || typeof job.branch !== 'string' || !Number.isSafeInteger(job.attempts))
        throw new SyntaxError('invalid queue record');
    } catch (error) {
      if (error instanceof SyntaxError) fs.renameSync(file, file + '.invalid-' + Date.now());
      throw error;
    }
    const { branch } = job;
    if (cleanupOnly && job.finished !== true) return;
    job.id ??= crypto.randomUUID();
    // Rotate before any network call. A missing credential for one job must
    // not starve other PRs. Terminal records only retry worktree cleanup.
    save(file, job);
    if (job.repo !== slug || job.base !== base || file !== path.join(dir, key(branch) + '.json'))
      throw new Error('worker target changed; check the queue');
    const checkout = path.join(dir, key(branch), 'checkout');
    // Reconcile before disposing the original checkout. A fresh checkout
    // starts at the submitted head and cannot prove whether a fix ran.
    if (job.repairPending) {
      const { gitDir, head, priorCount } = job.repairPending;
      if (fs.existsSync(checkout) && fs.realpathSync(checkout) === checkout &&
          git(checkout, ['rev-parse', '--absolute-git-dir']).out === gitDir &&
          git(checkout, ['symbolic-ref', '-q', 'HEAD'], { allowFailure: true }).status === 1 &&
          git(checkout, ['rev-parse', 'HEAD']).out === head &&
          Number.isInteger(priorCount) && priorCount >= 0 && priorCount < job.repairs)
        job.repairs = priorCount;
      delete job.repairPending;
      save(file, job);
    }
    // This directory is exclusively a throwaway worker sandbox. Never force
    // removal of a named branch, a linked path or a foreign checkout.
    const cleanup = () => {
      if (!fs.existsSync(checkout)) {
        const registered = git(root, ['worktree', 'list', '--porcelain', '-z']).out.split('\0\0')
          .map((record) => record.split('\0')).find(([name]) => name === 'worktree ' + checkout);
        if (!registered) return;
        if (!registered.includes('detached')) throw new Error('not a detached registration: ' + checkout);
        git(root, ['worktree', 'remove', '--force', checkout]);
        return;
      }
      if (fs.realpathSync(checkout) !== checkout ||
          git(checkout, ['rev-parse', '--show-toplevel']).out !== checkout ||
          git(checkout, ['symbolic-ref', '-q', 'HEAD'], { allowFailure: true }).status !== 1)
        throw new Error('not a private detached checkout: ' + checkout);
      git(root, ['worktree', 'remove', '--force', checkout]);
    };
    const finish = (message, outcome = 'stopped') => {
      job.outcome ??= outcome;
      job.finished = true;
      if (message) job.notification = message;
      save(file, job);
      if (message) {
        // Comment delivery is at most once: an acknowledgement may be lost.
        try {
          hub.comment(job.number, 'GX cloud stopped: ' + message +
            '. Check worker logs. To resubmit, convert the PR back to draft if ready and run gx land --cloud.');
          delete job.notification;
          save(file, job);
        } catch {
          console.error('Unconfirmed notification for PR #' + job.number);
        }
      }
      try {
        cleanup();
      } catch {
        console.error('Cleanup pending: inspect ' + checkout);
        return;
      }
      save(file.slice(0, -5) + '.last', job);
      if (job.notification) fs.renameSync(file, file + '.notice-' + Date.now());
      else fs.rmSync(file);
    };
    if (job.finished) return finish(undefined, job.notification ? 'stopped' : 'unknown');
    let pr;
    try {
      pr = hub.list(branch, 'open').find((item) => item.number === job.number && !item.isCrossRepository);
    } catch (error) {
      if (job.held) throw error;
      job.attempts++;
      save(file, job);
      if (job.attempts >= 12) finish('GitHub lookup retries exhausted');
      throw error;
    }
    if (job.pushing && pr?.headRefOid === job.pushing) {
      job.head = job.pushing;
      delete job.pushing;
      save(file, job);
    }
    if (job.promoting && pr && !pr.isDraft) {
      job.promoted = true;
      delete job.promoting;
      save(file, job);
    }
    if (!pr || pr.baseRefName !== base || pr.headRefOid !== job.head || pr.autoMergeRequest ||
        pr.isDraft === Boolean(job.promoted)) {
      finish(pr && 'PR state or head changed');
      throw blocked('cloud job stopped: PR closed, replaced or changed; submit the new head explicitly');
    }
    if (/guardex:merge-hold/.test(pr.body || '') || pr.reviewDecision === 'CHANGES_REQUESTED') {
      job.held = true;
      save(file, job);
      return;
    }
    delete job.held;
    job.attempts++;
    save(file, job);
    if (job.attempts > 12) {
      finish('retries exhausted');
      throw blocked('cloud retries exhausted; resubmit the draft');
    }
    if (job.promoting) throw new Error('waiting for readiness confirmation; will not promote twice');
    try {
      const ref = 'refs/remotes/origin/' + branch;
      git(root, ['fetch', '-q', 'origin', '+refs/heads/' + branch + ':' + ref]);
      const fetched = git(root, ['rev-parse', ref]).out;
      if (fetched === job.pushing && fetched !== job.head) throw new Error('waiting for PR head to catch up with push');
      if (fetched !== job.head) throw blocked('cloud branch moved');
      delete job.pushing;
      // Only a private detached checkout belongs to the job. A fresh
      // submission may be a rebase; never reset or delete a named branch.
      cleanup();
      git(root, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '--detach', checkout, job.head]);
      await run(checkout, job, () => save(file, job));
    } catch (error) {
      if ([1, 2, 3, 78].includes(error.code)) finish('exit ' + error.code);
      throw error;
    }
    finish(undefined, 'merged');
  } finally {
    ticket.release();
  }
}

module.exports = { destination, submit, receive, dispatch, dashboard, capacity, batchStatus };
