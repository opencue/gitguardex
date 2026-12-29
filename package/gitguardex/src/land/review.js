'use strict';

// The independent review of `gx land`: the diff of a commit against its base, before a pull request
// exists. A process of its own, because the provider call blocks and the checks run beside it.
//   node review.js <file with {repoRoot, diff, provider, out}>

const fs = require('node:fs');
const { evaluateReviewGate, runProviderReview, runBugHunter } = require('../review/pull-request');
const { splitDiffForReview } = require('../review/review-batches');

const MAX_BATCH_CHARS = 180_000;

/** Every file is reviewed, or the review fails: a cut diff is never called clean. */
function reviewDiff({ repoRoot, diff, provider, bugHunter }, review = runProviderReview, hunt = runBugHunter) {
  const batches =
    diff.length > MAX_BATCH_CHARS ? splitDiffForReview(diff, MAX_BATCH_CHARS) : [diff];
  if (!batches)
    throw new Error(
      `one file changes more than ${MAX_BATCH_CHARS} characters; leave generated files out with git config --add guardex.landReviewSkip "<path>"`
    );
  const findings = batches.flatMap((batch) => review(provider, batch, repoRoot));
  const clean = evaluateReviewGate(findings).clean;
  if (!bugHunter || !clean) return { findings, clean };
  for (const batch of batches) {
    const result = hunt(provider, batch, repoRoot);
    if (result.status !== 'clean')
      return { findings: findings.concat(result.findings), clean: false, hunter: result.status };
  }
  return { findings, clean, hunter: 'clean' };
}

if (require.main === module) {
  const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  fs.writeFileSync(job.out, JSON.stringify(reviewDiff(job)));
}

module.exports = { MAX_BATCH_CHARS, reviewDiff };
