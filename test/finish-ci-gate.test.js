const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const git = require('../package/gitguardex/src/git');
const runtime = require('../package/gitguardex/src/core/runtime');
const pr = require('../package/gitguardex/src/pull-request');
const progress = require('../package/gitguardex/src/finish/progress');

test('branch finish leaves local preflight in charge regardless of PR workflows', (t) => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-finish-preflight-'));
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
  const workflows = path.join(checkout, '.github', 'workflows');
  fs.mkdirSync(workflows, { recursive: true });
  const workflowFile = path.join(workflows, 'ci.yml');

  t.mock.method(git, 'resolveRepoRoot', () => checkout);
  t.mock.method(git, 'resolveFinishBaseBranch', () => 'main');
  t.mock.method(git, 'listAgentWorktrees', () => []);
  t.mock.method(progress, 'createFinishProgress', () => ({
    eventEnv: {},
    start() {},
    complete() {},
    skip() {},
    trackFailure: (action) => action()
  }));
  t.mock.method(pr, 'openPullRequest', () => assert.fail('CLI must hand off to preflight before opening a PR'));
  const invoke = t.mock.method(runtime, 'invokePackageAsset', () => {});
  const { branch } = require('../package/gitguardex/src/cli/commands/branch');

  const finishArgs = ['--branch', 'agent/x', '--via-pr'];
  const finish = (flags, expectedFlags = flags) => {
    const callsBefore = invoke.mock.callCount();
    branch(['finish', ...finishArgs, ...flags]);
    assert.equal(invoke.mock.callCount(), callsBefore + 1);
    const [asset, args, { env }] = invoke.mock.calls.at(-1).arguments;
    assert.equal(asset, 'branchFinish');
    assert.deepEqual(args, [...finishArgs, ...expectedFlags]);
    assert.equal(env.GUARDEX_FINISH_GATE_DONE, '0');
    assert.equal(env.GUARDEX_FINISH_REVIEWED_HEAD, '');
    assert.equal(env.GUARDEX_FINISH_REVIEWED_BASE, '');
  };

  finish([]);
  const unrelatedJob = 'jobs:\n  unrelated:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n';
  for (const trigger of [
    'on: [pull_request]\n',
    'on:\n  pull_request:\n    branches: [other-base]\n    types: [closed]\n',
    'on: push # pull_request\n',
    'on:\n  pull_request: {}\n',
    '"on": pull_request\n'
  ]) {
    fs.writeFileSync(workflowFile, trigger + unrelatedJob);
    finish([]);
    finish(['--allow-no-checks'], []);
  }
  finish(['--no-preflight']);
  finish(['--preflight']);
});
