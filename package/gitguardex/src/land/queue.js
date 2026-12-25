'use strict';

// Whose turn is it to land? Branches that need the same number (a migration) or the same spot in a
// shared file go one after another, in the order they came. A ticket is a file named after its time;
// the oldest one whose process still lives has the turn, so nothing has to clean up after a crash.
// The turn saves work, it is not the safety: `gx land` looks at the base again right before it merges.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

/** The start time tells a process from a later one with the same number. '' where ps is missing. */
function processStart(pid) {
  const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }
  });
  return String(result.stdout || '').trim();
}

function alive({ pid, start }) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code !== 'EPERM') return false;
  }
  const now = start && processStart(pid);
  // No answer from ps says nothing about a process that is there.
  return !now || now === start;
}

/** The living tickets, first come first. Those of dead processes are removed. */
function readTickets(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => /^\d+-\d+\.json$/.test(name));
  } catch {
    return [];
  }
  const tickets = [];
  for (const name of names.sort()) {
    const file = path.join(dir, name);
    let ticket;
    try {
      ticket = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue; // it went away just now
    }
    if (alive(ticket)) tickets.push({ ...ticket, name });
    else fs.rmSync(file, { force: true });
  }
  return tickets;
}

function takeTicket(dir, branch) {
  fs.mkdirSync(dir, { recursive: true });
  const start = processStart(process.pid); // slow, so before the time is taken
  const now = Date.now();
  const name = `${String(now).padStart(15, '0')}-${process.pid}.json`;
  const file = path.join(dir, name);
  const temp = `${file}.new`;
  fs.writeFileSync(temp, JSON.stringify({ branch, pid: process.pid, start, at: now }));
  fs.renameSync(temp, file);
  return { name, release: () => fs.rmSync(file, { force: true }) };
}

module.exports = { readTickets, takeTicket };
