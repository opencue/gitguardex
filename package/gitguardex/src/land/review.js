'use strict';

// One blocking pass over the shared input: node review.js <job> review|hunter <output>

const fs = require('node:fs');
const { evaluateReviewGate, runProviderReview, runBugHunter, huntBatches, resolveReviewTimeoutMs } = require('../review/pull-request');
const { splitDiffForReview } = require('../review/review-batches');

const MAX_BATCH_CHARS = 180_000;

/** Every file is reviewed, or the review fails: a cut diff is never called clean. */
function batchesFor(diff) {
  const batches =
    diff.length > MAX_BATCH_CHARS ? splitDiffForReview(diff, MAX_BATCH_CHARS) : [diff];
  if (!batches)
    throw new Error(
      `one file changes more than ${MAX_BATCH_CHARS} characters; leave generated files out with git config --add guardex.landReviewSkip "<path>"`
    );
  return batches;
}

function huntDiff({ provider, repoRoot }, batches, hunt = runBugHunter) {
  const result = huntBatches(batches, undefined, resolveReviewTimeoutMs(), (batch, remaining) =>
    hunt(provider, batch, repoRoot, remaining)
  );
  return { findings: result.findings, clean: result.status === 'clean', hunter: result.status };
}

function reviewDiff(job, review = runProviderReview, hunt = runBugHunter) {
  const batches = batchesFor(job.diff);
  const settings = job.context && { changeContext: { ...job.context, parts: batches.length } };
  const findings = batches.flatMap((batch) =>
    review(job.provider, batch, job.repoRoot, undefined, undefined, settings)
  );
  const clean = evaluateReviewGate(findings).clean;
  if (!job.bugHunter || !clean) return { findings, clean };
  const result = huntDiff(job, batches, hunt);
  return { ...result, findings: findings.concat(result.findings) };
}

function reviewPull(job, review = require('../review/pull-request').runPrReview) {
  const result = review({ ...job.smart, target: job.repoRoot, smart: true, post: true,
    requireCompleteDiff: true, provider: job.provider }, {
    env: { ...process.env, GUARDEX_REVIEW_BUG_HUNTER: job.bugHunter ? '1' : '0' }
  });
  if (!result.posted || result.truncated || !Array.isArray(result.findings) ||
      (job.bugHunter && !['findings','clean'].includes(result.bugHunter?.status)))
    throw new Error('Incomplete smart PR review');
  const verdict = evaluateReviewGate(result.findings, result);
  // blocking already includes required improvements as findings with their label as message.
  return { clean: verdict.clean, findings: verdict.clean ? result.findings : verdict.blocking,
    hunter: result.bugHunter?.status };
}

if (require.main === module) {
  const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const [, , , pass, out] = process.argv;
  const result = pass === 'smart' ? reviewPull(job) : pass === 'hunter' ? huntDiff(job, batchesFor(job.diff)) : reviewDiff(job);
  fs.writeFileSync(out, JSON.stringify(result));
}

module.exports = { MAX_BATCH_CHARS, reviewDiff, reviewPull };
