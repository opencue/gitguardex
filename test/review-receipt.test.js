const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { reviewReceipt } = require('../package/gitguardex/src/finish/review-receipt');

test('a verified receipt is reusable only for the same revision, policy and posted review', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-review-receipt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const revision = {
    prNumber: 42,
    prUrl: 'https://github.com/owner/repo/pull/42',
    baseBranch: 'main',
    head: 'head-1',
    base: 'base-1'
  };
  let posted = { id: 123, commit_id: revision.head, state: 'COMMENTED', body: 'clean review' };
  let remoteLookups = 0;
  const execute = (bin, args) => {
    if (bin === 'git') return { status: 0, stdout: '.git' };
    if (args[0] === 'repo') return { status: 0, stdout: 'owner/repo' };
    assert.deepEqual(args, [
      'api',
      '--paginate',
      'repos/owner/repo/pulls/42/reviews?per_page=100',
      '-q',
      '.[-1] | {id,state,commit_id,body}'
    ]);
    remoteLookups += 1;
    return posted
      ? { status: 0, stdout: JSON.stringify({ id: 90 }) + '\n' + JSON.stringify(posted) }
      : { status: 1 };
  };
  const receipt = (rev = revision, options = {}, env = {}) =>
    reviewReceipt(root, rev, options, execute, env);
  assert.equal(receipt().read(), null);
  const review = {
    provider: 'codex',
    reviewedHeadSha: revision.head,
    reviewId: posted.id,
    reviewBodyHash: createHash('sha256').update(posted.body).digest('hex'),
    findings: [{ severity: 'low' }]
  };
  for (const patch of [
    { provider: 'claude' },
    { truncated: true },
    { degraded: true },
    { pendingImprovements: [{ label: 'Add a regression test' }] }
  ]) {
    receipt().write({ ...review, ...patch });
    assert.equal(receipt().read(), null);
  }
  receipt().write(review);
  assert.deepEqual(receipt().read(), { id: 123, count: 1 });
  assert.equal(receipt({ ...revision, head: 'head-2' }).read(), null);
  assert.equal(receipt({ ...revision, base: 'base-2' }).read(), null);
  assert.equal(receipt(revision, { reviewModel: 'different' }).read(), null);
  assert.equal(receipt(revision, {}, { GUARDEX_REVIEW_COMPACT_DIFF: '1' }).read(), null);
  assert.equal(remoteLookups, 1, 'incompatible receipts need no remote lookup');

  const receipts = path.join(root, '.git', 'guardex', 'review-receipts');
  const file = path.join(receipts, fs.readdirSync(receipts)[0]);
  const { policy, ...legacy } = JSON.parse(fs.readFileSync(file));
  assert.ok(policy);
  fs.writeFileSync(file, JSON.stringify(legacy));
  assert.equal(receipt().read(), null, 'legacy same-head receipts cannot skip the new gate');
  receipt().write(review);

  fs.mkdirSync(path.join(root, '.abide'));
  fs.writeFileSync(path.join(root, '.abide/rubric.json'), '{}');
  assert.equal(receipt(), null, 'active rules require a fresh review');
  assert.equal(receipt(revision, { gateAbide: false }).read(), null);
  fs.rmSync(path.join(root, '.abide'), { recursive: true });

  posted = { ...posted, state: 'DISMISSED' };
  assert.equal(receipt().read(), null);
  posted = { ...posted, state: 'COMMENTED', id: 124 };
  assert.equal(receipt().read(), null, 'a newer review invalidates the saved verdict');
  posted = { ...posted, id: 123, body: 'altered review' };
  assert.equal(receipt().read(), null);
  posted = null;
  assert.equal(receipt().read(), null);
});
