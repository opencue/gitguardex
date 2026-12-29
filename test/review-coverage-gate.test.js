const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { runReviewGate } = require('../package/gitguardex/src/finish/review-gate');
const {
  evaluateReviewGate,
  runPrReview
} = require('../package/gitguardex/src/review/pull-request');
const {
  combineBugHunterBatches,
  combineReviewBatches,
  runReviewBatches,
  splitDiffForReview
} = require('../package/gitguardex/src/review/review-batches');

const fileDiff = (name, body) =>
  `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-old\n+${body}\n`;

test('complete review batches preserve file boundaries, order and every byte', () => {
  const first = fileDiff('first.js', 'a'.repeat(100));
  const second = fileDiff('second.js', 'diff --git a/not-a-boundary b/not-a-boundary');
  const third = fileDiff('last.js', 'ƒ'.repeat(100));
  const diff = first + second + third;
  const budget = first.length + second.length;
  assert.deepEqual(splitDiffForReview(diff, budget), [first + second, third]);
  assert.equal(splitDiffForReview(diff, budget).join(''), diff);
});

test('a minified line keeps every character, its path and its anchor, without a partial replacement', () => {
  const valid = fileDiff('first.js', 'ok');
  const body = 'a😀'.repeat(540_000) + 'last';
  const oversized = fileDiff('last.js', body);
  const chunks = splitDiffForReview(valid + oversized, 180_000);
  assert.equal(chunks[0], valid);
  assert.match(chunks[1], /@@ -1,1 \+0,0 @@ \[LEFT only\]\n-old\n$/);
  assert.ok(chunks.length > 8);
  for (const part of chunks.slice(2)) {
    assert.ok(part.length <= 180_000);
    assert.match(part, /^diff --git a\/last.js b\/last.js/);
    assert.match(part, /@@ -1,0 \+1,1 @@ \[partial line at \d+\] \[preceding context only: .*\]\n\+/);
    assert.equal(Buffer.from(part).toString(), part);
  }
  const data = chunks.slice(2).map((part) => part.slice(part.lastIndexOf('\n+') + 2));
  assert.ok(chunks[2].includes(JSON.stringify('-old\n')));
  assert.ok(chunks[3].includes(data[0].slice(-30)));
  assert.equal(data.join(''), body + '\n');
  const reviews = chunks.map(() => ({ findings: [] }));
  reviews.at(-1).findings.push({ path: 'last.js', line: 1, severity: 'high', suggestion: 'part' });
  reviews.at(-2).findings.push({ ...reviews.at(-1).findings[0] });
  const { findings } = combineReviewBatches(chunks, reviews, []);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].suggestion, '');
  assert.equal(evaluateReviewGate(findings).clean, false);
});

test('copied fragments and adjoining context cannot supply edits outside a whole reviewed range', () => {
  const diff = fileDiff('app.js', 'x'.repeat(300) + '\n+next').replace('@@ -1 +1 @@', '@@ -1 +1,2 @@');
  const chunks = splitDiffForReview(diff, 200);
  const reviews = chunks.map(() => ({ findings: [] }));
  const edit = { path: 'app.js', line: 1, side: 'RIGHT', suggestion: 'replace' };
  reviews[1].findings.push(edit);
  reviews.at(-1).findings.push(edit, { ...edit, line: 2, startLine: 1 }, { ...edit, line: 2 });
  const { findings } = combineReviewBatches([...chunks], reviews, []);
  assert.deepEqual(findings.map((item) => item.suggestion), ['', '', '', 'replace']);
  const copy = splitDiffForReview(chunks[1], 500);
  assert.equal(combineReviewBatches(copy, [reviews[1]], []).findings[0].suggestion, '');
});

test('only contiguous replacements cancel an old coordinate across batches', () => {
  const header = 'diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n';
  const chunks = splitDiffForReview(header + '@@ -1 +1 @@\n-' + 'a'.repeat(220) + '\n+new\n', 200);
  const edit = { path: 'app.js', line: 1, suggestion: 'edit' };
  const reports = chunks.map(() => ({ findings: [] }));
  reports[0].findings.push(edit);
  reports.at(-1).findings.push(edit);
  assert.deepEqual(combineReviewBatches(chunks, reports, []).findings
    .map(({ line, suggestion }) => [line, suggestion]), [[0, ''], [1, 'edit']]);
  const kept = splitDiffForReview(header + '@@ -1,2 +1 @@\n-old\n ' + 'x'.repeat(300) + '\n', 200);
  const reviews = kept.map(() => ({ findings: [] }));
  reviews.at(-1).findings.push(edit);
  assert.equal(combineReviewBatches(kept, reviews, []).findings[0].line, 0);
});

test('fragment protection and deduplication are local to the reported range', () => {
  const parts = splitDiffForReview(fileDiff('app.js', 'a'.repeat(300)), 200);
  const same = { path: 'app.js', line: 1, suggestion: 'edit' };
  const other = { ...same, path: 'other.js' };
  const group = fileDiff('other.js', 'whole') + parts.at(-1);
  const combined = combineReviewBatches([group], [{ findings: [same, other] }], []);
  assert.deepEqual(combined.findings.map((item) => item.suggestion), ['', 'edit']);
  const reports = parts.map(() => ({ findings: [] }));
  reports[0].findings.push(same);
  reports[1].findings.push(same);
  reports[2].findings.push(same);
  assert.deepEqual(combineReviewBatches(parts, reports, []).findings.map((item) => item.line), [0, 1]);
});

test('replacement batches retain the entire deletion even beyond the trailing excerpt', () => {
  const deletion = '-if (!allowed) return;\n-' + 'x'.repeat(2_000) + '\n';
  const diff = fileDiff('app.js', 'y'.repeat(360_000))
    .replace('@@ -1 +1 @@\n-old\n', '@@ -1,2 +1 @@\n' + deletion);
  const chunks = splitDiffForReview(diff, 180_000);
  assert.ok(chunks.length > 2);
  for (const part of chunks.slice(1)) {
    assert.ok(part.length <= 180_000);
    assert.ok(part.includes(JSON.stringify(deletion)));
    assert.match(part, /@@ -2,0 \+1,1 @@/);
  }
});

test('a trailing context row or deletion cannot clear a pending replacement excerpt', () => {
  const header = 'diff --git a/app.js b/app.js\n@@ -1,2 +1,2 @@\n';
  for (const tail of [' kept\n', '-before\n+after\n']) {
    const diff = header + '-guard();' + 'x'.repeat(2000) + '\n+replacement\n' + tail;
    const parts = splitDiffForReview(diff, 1024);
    const replacement = parts.find((part) => part.includes('\n+replacement\n'));
    assert.ok(replacement.includes('[removed start: "-guard();'));
  }
});

test('large coordinates and offsets fit the budget for an oversized deletion', () => {
  const header = 'diff --git a/a b/a\n@@ -12345678 +12345677,0 @@\n';
  const parts = splitDiffForReview(header + '-' + 'x'.repeat(10000) + '\n', 200);
  assert.ok(parts.length > 10 && parts.every((chunk) => chunk.length <= 200));
});

test('a surviving LEFT context line is not a deletion', () => {
  const diff = 'diff --git a/a b/a\n@@ -1 +1,2 @@\n+added\n same\n';
  const findings = [{ path: 'a', side: 'LEFT', line: 1, message: 'context', suggestion: 'edit' }];
  const [context] = combineReviewBatches([diff], [{ findings }], []).findings;
  assert.deepEqual([context.side, context.line, context.message, context.suggestion], ['RIGHT', 2, 'context', '']);
});

test('repeated LEFT context fragments deduplicate after translation', () => {
  const chunks = splitDiffForReview('diff --git a/a b/a\n@@ -1 +1,2 @@\n+added\n ' + 'x'.repeat(500) + '\n', 200);
  const context = { path: 'a', side: 'LEFT', line: 1, message: 'context', suggestion: 'edit' };
  const reviews = chunks.map(() => ({ findings: [context] }));
  reviews[0].findings = [];
  reviews.at(-1).findings.push({ ...context, message: 'distinct' });
  assert.ok(chunks.length > 2);
  assert.deepEqual(combineReviewBatches(chunks, reviews, []).findings
    .map(({ side, line, message, suggestion }) => [side, line, message, suggestion]),
    [['RIGHT', 2, 'context', ''], ['RIGHT', 2, 'distinct', '']]);
});

test('only a removed LEFT endpoint is labelled as deleted', () => {
  const diff = 'diff --git a/a b/a\n@@ -1,3 +1,2 @@\n first\n-old\n last\n';
  const findings = [3, 2].map((line) =>
    ({ path: 'a', side: 'LEFT', startLine: 1, line, message: 'range', suggestion: 'edit' }));
  assert.deepEqual(combineReviewBatches([diff], [{ findings }], []).findings
    .map(({ startLine, line, message, suggestion }) => [startLine, line, message, suggestion]),
    [[1, 2, 'range', ''], [0, 0, 'Deleted line 2: range', '']]);
});

test('large deletions are reviewed on the left, never attached as right-side suggestions', () => {
  const deletion = '-' + 'x'.repeat(180_000) + '\n';
  const header = 'diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n';
  const chunks = splitDiffForReview(header + '@@ -1 +0,0 @@\n' + deletion, 180_000);
  assert.ok(chunks.every((part) => part.includes('[LEFT only]')));
  const reviews = chunks.map(() => ({ findings: [] }));
  reviews[0].findings.push({ path: 'app.js', line: 1, severity: 'high', message: 'Guard removed' });
  reviews.at(-1).findings.push({ ...reviews[0].findings[0] });
  const { findings } = combineReviewBatches(chunks, reviews, []);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 0);
  assert.equal(evaluateReviewGate(findings).clean, false);
  const removed = header + '@@ -1 +0,0 @@\n-guard();\n';
  const mixed = splitDiffForReview(removed + fileDiff('other.js', 'a'.repeat(100)), 200);
  assert.equal(mixed[0], removed);
  const reports = mixed.map(() => ({ findings: [] }));
  reports[0].findings.push({ path: 'app.js', line: 1, severity: 'high', suggestion: 'edit' });
  const [left] = combineReviewBatches(mixed, reports, []).findings;
  assert.equal(left.line, 0);
  assert.equal(left.suggestion, '');
});

test('small deletions pack together without suppressing adjacent suggestions', () => {
  const header = 'diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n';
  const removed = Array.from({ length: 100 }, (_, i) =>
    `diff --git a/${i} b/${i}\n--- a/${i}\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n`).join('');
  const app = header + '@@ -1 +0,0 @@\n-guard();\n@@ -5 +4 @@\n-old\n+new\n';
  const diff = removed + app + fileDiff('other.js', 'ok');
  const chunks = splitDiffForReview(diff, diff.length);
  assert.deepEqual(chunks, [diff]);
  const findings = [['0', 1], ['app.js', 1], ['app.js', 4], ['other.js', 1]]
    .map(([path, line]) => ({ path, line, suggestion: 'edit' }));
  assert.deepEqual(combineReviewBatches(chunks, [{ findings }], []).findings
    .map(({ line, suggestion }) => [line, suggestion]), [[0, ''], [0, ''], [4, 'edit'], [1, 'edit']]);
  const hunks = Array.from({ length: 20 }, (_, i) => `@@ -${2 * i + 1} +${i},0 @@\n-old\n`).join('');
  const packed = splitDiffForReview(header + hunks, 200);
  assert.ok(packed.length < 5);
  assert.equal(packed.map((part) => part.slice(header.length)).join(''), hunks);
});

test('both sides of a minified search index replacement reach the reviewer intact', () => {
  const old = 'before' + 'x'.repeat(810_000);
  const next = 'after' + 'y'.repeat(830_000);
  const chunks = splitDiffForReview(fileDiff('search.json', next).replace('-old', '-' + old), 180_000);
  assert.ok(chunks.every((part) => part.length <= 180_000));
  const bodies = chunks.map((part) => part.slice(part.indexOf('\n', part.indexOf('@@')) + 1));
  const side = (prefix) => bodies.filter((line) => line[0] === prefix).map((line) => line.slice(1)).join('');
  assert.equal(side('-'), old + '\n');
  assert.equal(side('+'), next + '\n');
  assert.match(chunks.at(-1), /\[line start: "after/);
  assert.match(chunks.at(-1), /\[removed start: "-before/);
});

test('land and BugHunter review the same whole replacement, including the final fragment', () => {
  const { reviewDiff } = require('../package/gitguardex/src/land/review');
  const diff = fileDiff('search.json', 'y'.repeat(780_000) + 'TAIL').replace('-old', '-' + 'x'.repeat(740_000));
  const seen = [];
  const hunted = [];
  const result = reviewDiff(
    { diff, provider: 'codex', bugHunter: true },
    (_provider, part) => { seen.push(part); return []; },
    (_provider, part) => {
      hunted.push(part);
      if (part.includes('TAIL')) {
        return { status: 'findings', findings: [{ severity: 'high', message: 'tail hazard' }] };
      }
      return { status: 'clean', findings: [] };
    }
  );
  assert.ok(seen.length > 8);
  assert.deepEqual(hunted, seen);
  assert.equal(result.clean, false);
  assert.equal(result.findings.at(-1).message, 'tail hazard');
});

test('unsplit hunks protect deletions on either side of an unrelated insertion', () => {
  const header = 'diff --git a/app.js b/app.js\n@@ -1,4 +1,4 @@\n';
  for (const [body, deleted] of [
    ['-guard();\n context\n+added();\n', 1],
    ['+added();\n context\n-guard();\n', 2],
    ['-guard();\n\n+added();\n', 1],
    ['+added();\n\n-guard();\n', 2]
  ]) {
    const diff = header + body + ' unchanged\n-old\n+new\n';
    const findings = [deleted, 4].map((line) => ({ path: 'app.js', line, suggestion: 'edit' }));
    assert.deepEqual(combineReviewBatches([diff], [{ findings }], []).findings
      .map(({ line, suggestion }) => [line, suggestion]), [[0, ''], [4, 'edit']]);
  }
});

test('an ambiguous range cannot edit through an interior deleted coordinate', () => {
  const diff = 'diff --git a/app.js b/app.js\n@@ -1,4 +1,3 @@\n first\n-guard();\n second\n third\n';
  const findings = [[1, undefined], [2, undefined], [1, 'RIGHT']].map(([startLine, side]) =>
    ({ path: 'app.js', startLine, line: 3, side, message: 'range', suggestion: 'edit' }));
  assert.deepEqual(combineReviewBatches([diff], [{ findings }], []).findings
    .map(({ startLine, line, message, suggestion }) => [startLine, line, message, suggestion]),
    [[0, 0, 'Deleted line 2: range', ''], [0, 0, 'Deleted line 2: range', ''], [1, 3, 'range', 'edit']]);
});

test('a later deletion protects earlier ambiguous suggestions but not explicit RIGHT edits', () => {
  const header = 'diff --git a/app.js b/app.js\n';
  const chunks = [header + '@@ -0,0 +1 @@\n+new\n', header + '@@ -1 +1,0 @@\n-old\n'];
  const findings = [undefined, 'RIGHT'].map((side) => ({ path: 'app.js', side, line: 1, suggestion: 'edit' }));
  assert.deepEqual(combineReviewBatches(chunks, [{ findings }, { findings: [] }], []).findings
    .map(({ line, suggestion }) => [line, suggestion]), [[0, ''], [1, 'edit']]);
});

test('consecutive coordinates from separate hunks are not a single replacement range', () => {
  const diff = 'diff --git a/app.js b/app.js\n@@ -1 +1 @@\n one\n@@ -3 +2 @@\n two\n';
  const findings = [{ path: 'app.js', line: 2, startLine: 1, side: 'RIGHT', suggestion: 'edit' }];
  assert.equal(combineReviewBatches([diff], [{ findings }], []).findings[0].suggestion, '');
});

test('RIGHT ranges crossing hunks or batches keep their coordinates despite old removals', () => {
  const header = 'diff --git a/a b/a\n';
  const first = '@@ -1,2 +1 @@\n first\n-old\n';
  const last = '@@ -5 +4 @@\n last\n';
  const range = { path: 'a', side: 'RIGHT', startLine: 1, line: 4, message: 'range', suggestion: 'edit' };
  for (const chunks of [[header + first + last], [header + first, header + last]]) {
    const reviews = chunks.map(() => ({ findings: [] }));
    reviews.at(-1).findings.push(range);
    assert.deepEqual(combineReviewBatches(chunks, reviews, []).findings, [{ ...range, suggestion: '' }]);
  }
});

test('a shorter replacement cannot redirect a deletion onto surviving context', () => {
  const diff = 'diff --git a/app.js b/app.js\n@@ -1,3 +1,2 @@\n-first\n-second\n+new\n kept\n';
  const findings = [[2], [1, 'LEFT'], [1, 'RIGHT'], [2, 'RIGHT'], [1]]
    .map(([line, side]) => ({ path: 'app.js', line, side, suggestion: 'edit' }));
  assert.deepEqual(combineReviewBatches([diff], [{ findings }], []).findings
    .map(({ line, suggestion }) => [line, suggestion]),
    [[0, ''], [0, ''], [1, 'edit'], [2, 'edit'], [1, 'edit']]);
});

test('a split deletion needs context in its own batch when an unchanged row breaks the replacement', () => {
  const header = 'diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n@@ -1,2 +1,2 @@\n';
  const addition = '+' + 'a'.repeat(300) + '\n';
  const separated = splitDiffForReview(header + '-guard();\n ' + 'x'.repeat(80) + '\n' + addition, 200);
  assert.match(separated[0], /\[LEFT only\]\n-guard/);
  const chunks = splitDiffForReview(header + '-guard();\n context\n' + addition, 200);
  assert.match(chunks[0], /@@ -1,2 \+1,1 @@\n-guard\(\);\n context\n$/);
  for (const parts of [chunks, splitDiffForReview(chunks[0], 200)]) {
    const reviews = parts.map(() => ({ findings: [] }));
    reviews[0].findings.push({ path: 'app.js', line: 1, startLine: 1, suggestion: 'edit' });
    const [finding] = combineReviewBatches(parts, reviews, []).findings;
    assert.deepEqual([finding.line, finding.startLine, finding.suggestion], [0, 0, '']);
  }
});

test('split hunks retain old and new counters, context, literal headers and later hunks', () => {
  const first = fileDiff('app.js', 'first').replace('@@ -1 +1 @@', '@@ -4,2 +9,4 @@');
  const diff = first + ' context\n+++ b/literal\n+' + 'a'.repeat(350) + '\n@@ -21 +42 @@\n-a\n+b\n';
  const chunks = splitDiffForReview(diff, 200);
  assert.match(chunks[0], /@@ -4,2 \+9,3 @@\n-old\n\+first\n context\n\+\+\+ b\/literal/);
  assert.ok(chunks.slice(1, -1).every((part) => part.includes('@@ -5,0 +12,1 @@')));
  assert.match(chunks.at(-1), /@@ -21 \+42 @@\n-a\n\+b\n$/);
});

test('a complete review will not guess missing file or hunk headers', () => {
  const valid = fileDiff('first.js', 'ok');
  assert.equal(splitDiffForReview('diff --git a/a b/a\n+' + 'a'.repeat(300), 200), null);
  assert.equal(splitDiffForReview('partial diff\n' + valid, 200), null);
  assert.equal(splitDiffForReview(valid + '@@ -oops\n+more\n'.repeat(30), 200), null);
  const large = fileDiff('a', 'x'.repeat(300));
  for (const prefix of ['-old\n+new\n', '@@ broken @@\n context\n', '+++ b/literal\n', '\n']) {
    assert.equal(splitDiffForReview(large.replace('@@ -1', prefix + '@@ -1'), 200), null);
  }
  assert.ok(splitDiffForReview(large.replace('--- a/a', 'index abc..def 100644\n--- a/a'), 200));
  const amplified = fileDiff('a', 'x'.repeat(300)).replace(' @@', ' @@' + 'x'.repeat(90));
  assert.equal(splitDiffForReview(amplified, 200), null);
});

test('a bare unchanged blank line advances both cursors', () => {
  const diff = fileDiff('app.js', 'a'.repeat(300)).replace('@@ -1 +1 @@\n', '@@ -1,2 +1,2 @@\n\n');
  const chunks = splitDiffForReview(diff, 200);
  assert.match(chunks[0], /@@ -1,2 \+1,1 @@\n\n-old\n$/);
  assert.match(chunks[1], /@@ -2,0 \+2,1 @@/);
});

test('a no-newline marker stays on the last fragment and labels cannot spoof partial lines', () => {
  const marker = '\\ No newline at end of file\n';
  const file = fileDiff('big', 'x'.repeat(400)) + marker;
  const spoof = fileDiff('small', 'ok').replace(' @@', ' @@ [partial line at 0]');
  const chunks = splitDiffForReview(spoof + file, 200);
  assert.match(chunks.at(-1), /\n\+x+\n\\ No newline at end of file\n$/);
  const reviews = chunks.map(() => ({ findings: [] }));
  reviews[0].findings.push({ path: 'small', line: 1, suggestion: 'kept' });
  assert.equal(combineReviewBatches(chunks, reviews, []).findings[0].suggestion, 'kept');
});

test('batch execution returns every verdict, including findings from the last batch', () => {
  const first = fileDiff('first.js', 'known body');
  const last = fileDiff('last.js', 'unreviewed tail');
  const blockingFinding = { path: 'last.js', line: 1, severity: 'high' };
  const visited = [];
  const reviews = runReviewBatches([first, last], 1_000, (diff, batch) => {
    visited.push(diff);
    assert.deepEqual([batch.number, batch.total], [visited.length, 2]);
    return { findings: diff === last ? [blockingFinding] : [] };
  });
  assert.deepEqual(visited, [first, last]);
  assert.deepEqual(
    reviews.flatMap(({ findings }) => findings),
    [blockingFinding]
  );
});

test('batch execution never returns a partial set when the next review fails', () => {
  const chunks = ['batch one', 'batch two', 'batch three'];
  const visited = [];
  assert.throws(
    () =>
      runReviewBatches(chunks, 1_000, (diff) => {
        visited.push(diff);
        if (diff === chunks[1]) throw new Error('provider returned no output');
        return { findings: [] };
      }),
    /provider returned no output/
  );
  assert.deepEqual(visited, chunks.slice(0, 2));
  assert.throws(
    () =>
      runReviewBatches(chunks, 1_000, (diff) =>
        diff === chunks[0] ? { findings: [] } : undefined
      ),
    /batch 2\/3 returned no verdict/
  );
});

test('batch execution stops when the shared deadline expires', (t) => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  assert.throws(
    () =>
      runReviewBatches(['first', 'last'], 100, (_diff, batch) => {
        assert.equal(batch.timeoutMs, batch.number === 1 ? 100 : 40);
        now += 60;
        return { findings: [] };
      }),
    /timed out in batch 2\/2/
  );
});

test('collating complete batches preserves late blockers, improvements and scoped evidence', () => {
  const chunks = ['one.js', 'two.js', 'last.js'].map((name) => fileDiff(name, 'change'));
  const prior = [{ id: 'existing', label: 'Keep an existing check' }];
  const evidence = (path) => ({ path, line: 1 });
  const benefit = (path, magnitude) => ({
    area: 'product',
    impact: 'benefit',
    magnitude,
    reason: 'Supports users',
    evidence: evidence(path)
  });
  const high = { ...evidence('last.js'), message: 'A failing path', severity: 'high' };
  const reviews = [
    {
      findings: [],
      value: { drivers: [benefit('one.js', 50)], improvements: ['Add a setup test'] },
      followUp: [
        { id: 'existing', status: 'addressed', observation: 'Added', evidence: evidence('one.js') }
      ]
    },
    {
      findings: [],
      value: { drivers: [benefit('last.js', 99)], improvements: ['No valid evidence'] }
    },
    {
      findings: [high],
      value: { drivers: [benefit('last.js', 60)], improvements: ['Add a teardown test'] },
      followUp: [
        {
          id: 'existing',
          status: 'still-applies',
          observation: 'Another path omits it',
          evidence: evidence('last.js')
        }
      ]
    }
  ];
  assert.throws(() => combineReviewBatches(chunks, reviews.slice(0, 2), prior), /every diff batch/);
  const combined = combineReviewBatches(chunks, reviews, prior);
  assert.deepEqual(combined.findings, [high]);
  assert.deepEqual(combined.value.improvements, ['Add a setup test', 'Add a teardown test']);
  assert.equal(combined.value.impactScore, 60);
  // Batches that disagree leave the requirement open, with no claim either way.
  assert.equal(combined.followUp[0].status, 'unverified');
  assert.equal(combined.followUp[0].evidence, undefined);
  assert.equal(evaluateReviewGate(combined.findings).clean, false);
});

test('a large batched review keeps its improvement record within the per-review limit', () => {
  const chunks = Array.from({ length: 9 }, (_, i) => fileDiff(`batch-${i}.js`, 'changed'));
  const reviews = chunks.map((_, i) => ({
    findings: [],
    value: {
      drivers: [
        {
          area: 'product',
          impact: 'benefit',
          magnitude: 30,
          reason: 'Useful change',
          evidence: { path: `batch-${i}.js`, line: 1 }
        }
      ],
      improvements: [`Test startup ${i}`, `Test shutdown ${i}`]
    }
  }));
  const { value } = combineReviewBatches(chunks, reviews, []);
  assert.equal(value.improvements.length, 16);
  assert.deepEqual(value.improvements.slice(0, 2), ['Test startup 0', 'Test shutdown 0']);
});

test('a late BugHunter finding or an unavailable batch never becomes clean', () => {
  const finding = { path: 'last.js', line: 1, severity: 'low', message: 'Wrong behavior' };
  const clean = { status: 'clean', findings: [] };
  const withFinding = { status: 'findings', findings: [finding] };
  const partial = { status: 'partial', findings: [] };
  const unavailable = { status: 'unavailable', reason: 'provider timed out', findings: [] };
  assert.deepEqual(combineBugHunterBatches([clean, clean]), clean);
  assert.deepEqual(combineBugHunterBatches([clean, withFinding]), withFinding);
  assert.deepEqual(combineBugHunterBatches([clean, partial]), partial);
  const failed = combineBugHunterBatches([withFinding, unavailable]);
  assert.deepEqual(failed, { ...unavailable, findings: [finding] });
  assert.equal(evaluateReviewGate([], { bugHunter: failed }).clean, false);
});

function completePrFixture({ finishLast, moveBase = false }) {
  const head = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  const chunks = [
    fileDiff('first.js', 'a'.repeat(115_000)),
    fileDiff('last.js', 'b'.repeat(115_000))
  ];
  const seen = [];
  const posts = [];
  const run = () =>
    runPrReview(
      {
        pr: 42,
        expectedHeadSha: head,
        expectedBaseSha: base,
        post: true,
        requireCompleteDiff: true,
        prLens: false,
        abide: false,
        provider: 'claude'
      },
      {
        env: {},
        run(_cmd, args, settings) {
          if (settings?.input) {
            const promptDiff = settings.input.split('\nPR diff:\n')[1];
            assert.ok(chunks.includes(promptDiff), 'provider receives an exact whole-file batch');
            seen.push(promptDiff);
            const payload = promptDiff === chunks[0] ? { findings: [] } : finishLast();
            return { status: 0, stdout: JSON.stringify(payload) };
          }
          if (args[1] === 'diff') return { status: 0, stdout: chunks.join('') };
          if (args[0] === 'pr' && args[1] === 'view') {
            const baseRefOid = moveBase && seen.length === 2 ? 'c'.repeat(40) : base;
            const stdout = args.includes('baseRefOid,headRefOid')
              ? JSON.stringify({ baseRefOid, headRefOid: head })
              : head;
            return { status: 0, stdout };
          }
          if (args[0] === 'auth') return { status: 0 };
          if (args[0] === 'repo') return { status: 0, stdout: 'fixture/repo' };
          if (args.includes('--paginate')) return { status: 0, stdout: '' };
          if (args[0] === 'api' && args.includes('--input')) {
            assert.deepEqual(seen, chunks, 'no batch can be skipped or posted early');
            posts.push(JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1], 'utf8')));
            return { status: 0, stdout: '{}' };
          }
          assert.fail(`unexpected invocation: ${args.slice(0, 3).join(' ')}`);
        }
      }
    );
  return { run, head, seen, posts };
}

test('gated PR review posts one exact-head verdict including a high finding from the last batch', () => {
  const finding = {
    path: 'last.js',
    line: 1,
    severity: 'high',
    message: 'A regression in the tail'
  };
  const { run, head, posts } = completePrFixture({ finishLast: () => ({ findings: [finding] }) });
  const result = run();
  assert.equal(result.posted, true);
  assert.equal(result.truncated, false);
  assert.equal(evaluateReviewGate(result.findings).clean, false);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].commit_id, head);
  assert.equal(posts[0].comments[0].path, finding.path);
});

test('gated PR review posts no review if a batch has no verdict or the base moves', () => {
  const invalid = completePrFixture({ finishLast: () => ({}) });
  assert.throws(invalid.run, /findings|no verdict/i);
  assert.ok(invalid.seen.length >= 2);
  assert.deepEqual(invalid.posts, []);

  const stale = completePrFixture({ finishLast: () => ({ findings: [] }), moveBase: true });
  assert.throws(stale.run, /changed before posting/i);
  assert.equal(stale.seen.length, 2);
  assert.deepEqual(stale.posts, []);
});

test('the merge gate rejects an oversized diff before launching the provider or waiting for CI', () => {
  const calls = [];
  const deps = {
    openPullRequest: () => ({ pr: { number: 42, headRefOid: 'head-sha', baseRefName: 'main' } }),
    readHeadSha: () => 'head-sha',
    readBaseSha: () => 'base-sha',
    runPrReview: (options) =>
      runPrReview(
        { ...options, prLens: false },
        {
          run(_cmd, [group, command]) {
            calls.push([group, command]);
            if (group === 'pr' && command === 'view') return { status: 0, stdout: 'head-sha' };
            if (group === 'pr' && command === 'diff')
              return { status: 0, stdout: 'x'.repeat(220_001) };
            assert.fail('the provider must not run on an incomplete diff');
          }
        }
      ),
    markPullRequestReady: () => assert.fail('the partial review must not promote the PR'),
    waitForGreenCi: () => assert.fail('the partial review must not reach CI')
  };

  assert.throws(
    () =>
      runReviewGate(
        { repoRoot: '/fixture', branch: 'agent/test/coverage', baseBranch: 'main', options: {} },
        deps
      ),
    /review diff exceeds the 220000 character limit.*Refusing to merge/
  );
  assert.deepEqual(calls, [
    ['pr', 'view'],
    ['pr', 'diff']
  ]);
});

test('standalone CLI reviews request complete coverage even without a gate', (t) => {
  const review = require('../package/gitguardex/src/review/pull-request');
  const { prReview } = require('../package/gitguardex/src/cli/commands/review');
  const exitCode = process.exitCode;
  t.after(() => { process.exitCode = exitCode; });
  t.mock.method(review, 'printPrReviewResult', () => {});
  const run = t.mock.method(review, 'runPrReview', () => ({ findings: [] }));
  prReview(['--pr', '42']);
  prReview(['--pr', '42', '--fix']);
  assert.equal(run.mock.callCount(), 2);
  for (const call of run.mock.calls) assert.equal(call.arguments[0].requireCompleteDiff, true);
});

test('a caller explicitly allowing a partial review still labels a truncated diff as partial', (t) => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-review-coverage-'));
  t.after(() => fs.rmSync(target, { recursive: true, force: true }));
  const result = runPrReview(
    { pr: 42, target, artifact: 'review.md', prLens: false, abide: false, provider: 'claude' },
    {
      run(_cmd, [group], options) {
        if (group === 'pr') {
          const hunk = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-old\n+';
          return { status: 0, stdout: hunk + 'x'.repeat(220_001) + '\n' };
        }
        assert.match(options.input, /\[diff truncated at 220000 characters\]/);
        assert.doesNotMatch(options.input, /Evaluate benefits and regression risks independently/);
        return {
          status: 0,
          stdout: JSON.stringify({
            findings: [],
            value: {
              drivers: [
                {
                  area: 'product',
                  impact: 'benefit',
                  magnitude: 100,
                  reason: 'A claimed benefit',
                  evidence: { path: 'a.js', line: 1 }
                }
              ],
              improvements: ['Test subscription cancellation']
            }
          })
        };
      }
    }
  );
  assert.equal(result.truncated, true);
  const artifact = fs.readFileSync(result.artifactPath, 'utf8');
  assert.match(artifact, /review is partial/);
  assert.match(artifact, /PR impact: unavailable.*diff is incomplete/);
  assert.doesNotMatch(
    artifact,
    /100\/100|A claimed benefit|What would make this PR better|Test subscription cancellation/
  );
});

test('collated batches keep distinct drivers, the strongest of each kind, and at most three', () => {
  const chunks = [fileDiff('a.js', 'a'), fileDiff('b.js', 'b')];
  const driver = (path, impact, label, magnitude) => ({
    area: 'reliability', impact, magnitude, likelihood: impact === 'trade-off' ? 'likely' : null, label, reason: 'why',
    evidence: { path, line: 1 },
    ...(impact === 'trade-off' ? { suggestedFix: null, doneWhen: null } : {})
  });
  const review = (path, drivers) => ({ findings: [], value: { drivers, improvements: [], opportunities: [] } });
  const { value } = combineReviewBatches(chunks, [
    review('a.js', [driver('a.js', 'benefit', 'Faster finish', 40), driver('a.js', 'trade-off', 'More RAM', 20)]),
    review('b.js', [driver('b.js', 'benefit', 'Fewer stalls', 60), driver('b.js', 'benefit', 'Clearer logs', 10)])
  ], []);
  assert.deepEqual(value.drivers.map((item) => item.label), ['Fewer stalls', 'Faster finish', 'More RAM']);
  assert.equal(value.impactScore, 60);
  assert.equal(value.riskScore, 20);
});

test('batched BugHunter keeps earlier findings when a later batch fails or the budget runs out', () => {
  const { huntBatches } = require('../package/gitguardex/src/review/pull-request');
  const finding = { path: 'a.js', line: 1, severity: 'medium', message: 'bug' };
  const limits = [];
  const thrown = huntBatches(['a', 'b'], undefined, 60_000, (chunk, limitMs) => {
    limits.push(limitMs);
    if (chunk === 'b') throw new Error('provider crashed');
    return { status: 'findings', findings: [finding] };
  });
  assert.equal(thrown.status, 'unavailable');
  assert.deepEqual(thrown.findings, [finding]);
  assert.ok(limits.every((limit) => limit > 0 && limit <= 60_000));

  const perBatch = [];
  huntBatches(['a', 'b', 'c'], 1_000, 3_000, (_chunk, limitMs) => {
    perBatch.push(limitMs);
    return { status: 'clean', findings: [] };
  });
  assert.ok(perBatch.every((limit) => limit > 0 && limit <= 1_000), 'each batch gets one run of time');

  const spent = huntBatches(['a', 'b'], undefined, 0, () => assert.fail('no budget left'));
  assert.equal(spent.status, 'unavailable');
});

test('collated batches without a diff-backed driver have no value record, as an unbatched review', () => {
  const chunks = [fileDiff('a.js', 'a'), fileDiff('b.js', 'b')];
  const labels = Array.from({ length: 20 }, (_, index) => `Requirement ${index}`);
  const noDrivers = { findings: [], value: { drivers: [], improvements: labels, opportunities: [] } };
  assert.equal(combineReviewBatches(chunks, [noDrivers, noDrivers], []).value, null);
});

test('a single oversized file gets one gate verdict including the final line fragment', (t) => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-review-huge-'));
  t.after(() => fs.rmSync(target, { recursive: true, force: true }));
  const diff = fileDiff('huge.js', 'x'.repeat(1_600_000) + 'TAIL');
  const seen = [];
  const result = runPrReview(
    {
      pr: 42, target, artifact: 'review.md', requireCompleteDiff: true,
      prLens: false, abide: false, provider: 'claude'
    },
    {
      env: {},
      run(_cmd, args, settings) {
        if (args[1] === 'diff') return { status: 0, stdout: diff };
        const input = settings.input;
        assert.doesNotMatch(input, /diff truncated/);
        seen.push(input);
        const findings = input.includes('TAIL')
          ? [{ path: 'huge.js', line: 1, severity: 'high', message: 'Tail hazard', suggestion: 'part' }]
          : [];
        return { status: 0, stdout: JSON.stringify({ findings }) };
      }
    }
  );
  assert.ok(seen.length >= 8);
  assert.equal(result.truncated, false);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].suggestion, '');
  assert.equal(evaluateReviewGate(result.findings).clean, false);
});
