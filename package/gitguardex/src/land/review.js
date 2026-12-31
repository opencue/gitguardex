'use strict';

// One blocking pass over the shared input: node review.js <job> <output>

const fs = require('node:fs');
const { evaluateReviewGate, runProviderReview } = require('../review/pull-request');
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

function reviewDiff(job, review = runProviderReview) {
  const batches = batchesFor(job.diff);
  const settings = job.context && { changeContext: { ...job.context, parts: batches.length } };
  const findings = batches.flatMap((batch) =>
    review(job.provider, batch, job.repoRoot, undefined, undefined, settings)
  );
  return { findings, clean: evaluateReviewGate(findings).clean };
}

if (require.main === module) {
  const [, , job, out] = process.argv;
  fs.writeFileSync(out, JSON.stringify(reviewDiff(JSON.parse(fs.readFileSync(job, 'utf8')))));
}

module.exports = { MAX_BATCH_CHARS, reviewDiff };
