// Unified-diff -> the RIGHT-side line numbers GitHub will accept an inline
// review comment on.
//
// Why this exists: `POST /pulls/{n}/reviews` rejects the ENTIRE review with 422
// when a single comment anchors outside the diff. In gate mode that throw turns
// into a merge block, so one hallucinated line number from the review provider
// would block a perfectly good PR. Findings are validated against this map and
// the unanchorable ones are demoted to the summary body instead of dropped.

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const GIT_HEADER_RE = /^diff --git a\/(.+) b\/(.+)$/;

function stripPathPrefix(raw) {
  const value = String(raw || '').trim();
  if (!value || value === '/dev/null') return '';
  // git emits `+++ b/path`; `--src-prefix=`/`--no-prefix` builds emit a bare path.
  return value.replace(/^[ab]\//, '');
}

function addLine(map, filePath, line) {
  let lines = map.get(filePath);
  if (!lines) {
    lines = new Set();
    map.set(filePath, lines);
  }
  lines.add(line);
}

/**
 * Parse a unified diff into `Map<path, Set<rightSideLine>>`.
 *
 * Hunk bodies are consumed by the exact old/new line counts declared in the
 * `@@` header rather than by line-prefix sniffing, so a literal `+++ `/`--- `
 * inside patched content is never misread as a file header.
 *
 * Both added and context lines are addressable: GitHub accepts a `side: RIGHT`
 * comment anywhere inside a hunk, and being permissive here means fewer
 * legitimate findings get demoted out of the inline view.
 */
function parseDiffLineMap(diff, deletedLines, batch) {
  const map = new Map();
  let currentPath = '';
  let oldPath = '';
  let oldEnd = 0;
  let deletions = null;
  let fragment = false;
  let continued = false;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;

  for (const raw of String(diff || '').split('\n')) {
    if (oldRemaining <= 0 && newRemaining <= 0) {
      if (batch && raw === 'gx-f') fragment = true;
      if (batch && raw === 'gx-c') continued = true;
      // `diff --git` gives a provisional path so an emitter that omits the
      // `+++` header still anchors; a real `+++` line overrides it.
      const gitHeader = GIT_HEADER_RE.exec(raw);
      if (gitHeader) {
        fragment = continued = false;
        oldPath = gitHeader[1].trim();
        currentPath = gitHeader[2].trim();
        continue;
      }
      if (raw.startsWith('--- ')) {
        oldPath = stripPathPrefix(raw.slice(4).split('\t')[0]);
        continue;
      }
      if (raw.startsWith('+++ ')) {
        currentPath = stripPathPrefix(raw.slice(4).split('\t')[0]);
        continue;
      }
      const hunk = HUNK_RE.exec(raw);
      if (hunk) {
        newLine = Number.parseInt(hunk[3], 10);
        oldRemaining = hunk[2] === undefined ? 1 : Number.parseInt(hunk[2], 10);
        newRemaining = hunk[4] === undefined ? 1 : Number.parseInt(hunk[4], 10);
        oldEnd = Number(hunk[1]) + oldRemaining;
        deletions = deletedLines ? new Set() : null;
        if (batch) {
          if (!continued || batch.path !== currentPath) batch.pending = new Set();
          batch.path = currentPath;
          if (newRemaining) batch.hunks?.push({ path: currentPath, start: newLine, end: newLine + newRemaining });
          continued = false;
        }
      }
      continue;
    }

    if (raw.startsWith('\\')) continue; // "\ No newline at end of file"
    const context = raw === '' || raw.startsWith(' ');
    if (raw.startsWith('-')) {
      deletions?.add(oldEnd - oldRemaining);
      batch?.pending.add(oldEnd - oldRemaining);
      if (batch?.removed) addLine(batch.removed, currentPath || oldPath, oldEnd - oldRemaining);
      if (fragment && batch.leftFragments) addLine(batch.leftFragments, currentPath || oldPath, oldEnd - oldRemaining);
      oldRemaining -= 1;
    } else {
      // Only a matching RIGHT coordinate in this change can replace a deletion.
      if (raw.startsWith('+')) {
        deletions?.delete(newLine);
        // Only a contiguous replacement can cancel a deletion from a
        // preceding synthetic range. Context and new hunks break the run.
        if (batch?.pending.delete(newLine)) deletedLines.get(currentPath)?.delete(newLine);
      } else {
        batch?.pending.clear();
        if (batch?.context) {
          if (!batch.context.has(currentPath)) batch.context.set(currentPath, new Map());
          batch.context.get(currentPath).set(oldEnd - oldRemaining, newLine);
        }
        oldRemaining -= 1;
      }
      if (fragment && batch.fragments && currentPath) addLine(batch.fragments, currentPath, newLine);
      if (currentPath && !batch?.deletionsOnly) addLine(map, currentPath, newLine);
      newLine += 1;
      newRemaining -= 1;
    }
    if (deletedLines && (context || (!oldRemaining && !newRemaining))) {
      for (const line of deletions) addLine(deletedLines, currentPath || oldPath, line);
      deletions.clear();
      if (!oldRemaining && !newRemaining) fragment = false;
    }
  }

  return map;
}

/** True when `line` (and `startLine`, when set) can carry an inline comment. */
function isAnchored(lineMap, finding) {
  const lines = lineMap.get(finding.path);
  if (!lines || !lines.has(finding.line)) return false;
  if (finding.startLine && !lines.has(finding.startLine)) return false;
  return true;
}

/**
 * Split findings into the ones GitHub will accept inline and the ones that must
 * be reported in the review summary instead.
 */
function partitionByAnchor(findings, diff) {
  const lineMap = parseDiffLineMap(diff);
  const anchored = [];
  const unanchored = [];
  for (const finding of findings) {
    (isAnchored(lineMap, finding) ? anchored : unanchored).push(finding);
  }
  return { anchored, unanchored, lineMap };
}

module.exports = {
  parseDiffLineMap,
  isAnchored,
  partitionByAnchor,
};
