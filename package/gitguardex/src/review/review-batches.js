const { partitionByAnchor } = require('./diff');
const { normalizeReviewValue } = require('../pull-request/value');
const {
  MAX_IMPROVEMENTS_PER_REVIEW,
  normalizeImpactFollowUp
} = require('../pull-request/value-history');

// Prefer whole files. For an oversized file repeat its metadata, then keep
// complete hunks together whenever possible. Never guess where a hunk starts.
function splitLargeFile(section, maxChars) {
  const [header, ...hunks] = section.split(/(?<=\n)(?=@@ -)/);
  if (!hunks.length || header.length >= maxChars) return null;
  const chunks = [];
  let chunk = header;
  for (const hunk of hunks) {
    if (chunk.length + hunk.length > maxChars && chunk !== header) {
      chunks.push(chunk);
      chunk = header;
    }
    if (header.length + hunk.length <= maxChars) {
      chunk += hunk;
      continue;
    }
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@([^\n]*)\n/.exec(hunk);
    if (!match) return null;
    let old = Number(match[1]);
    let next = Number(match[2]);
    let removed = 0;
    let added = 0;
    let body = '';
    const flush = (label = match[3], advance = true) => {
      const range = `@@ -${old},${removed} +${next},${added} @@${label}\n`;
      chunks.push(header + range + body);
      if (advance) {
        old += removed;
        next += added;
      }
      removed = 0;
      added = 0;
      body = '';
    };
    // Reserve room for four counters and a label. A minified line may be
    // larger than the entire prompt. Its fragments share one real line number.
    const room = maxChars - header.length - 64 - match[3].length;
    if (room < 4) return null;
    for (const row of hunk.slice(match[0].length).matchAll(/[^\n]*\n|[^\n]+$/g)) {
      const line = row[0];
      if (body && body.length + line.length > room) flush();
      const prefix = line[0];
      if (!['+', '-', ' ', '\\'].includes(prefix)) return null;
      if (line.length > room) {
        let start = 1;
        while (start < line.length) {
          let end = Math.min(line.length, start + room - 1);
          if (end === line.length - 1 && line.endsWith('\n')) end--;
          if (end < line.length && /[\uD800-\uDBFF]/.test(line[end - 1])) end--;
          body = prefix + line.slice(start, end);
          removed = Number(prefix === '-' || prefix === ' ');
          added = Number(prefix === '+' || prefix === ' ');
          flush(` [partial line at ${start - 1}]${match[3]}`, end === line.length);
          start = end;
        }
      } else {
        body += line;
        if (prefix === '-' || prefix === ' ') removed++;
        if (prefix === '+' || prefix === ' ') added++;
      }
    }
    if (body) flush();
  }
  if (chunk !== header) chunks.push(chunk);
  return chunks.length && chunks.every((part) => part.length <= maxChars) ? chunks : null;
}

// Git adds a prefix to every hunk body line, so only an unprefixed Git header
// starts a new file.
function splitDiffForReview(diff, maxChars) {
  if (!diff.startsWith('diff --git ')) return null;
  const sections = diff.split(/(?<=\n)(?=diff --git )/);
  const chunks = [];
  let chunk = '';
  for (const section of sections) {
    if (section.length > maxChars) {
      const parts = splitLargeFile(section, maxChars);
      if (!parts) return null;
      if (chunk) chunks.push(chunk);
      for (const part of parts) chunks.push(part);
      chunk = '';
      continue;
    }
    if (chunk.length + section.length > maxChars) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += section;
  }
  if (chunk) chunks.push(chunk);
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
    // A replacement for a fragment would overwrite the entire original line.
    const partial = /^@@ .*? @@ \[partial line at /m.test(diff);
    for (const finding of review.findings) {
      findings.push(partial ? { ...finding, suggestion: '' } : finding);
    }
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
  return {
    findings,
    followUp: [...followUp.values()],
    value: drivers.size
      ? {
          drivers: topDrivers([...drivers.values()]),
          impactScore: strongest([...drivers.values()], 'benefit')?.magnitude ?? null,
          riskScore: strongest([...drivers.values()], 'trade-off')?.magnitude ?? null,
          // One review issues at most two; keep the record within its limit in batch order.
          improvements: [...improvements.values()].slice(0, MAX_IMPROVEMENTS_PER_REVIEW),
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
