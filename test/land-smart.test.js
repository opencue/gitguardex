const assert = require('node:assert/strict');
const test = require('node:test');
const { parseArgs } = require('../package/gitguardex/src/land');
const { reviewPull } = require('../package/gitguardex/src/land/review');

test('local smart landing opts into repair without changing cloud authorization', () => {
  assert.equal(parseArgs(['--smart']).autofix, true);
  assert.equal(parseArgs(['--smart', '--draft']).smart, true);
  assert.throws(() => parseArgs(['--smart', '--cloud']), /local landing/);
  assert.throws(() => parseArgs(['--smart', '--queue']), /local landing/);
  assert.equal(parseArgs([]).smart, undefined);
});

test('PR review must be complete, published and pinned to the landing revisions', () => {
  const job = {
    smart: { pr: 2, expectedBaseSha: 'base', expectedHeadSha: 'head' },
    diff: 'diff --git a/included.js b/included.js\n',
    provider: 'codex',
    bugHunter: true
  };
  const verified = { posted: true, findings: [], bugHunter: { status: 'clean', findings: [] } };
  const run = (patch) =>
    reviewPull(job, (opts, deps) => {
      assert.equal(deps.landingDiff, undefined);
      assert.equal(opts.expectedHeadSha, 'head');
      assert.equal(opts.expectedBaseSha, 'base');
      assert.ok(opts.post && opts.smart && opts.requireCompleteDiff);
      return { ...verified, ...patch };
    });
  assert.equal(run({}).clean, true);
  const required = run({ pendingImprovements: [{ label: 'Verify boundary' }] });
  assert.equal(required.clean, false);
  assert.deepEqual(required.findings, [
    { improvement: true, severity: 'required', message: 'Verify boundary' }
  ]);
  assert.equal(run({ findings: [{ severity: 'high', message: 'Bad boundary' }] }).clean, false);
  for (const patch of [
    { posted: false },
    { truncated: true },
    { bugHunter: undefined },
    { bugHunter: { status: 'unavailable' } }
  ])
    assert.throws(() => run(patch), /Incomplete/);
});
