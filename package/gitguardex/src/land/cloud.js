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
    if (!previous || previous.head !== head || previous.number !== number)
      save(file, { repo, branch, number, head, base, autofix: autofix === true, attempts: 0 });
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
    if (job.repo !== slug || job.base !== base || job.branch !== branch || file !== path.join(dir, key(branch) + '.json'))
      throw new Error('worker target changed; check the queue');
    const checkout = path.join(dir, key(branch), 'checkout');
    const done = () => {
      fs.rmSync(file);
      if (fs.existsSync(checkout) && git(root, ['worktree', 'remove', checkout], { allowFailure: true }).ok)
        git(root, ['update-ref', '-d', 'refs/heads/' + branch, job.head], { allowFailure: true });
    };
    const pr = hub.list(branch, 'open').find((item) => item.number === job.number && !item.isCrossRepository);
    if (!pr || pr.baseRefName !== base || pr.headRefOid !== job.head) {
      done();
      throw blocked('cloud job stopped: PR closed, replaced or changed; submit the new head explicitly');
    }
    if (/guardex:merge-hold/.test(pr.body || '') || pr.reviewDecision === 'CHANGES_REQUESTED') {
      fs.utimesSync(file, new Date(), new Date());
      return;
    }
    job.attempts++;
    save(file, job);
    if (job.attempts > 12) {
      done();
      throw blocked('cloud retries exhausted; resubmit the draft');
    }
    if (!fs.existsSync(checkout)) {
      const ref = 'refs/remotes/origin/' + branch;
      git(root, ['fetch', '-q', 'origin', '+refs/heads/' + branch + ':' + ref]);
      if (git(root, ['rev-parse', ref]).out !== job.head) throw blocked('cloud branch moved');
      git(root, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '-q', '-b', branch, checkout, job.head]);
    }
    if (git(checkout, ['rev-parse', 'HEAD']).out !== job.head) throw blocked('worker checkout changed');
    try {
      await run(checkout, job, (head) => {
        job.head = head;
        save(file, job);
      });
    } catch (error) {
      if ([1, 2, 3, 78].includes(error.code)) {
        done();
        hub.comment(job.number, 'GX cloud stopped (exit ' + error.code + '). Inspect the worker logs and resubmit the draft.');
      }
      throw error;
    }
    done();
  } finally {
    ticket.release();
  }
}

module.exports = { destination, submit, receive, watch };
