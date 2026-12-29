'use strict';

// Only an authenticated SSH submitter can enqueue work. PR text, labels and
// comments are never instructions. Checks and provider come from the server.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { readTickets, takeTicket } = require('./queue');

function destination(value) {
  const match = /^([a-zA-Z0-9][\w.@-]*):(\/[\w./-]+)$/.exec(value || '');
  if (!match) throw new Error('configure guardex.landCloud as ssh-alias:/absolute/server/clone');
  return match.slice(1);
}

function submit([host, dir], job) {
  const result = spawnSync('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    host, 'cd ' + dir + ' && gx land --receive'], {
    input: JSON.stringify(job), encoding: 'utf8', timeout: 60000
  });
  if (result.status !== 0 || !result.stdout.trim().endsWith('queued ' + job.head))
    throw new Error('no cloud acknowledgement; check server access and retry gx land --cloud');
}

function key(branch) {
  return crypto.createHash('sha256').update(branch).digest('hex');
}

function save(file, job) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(job), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function lock(dir, branch) {
  const tickets = path.join(dir, key(branch));
  const ticket = takeTicket(tickets, branch);
  if (readTickets(tickets).length !== 1) {
    ticket.release();
    throw new Error('another cloud worker owns this branch');
  }
  return ticket;
}

function receive({ dir, slug, base, git, root, hub, protectedBranches }) {
  const { repo, branch, number, head, base: target, autofix } = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (repo !== slug || target !== base || !Number.isSafeInteger(number) || number < 1 ||
      typeof head !== 'string' || !/^[a-f0-9]{40}$/.test(head) || typeof branch !== 'string' ||
      !/^[\w][\w./+-]*$/.test(branch) || branch === base || protectedBranches.includes(branch) ||
      !git(root, ['check-ref-format', 'refs/heads/' + branch], { allowFailure: true }).ok)
    throw new Error('invalid cloud request or wrong server repository/base');
  const ticket = lock(dir, branch);
  try {
    const pr = hub.list(branch, 'open').find((item) => item.number === number && !item.isCrossRepository);
    if (!pr?.isDraft || pr.headRefOid !== head || pr.baseRefName !== base || pr.autoMergeRequest ||
        /guardex:merge-hold/.test(pr.body || '') || pr.reviewDecision === 'CHANGES_REQUESTED')
      throw new Error('expected an unheld draft at the submitted commit');
    const file = path.join(dir, key(branch) + '.json');
    const previous = fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'));
    const same = previous && previous.head === head && previous.number === number && !previous.finished;
    save(file, { repo, branch, number, head, base, autofix: autofix === true, attempts: same ? previous.attempts : 0 });
    console.log('queued ' + head);
  } finally {
    ticket.release();
  }
}

// One sweep claims one branch. A timer can restart this command after a
// reboot; the job stays on disk until the outcome is known.
async function watch({ dir, slug, base, root, hub, git, run, blocked }) {
  fs.mkdirSync(dir, { recursive: true });
  const jobs = fs.readdirSync(dir).filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
    .map((name) => path.join(dir, name)).map((file) => ({ file, time: fs.statSync(file).mtimeMs }));
  if (!jobs.length) return;
  const { file } = jobs.sort((a, b) => a.time - b.time)[0];
  const { branch } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const ticket = lock(dir, branch);
  try {
    const job = JSON.parse(fs.readFileSync(file, 'utf8'));
    // Rotate before any network call. A missing credential for one job must
    // not starve other PRs. Terminal records only retry worktree cleanup.
    save(file, job);
    if (job.repo !== slug || job.base !== base || job.branch !== branch || file !== path.join(dir, key(branch) + '.json'))
      throw new Error('worker target changed; check the queue');
    const checkout = path.join(dir, key(branch), 'checkout');
    const finish = (message) => {
      job.finished = true;
      save(file, job);
      if (message) {
        try {
          hub.comment(job.number, 'GX cloud stopped: ' + message + '. Check worker logs and resubmit the draft.');
        } catch {
          console.error('Cannot notify PR #' + job.number);
        }
      }
      // Never force removal, delete user branches or retry a completed merge.
      if (fs.existsSync(checkout) && !git(root, ['worktree', 'remove', checkout], { allowFailure: true }).ok) {
        console.error('Cleanup pending: inspect ' + checkout);
        return;
      }
      fs.rmSync(file);
    };
    if (job.finished) return finish();
    if (job.attempts >= 12) {
      finish('retries exhausted');
      throw blocked('cloud retries exhausted; resubmit the draft');
    }
    job.attempts++;
    save(file, job);
    const pr = hub.list(branch, 'open').find((item) => item.number === job.number && !item.isCrossRepository);
    if (!pr || pr.baseRefName !== base || pr.headRefOid !== job.head || pr.autoMergeRequest ||
        (!pr.isDraft && !job.promoted)) {
      finish(pr && 'PR state or head changed');
      throw blocked('cloud job stopped: PR closed, replaced or changed; submit the new head explicitly');
    }
    if (/guardex:merge-hold/.test(pr.body || '') || pr.reviewDecision === 'CHANGES_REQUESTED') {
      job.attempts--;
      save(file, job);
      return;
    }
    try {
      const ref = 'refs/remotes/origin/' + branch;
      git(root, ['fetch', '-q', 'origin', '+refs/heads/' + branch + ':' + ref]);
      if (git(root, ['rev-parse', ref]).out !== job.head) throw blocked('cloud branch moved');
      const safe = ['-c', 'core.hooksPath=/dev/null'];
      if (!fs.existsSync(checkout)) {
        const exists = git(root, ['show-ref', '--verify', '--quiet', 'refs/heads/' + branch], { allowFailure: true }).ok;
        const args = exists ? [checkout, branch] : ['-b', branch, checkout, job.head];
        git(root, [...safe, 'worktree', 'add', '-q', ...args]);
      }
      if (git(checkout, ['symbolic-ref', 'HEAD']).out !== 'refs/heads/' + branch ||
          git(checkout, ['status', '--porcelain']).out) throw blocked('inspect the changed worker checkout');
      // A retry can find the previous submitted head. Never reset a divergent branch.
      if (git(checkout, ['rev-parse', 'HEAD']).out !== job.head) {
        if (!git(checkout, ['merge-base', '--is-ancestor', 'HEAD', job.head], { allowFailure: true }).ok)
          throw blocked('worker branch diverged');
        git(checkout, [...safe, 'merge', '--ff-only', job.head]);
      }
      await run(checkout, job, (head) => {
        job.head = head;
        save(file, job);
      });
    } catch (error) {
      if ([1, 2, 3, 78].includes(error.code)) finish('exit ' + error.code);
      throw error;
    }
    finish();
  } finally {
    ticket.release();
  }
}

module.exports = { destination, submit, receive, watch };
