const { partitionByAnchor } = require('./diff');
const { normalizeReviewValue } = require('../pull-request/value');
const {
  MAX_IMPROVEMENTS_PER_REVIEW,
  normalizeImpactFollowUp
} = require('../pull-request/value-history');

// Paths and labels come from the diff. Track synthetic fragments out of band:
// a heading copied from source must never suppress unrelated suggestions.
const fragments = new WeakMap();

// Prefer whole hunks. Only rewrite the counters where a hunk has to be split.
function splitLargeFile(section, maxChars, chunks, partial) {
  const [header, ...hunks] = section.split(/(?<=\n)(?=@@ -)/);
  if (!hunks.length || header.length > maxChars / 2) return false;
  let chunk = header;
  for (const hunk of hunks) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@([^\n]*)\n/.exec(hunk);
    if (!match) return false;
    if (chunk.length + hunk.length > maxChars && chunk !== header) {
      chunks.push(chunk);
      chunk = header;
    }
    const label = match[5];
    const split = header.length + hunk.length > maxChars;
    const available = maxChars - header.length - 64 - label.length;
    const contextBudget = available >= 256 ? Math.min(1024, Math.floor(available / 4)) : 0;
    let room = available - contextBudget;
    // Bound amplification when metadata is repeated in every request.
    if (split && room < Math.max(40, maxChars / 4)) return false;
    // A zero-count range points *before* the cursor.
    const firstOld = Number(match[1]) + Number(match[2] === '0');
    const firstNew = Number(match[3]) + Number(match[4] === '0');
    let old = firstOld;
    let next = firstNew;
    let removed = 0;
    let added = 0;
    let body = '';
    let context = '';
    let deletionStart = -1;
    let replacement = '';
    let unanchoredDeletion = false;
    function includeDeletion() {
      if (!replacement || body) return true;
      if (context !== replacement) context = replacement + context;
      room = available - Math.max(contextBudget, context.length);
      return room >= Math.max(40, maxChars / 4);
    }
    function flush(offset, advance = true) {
      // Only an adjacent replacement carries the full deletion into an anchored batch.
      if (!added && !replacement) unanchoredDeletion = true;
      let title = label;
      if (offset !== undefined) {
        partial.add(chunks.length);
        title = ' [partial line at ' + offset + ']' + label;
      }
      const left = removed ? old : old - 1;
      const right = added ? next : next - 1;
      const range = '@@ -' + left + ',' + removed + ' +' + right + ',' + added + ' @@';
      chunks.push(header + range + title + context + '\n' + body);
      room = available - contextBudget;
      context = '';
      // The next reviewer sees both sides of the boundary. Keep this excerpt
      // outside the diff body so it creates no competing anchors or edits.
      if (contextBudget) {
        const tail = body.slice(-Math.floor((contextBudget - 32) / 6));
        context = ' [preceding context only: ' + JSON.stringify(tail) + ']';
      }
      if (advance) {
        old += removed;
        next += added;
      }
      removed = 0;
      added = 0;
      body = '';
    }
    // Consume the "no newline" marker together with its source line.
    // diff.suppressBlankEmpty emits a bare newline for an empty context row.
    const rows = /([ +\-][^\n]*|(?=\n))(\n(?:\\ No newline at end of file(?:\n|$))?|$)/y;
    rows.lastIndex = match[0].length;
    while (rows.lastIndex < hunk.length) {
      const row = rows.exec(hunk);
      if (!row) return false;
      const [line, text, suffix] = row;
      const prefix = text[0];
      const left = Number(prefix !== '+');
      const right = Number(prefix !== '-');
      if (split && prefix !== '+') {
        replacement = '';
        if (prefix !== '-') deletionStart = -1;
        else if (deletionStart < 0) deletionStart = row.index;
      } else if (split && deletionStart >= 0) {
        // A trailing excerpt cannot establish what a replacement removed.
        const deletion = hunk.slice(deletionStart, row.index);
        if (body && deletion.length > body.length) flush();
        const tag = contextBudget ? ' [preceding context only: ' : ' [removed: ';
        replacement = tag + JSON.stringify(deletion) + ']';
        deletionStart = -1;
      }
      if (split && body && body.length + line.length > room) flush();
      if (!includeDeletion()) return false;
      if (split && line.length > room) {
        // A minified line may span many requests. Keep one real line number.
        for (let start = 1; start < text.length;) {
          if (start > 1 && !includeDeletion()) return false;
          let end = Math.min(text.length, start + room - suffix.length - 1);
          if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
          body = prefix + text.slice(start, end) + (end === text.length ? suffix : '');
          removed = left;
          added = right;
          flush(start - 1, end === text.length);
          start = end;
        }
      } else {
        if (split) body += line;
        removed += left;
        added += right;
      }
    }
    if (body) flush();
    if (unanchoredDeletion) return false;
    if (old + removed - firstOld !== Number(match[2] ?? 1) ||
        next + added - firstNew !== Number(match[4] ?? 1)) return false;
    if (!split) chunk += hunk;
  }
  if (chunk !== header) chunks.push(chunk);
  return true;
}

// Git adds a prefix to every hunk body line, so only an unprefixed Git header
// starts a new file.
function splitDiffForReview(diff, maxChars) {
  if (!diff.startsWith('diff --git ')) return null;
  const sections = diff.split(/(?<=\n)(?=diff --git )/);
  const chunks = [];
  const partial = new Set();
  fragments.set(chunks, partial);
  let chunk = '';
  for (const section of sections) {
    // Whole hunks can also lack a right-side anchor, even in a small file.
    if (/^@@ -\d+(?:,\d+)? \+\d+,0 @@/m.test(section)) return null;
    if (section.length > maxChars) {
      if (chunk) chunks.push(chunk);
      if (!splitLargeFile(section, maxChars, chunks, partial)) return null;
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
  return chunks.every((part) => part.length <= maxChars) ? chunks : null;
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
    const partial = fragments.get(chunks)?.has(index);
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
