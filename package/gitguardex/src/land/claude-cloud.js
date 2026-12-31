'use strict';

// FCC checks out exactly -s in a detached worktree. There is no SSH host,
// local watcher or credential export. The session, not the receipt, runs GX.
const { spawnSync, execFileSync } = require('node:child_process');
const { version } = require('../../package.json');
const { github, inCloudSession } = require('./github');

const checks = new Map([
  ['remote', 'scripts/remote-check.sh --ready "pnpm gate"'],
  ['gate', 'pnpm gate']
]);

function preset(config, serial) {
  if (!serial && !config.focus.length && config.checks.length === 1) {
    for (const [name, command] of checks) if (config.checks[0] === command) return name;
  }
  throw new Error('Claude Cloud requires a single pnpm gate preset without focus or serial work');
}

function command(job) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('use a released GX version');
  // This command is visible on the FCC branch. Never copy git config (but the public status name),
  // shell fragments, PR bodies, credentials or local paths into it.
  const data = Buffer.from(JSON.stringify(job)).toString('base64');
  return [
    'set -eu',
    'test "$CLAUDE_CODE_REMOTE" = true',
    'd=$(mktemp -d)',
    'trap \'rm -rf -- "$d"\' EXIT',
    'cd "$d"',
    `npm install --prefix "$d" --ignore-scripts --no-fund --no-audit https://registry.npmjs.org/gitguardex/-/gitguardex-${version}.tgz`,
    'cd - >/dev/null',
    `GUARDEX_REVIEW_BUG_HUNTER=1 node "$d/node_modules/gitguardex/src/land/claude-cloud.js" ${data}`
  ].join('\n');
}

function submit(job, launch = spawnSync) {
  const result = launch(
    'fcc-worker',
    ['test', '-d', process.cwd(), '--detach', '-s', job.head, '-t', '7200', command(job)],
    { encoding: 'utf8', timeout: 240000 }
  );
  const receipt =
    /^detached ([\w-]+) ([a-f0-9]{40}) (https:\/\/claude\.ai\/code\/session_[a-zA-Z0-9]+)$/.exec(
      result.stdout?.trim()
    );
  if (result.status === 75)
    throw new Error('Claude Cloud capacity unavailable; draft not submitted');
  if (result.status !== 0 || !receipt || receipt[2] !== job.head)
    throw new Error(
      'Claude Cloud handoff unconfirmed; check fcc-worker and PR #' +
        job.number +
        ' before retrying'
    );
  console.log('Claude Cloud: ' + receipt[3] + ' (' + receipt[1] + ')');
}

async function run(job) {
  if (!inCloudSession()) throw new Error('a Claude Code cloud session is required');
  const { landBranch, repoSlug } = require('./index');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  if (
    repoSlug(git('remote', 'get-url', 'origin')) !== job.repo ||
    git('rev-parse', 'HEAD') !== job.head ||
    git('branch', '--show-current') ||
    !Number.isSafeInteger(job.number) ||
    job.number <= 0
  )
    throw new Error('Claude checkout does not match the submitted job');
  git('check-ref-format', '--branch', job.branch);
  git('check-ref-format', '--branch', job.base);
  const hub = github(process.cwd(), job.repo, true);
  const worker = { branch: job.branch, head: job.head, number: job.number, attempts: 1 };
  const check = checks.get(job.check);
  if (!check) throw new Error('unrecognized cloud check');
  // Use GX's verified base-script snapshot for the Haszno launcher, even
  // when the cloud VM has no machine-wide development policy installed.
  if (job.check === 'remote') process.env.GUARDEX_HEAVY_LOCAL = '0';
  try {
    // One session performs one attempt. On interruption a new submission is
    // required: never retry an uncertain promotion or merge automatically.
    await landBranch({
      base: job.base,
      checks: [check],
      reviewer: 'claude',
      autofix: job.autofix === true,
      status: job.status,
      worker,
      checkpoint() {}
    });
  } catch (error) {
    try {
      hub.comment(
        job.number,
        'GX: Claude Cloud stopped for ' + job.head + '. Inspect the session before retrying.'
      );
    } catch {
      /* The session log remains available. */
    }
    throw error;
  }
}

if (require.main === module) {
  run(JSON.parse(Buffer.from(process.argv[2], 'base64').toString())).catch(() => {
    console.error('GX did not confirm a merge; inspect the PR and cloud session.');
    process.exitCode = 1;
  });
}

module.exports = { submit, run, preset };
