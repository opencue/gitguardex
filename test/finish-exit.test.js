const {
  test,
  assert,
  fs,
  path,
  initRepo,
  seedCommit,
  attachOriginRemote,
  commitFile,
  runCmd
} = require('./helpers/install-test-helpers');

const script = path.resolve(
  __dirname,
  '../package/gitguardex/templates/scripts/agent-branch-finish.sh'
);
const branch = 'agent/finish-exit';

function fixture(t) {
  const repo = initRepo();
  seedCommit(repo);
  const origin = attachOriginRemote(repo);
  t.after(() => {
    fs.rmSync(path.dirname(repo), { recursive: true, force: true });
    fs.rmSync(path.dirname(origin), { recursive: true, force: true });
  });
  const git = (...args) => {
    const result = runCmd('git', args, repo);
    assert.equal(result.status, 0, result.stderr);
  };
  git('checkout', '-b', branch);
  commitFile(repo, 'change.txt', 'agent\n', 'agent change');
  const file = path.join(path.dirname(repo), 'finish.jsonl');
  const finish = (env = {}) => {
    const result = runCmd(
      'bash',
      [
        script,
        '--branch',
        branch,
        '--base',
        'dev',
        '--direct-only',
        '--no-cleanup',
        '--no-preflight'
      ],
      repo,
      {
        GUARDEX_FINISH_CHECKLIST: '1',
        GUARDEX_FINISH_EVENT_FILE: file,
        GUARDEX_FINISH_RUN_ID: 'finish-test',
        GUARDEX_FINISH_EVENT_BRANCH: branch,
        GUARDEX_FINISH_EVENT_BASE: 'dev',
        ...env
      }
    );
    const events = fs.existsSync(file)
      ? fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
      : [];
    return { ...result, events };
  };
  return { repo, origin, git, finish };
}

test('sync-guard rebase conflict ends the journal with one failure and preserves exit 1', (t) => {
  const { repo, git, finish } = fixture(t);
  git('checkout', 'dev');
  commitFile(repo, 'change.txt', 'base\n', 'conflicting base change');
  git('push', 'origin', 'dev');
  git('checkout', branch);
  const { status, stderr, events } = finish();
  assert.equal(status, 1, stderr);
  assert.match(stderr, /Auto-sync failed while rebasing/);
  assert.equal(events.length, 1);
  assert.equal(events[0].state, 'failed');
  assert.equal(events[0].stage, 'preflight');
  assert.equal(events[0].detail, 'rebase conflict with origin/dev');
  assert.ok(events[0].recovery.nextAction.includes(repo));
});

test('a successful finish leaves cleanup as the final event', (t) => {
  const { status, stderr, events } = fixture(t).finish();
  assert.equal(status, 0, stderr);
  assert.equal(events.at(-1).stage, 'cleanup');
  assert.ok(!events.some((event) => event.state === 'failed'));
});

test('the main EXIT trap does not repeat a preflight subshell failure', (t) => {
  const { status, stderr, events } = fixture(t).finish({ GUARDEX_FINISH_REQUIRE_PREFLIGHT: '1' });
  assert.equal(status, 1, stderr);
  assert.equal(events.length, 1);
  assert.equal(events[0].state, 'failed');
  assert.equal(events[0].detail, 'required by the GitHub CI fallback');
});

test('a rejected direct push records the running merge stage and exit status', (t) => {
  const { origin, finish } = fixture(t);
  fs.writeFileSync(path.join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', {
    mode: 0o755
  });
  const { status, stderr, events } = finish();
  assert.equal(status, 1, stderr);
  assert.match(stderr, /Direct push\/merge failed/);
  assert.equal(events.at(-1).stage, 'merge');
  assert.equal(events.at(-1).state, 'failed');
  assert.equal(events.at(-1).detail, 'exited with status 1');
});

test('no fallback is printed or recorded without both the checklist and journal', (t) => {
  const { repo, finish } = fixture(t);
  fs.writeFileSync(path.join(repo, 'change.txt'), 'uncommitted\n');
  for (const env of [{ GUARDEX_FINISH_CHECKLIST: '0' }, { GUARDEX_FINISH_EVENT_FILE: '' }]) {
    const { status, stderr, events } = finish(env);
    assert.equal(status, 1, stderr);
    assert.match(stderr, /Source worktree is not clean/);
    assert.doesNotMatch(stderr, /\[gx:finish\]/);
    assert.deepEqual(events, []);
  }
});
