const { partitionByAnchor } = require('./diff');
const { normalizeReviewValue } = require('../pull-request/value');
const {
  MAX_IMPROVEMENTS_PER_REVIEW,
  normalizeImpactFollowUp
} = require('../pull-request/value-history');

// Git adds a prefix to every hunk body line, so only an unprefixed Git header
// starts a new file. Keep entire files together to preserve the original anchors.
function splitDiffForReview(diff, maxChars) {
  if (!diff.startsWith('diff --git ')) return null;
  const sections = diff.split(/(?<=\n)(?=diff --git )/);
  const chunks = [];
  let chunk = '';
  for (const section of sections) {
    if (section.length > maxChars) return null;
    if (chunk.length + section.length > maxChars) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += section;
  }
  chunks.push(chunk);
  return chunks;
}

// Keep one time budget for the complete review, not one full timeout per file
// batch. A failed callback throws before a partial verdict can be returned.
function runReviewBatches(chunks, timeoutMs, review) {
  if (!chunks.length) throw new Error('complete review requires at least one batch');
  const deadline = Date.now() + timeoutMs;
  return chunks.map((diff, index) => {
    const remaining = deadline - Date.now();
    const number = index + 1;
    const total = chunks.length;
    const timeoutError = () =>
      new Error(`complete review timed out in batch ${number}/${total} (no verdict)`);
    if (remaining <= 0) throw timeoutError();
    const result = review(diff, { number, total, timeoutMs: remaining });
    if (Date.now() >= deadline) throw timeoutError();
    if (!Array.isArray(result?.findings)) {
      throw new Error(`complete review batch ${number}/${total} returned no verdict`);
    }
    return result;
  });
}

// Normalize against what each reviewer actually saw. Use the strongest
// evidence for each score, but never cap the merge-blocking findings at a
// per-batch limit when collating them.
function combineReviewBatches(chunks, reviews, previousImpact) {
  if (!chunks.length || chunks.length !== reviews.length) {
    throw new Error('complete review requires a verdict for every diff batch');
  }
  const findings = [];
  const followUp = new Map();
  const conflicted = new Set();
  const drivers = new Map();
  const improvements = new Map();
  const opportunities = new Map();
  for (const [index, diff] of chunks.entries()) {
    const review = reviews[index];
    findings.push(...review.findings);
    const { lineMap } = partitionByAnchor([], diff);
    for (const row of normalizeImpactFollowUp(previousImpact, review.followUp, lineMap)) {
      const current = followUp.get(row.id);
      // Each batch saw only part of the diff. When verified rows disagree, no
      // reviewer saw both pieces of evidence: neither claim stands, and the
      // requirement stays open as unverified.
      if (conflicted.has(row.id)) continue;
      if (!current || current.status === 'unverified') followUp.set(row.id, row);
      else if (row.status !== 'unverified' && row.status !== current.status) {
        followUp.set(row.id, {
          ...current,
          status: 'unverified',
          observation: '',
          evidence: undefined
        });
        conflicted.add(row.id);
      }
    }
    const value = normalizeReviewValue(review.value, lineMap);
    if (!value) continue;
    for (const driver of value.drivers) {
      // Distinct effects stay distinct; the same effect seen twice keeps its strongest evidence.
      const key = `${driver.impact}\u0000${driver.area}\u0000${String(driver.label || '').toLowerCase()}`;
      if (!drivers.has(key) || drivers.get(key).magnitude < driver.magnitude)
        drivers.set(key, driver);
    }
    for (const label of value.improvements) improvements.set(label.toLowerCase(), label);
    for (const item of value.opportunities) opportunities.set(item.idea.toLowerCase(), item);
  }
  // Like an unbatched review, a verdict without a diff-backed driver has no
  // value record at all, so its improvements are not issued and cannot exceed the limit.
  if (drivers.size && improvements.size > MAX_IMPROVEMENTS_PER_REVIEW) {
    throw new Error('complete review exceeds the required improvement record limit; split the PR');
  }
  return {
    findings,
    followUp: [...followUp.values()],
    value: drivers.size
      ? {
          drivers: topDrivers([...drivers.values()]),
          impactScore: strongest([...drivers.values()], 'benefit')?.magnitude ?? null,
          riskScore: strongest([...drivers.values()], 'trade-off')?.magnitude ?? null,
          improvements: [...improvements.values()],
          opportunities: [...opportunities.values()].slice(0, 2)
        }
      : null
  };
}

function strongest(drivers, impact) {
  return drivers
    .filter((driver) => driver.impact === impact)
    .sort((a, b) => b.magnitude - a.magnitude)[0];
}

// A review carries at most three drivers. Keep the strongest benefit and the
// strongest trade-off, then fill the remaining slot by magnitude.
function topDrivers(drivers) {
  const sorted = [...drivers].sort((a, b) => b.magnitude - a.magnitude);
  const picked = [strongest(sorted, 'benefit'), strongest(sorted, 'trade-off')].filter(Boolean);
  for (const driver of sorted) {
    if (picked.length >= 3) break;
    if (!picked.includes(driver)) picked.push(driver);
  }
  return picked.sort((a, b) => b.magnitude - a.magnitude);
}

function combineBugHunterBatches(reviews) {
  if (!reviews.length) throw new Error('BugHunter returned no batch verdicts');
  const findings = reviews.flatMap((review) => review.findings);
  const unavailable = reviews.find((review) => review.status === 'unavailable');
  if (unavailable) return { ...unavailable, findings };
  const partial = reviews.some((review) => !['clean', 'findings'].includes(review.status));
  return { status: partial ? 'partial' : findings.length ? 'findings' : 'clean', findings };
}

module.exports = {
  combineBugHunterBatches,
  combineReviewBatches,
  runReviewBatches,
  splitDiffForReview
};
