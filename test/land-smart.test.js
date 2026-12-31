const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseArgs } = require('../package/gitguardex/src/land');

test('--smart is another name for the bounded --autofix, and never for a cloud handoff', () => {
  assert.deepEqual(parseArgs(['--smart', '--draft']), parseArgs(['--autofix', '--draft']));
  assert.equal(parseArgs(['--smart']).smart, undefined);
  assert.throws(() => parseArgs(['--smart', '--cloud']), /local landing/);
  assert.throws(() => parseArgs(['--smart', '--queue']), /local landing/);
});
