'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { submit, run, preset } = require('../package/gitguardex/src/land/claude-cloud');
const { destination } = require('../package/gitguardex/src/land/cloud');
const job = {
  number: 7,
  branch: 'agent/$abc',
  head: 'a'.repeat(40),
  base: 'main',
  repo: 'owner/shop',
  autofix: true,
  check: 'remote'
};

test('only an acknowledged detached submission at the exact head is accepted', () => {
  assert.deepEqual(destination('claude'), ['claude']);
  assert.deepEqual(destination('claude:/repo'), ['claude', '/repo']);
  const stdout = 'detached job-id ' + job.head + ' https://claude.ai/code/session_abc123\n';
  submit(job, (bin, args) => {
    assert.equal(bin, 'fcc-worker');
    assert.deepEqual(args.slice(0, -1), [
      'test',
      '-d',
      process.cwd(),
      '--detach',
      '-s',
      job.head,
      '-t',
      '7200'
    ]);
    const command = args.at(-1);
    assert.ok(!command.includes(job.branch));
    assert.deepEqual(JSON.parse(Buffer.from(command.split(' ').pop(), 'base64')), job);
    return { status: 0, stdout };
  });
  for (const result of [
    { status: 96, stdout },
    { status: 0, stdout: '' },
    { status: 0, stdout: stdout.replace(job.head, 'b'.repeat(40)) }
  ])
    assert.throws(() => submit(job, () => result), /unconfirmed/);
  assert.throws(() => submit(job, () => ({ status: 75 })), /capacity/);
});

test('reject unsupported checks rather than silently dropping a gate', () => {
  const config = { focus: [], checks: ['scripts/remote-check.sh --ready "pnpm gate"'] };
  assert.equal(preset(config, false), 'remote');
  assert.throws(() => preset(config, true));
  assert.throws(() => preset({ ...config, focus: ['test'] }));
  assert.throws(() => preset({ ...config, checks: ['pnpm gate', 'other'] }));
  assert.throws(() => preset({ ...config, checks: [] }));
});

test('never run the detached worker locally', async () => {
  const before = process.env.CLAUDE_CODE_REMOTE;
  try {
    delete process.env.CLAUDE_CODE_REMOTE;
    await assert.rejects(run(job), /cloud session is required/);
  } finally {
    if (before !== undefined) process.env.CLAUDE_CODE_REMOTE = before;
  }
});

test('cloud checks requested changes and promotes through the session REST route', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'gh');
  fs.writeFileSync(
    bin,
    `#!/bin/sh
case "$*" in
  *reviews*) cat reviews ;;
  *pulls\\?*) echo '[{"number":7,"head":{"sha":"a"},"base":{"ref":"main","repo":{}}}]' ;;
  *ready_for_review*) echo "$*" > ready ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 }
  );
  const modulePath = require.resolve('../package/gitguardex/src/land/github');
  const result = execFileSync(
    process.execPath,
    [
      '-e',
      `
    const hub = require(process.argv[1]).github(process.cwd(), 'owner/shop', true);
    const reviews = [];
    for (const state of ['CHANGES_REQUESTED', 'COMMENTED', 'APPROVED']) {
      reviews.push({state, user:{id:5}});
      require('node:fs').writeFileSync('reviews', JSON.stringify(reviews));
      console.log(hub.list('agent/task','open')[0].reviewDecision || 'clear');
    }
    hub.ready(7);
  `,
      modulePath
    ],
    {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CODE_REMOTE: 'true', GUARDEX_GH_BIN: bin }
    }
  );
  assert.equal(result, 'CHANGES_REQUESTED\nCHANGES_REQUESTED\nclear\n');
  assert.match(
    fs.readFileSync(path.join(dir, 'ready'), 'utf8'),
    /POST .*pulls\/7\/ccr\/ready_for_review/
  );
});
