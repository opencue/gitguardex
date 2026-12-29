const test = require('node:test');
const assert = require('node:assert/strict');
const { splitGateReviewFlags } = require('../package/gitguardex/src/cli/commands/branch');
const { parseFinishArgs } = require('../package/gitguardex/src/cli/args');

test('explicit --via-pr alone holds the PR on both finish commands', () => {
  const args = ['--base', 'main', '--via-pr', '--branch', 'agent/x'];
  assert.deepEqual(splitGateReviewFlags(args).scriptArgs, [...args, '--no-auto-promote']);
  assert.equal(parseFinishArgs(args).holdPr, true);
  const cancelled = [...args, '--wait-for-merge', '--no-wait-for-merge'];
  assert.ok(splitGateReviewFlags(cancelled).scriptArgs.includes('--no-auto-promote'));
  assert.equal(parseFinishArgs(cancelled).holdPr, true);
  const restored = [...args, '--no-wait-for-merge', '--wait-for-merge'];
  assert.ok(!splitGateReviewFlags(restored).scriptArgs.includes('--no-auto-promote'));
  assert.ok(!parseFinishArgs(restored).holdPr);
  for (const flag of ['--wait-for-merge', '--gate-review', '--fast']) {
    assert.ok(!splitGateReviewFlags([...args, flag]).scriptArgs.includes('--no-auto-promote'));
    assert.ok(!parseFinishArgs([...args, flag]).holdPr);
  }
  assert.ok(!splitGateReviewFlags([...args, '--auto-promote']).scriptArgs.includes('--no-auto-promote'));
  assert.ok(!splitGateReviewFlags([]).scriptArgs.includes('--no-auto-promote'));
});

test('gx branch finish keeps --allow-no-checks for the review gate, not the shell script', () => {
  const parsed = splitGateReviewFlags(['--branch', 'agent/x', '--gate-review', '--allow-no-checks']);
  assert.equal(parsed.allowNoChecks, true);
  assert.equal(parsed.scriptArgs.includes('--allow-no-checks'), false);
  assert.equal(splitGateReviewFlags(['--gate-review']).allowNoChecks, false);
});
