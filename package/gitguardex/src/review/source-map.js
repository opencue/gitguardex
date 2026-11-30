const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fetchPrRevision } = require('./drizzle-snapshot');

const MAP_HEADER =
  /^diff --git a\/(dist\/[\w.-]+\.js\.map) b\/\1\nindex [\da-f]+\.\.[\da-f]+ 100644\n--- a\/\1\n\+\+\+ b\/\1\n@@ -1 \+1 @@\n/;
const SHA = /^[\da-f]{40}$/;

function normalizeMap(text) {
  const map = JSON.parse(text);
  const strings = (items) =>
    Array.isArray(items) && items.every((value) => typeof value === 'string');
  // Reject extra or duplicate keys, lossy decoding and unexpected representations.
  if (
    text.includes('\uFFFD') ||
    Object.keys(map).join(',') !== 'version,sources,sourcesContent,mappings,names' ||
    JSON.stringify(map) !== text ||
    map.version !== 3 ||
    !strings(map.sources) ||
    !strings(map.names) ||
    !strings(map.sourcesContent) ||
    map.sources.length !== map.sourcesContent.length ||
    typeof map.mappings !== 'string' ||
    !/^[\w+/;,]*$/.test(map.mappings)
  ) {
    throw new Error('Unsupported JS source map');
  }
  // Preserve array order and all content; joining these arrays reconstructs the original JSON.
  return (
    JSON.stringify(
      {
        ...map,
        sourcesContent: map.sourcesContent.map((source) => source.split('\n')),
        mappings: map.mappings.split(';')
      },
      null,
      2
    ) + '\n'
  );
}

function projectSourceMap(rawDiff, { pr, repoRoot, expectedBase, expectedHead, runner }) {
  const unchanged = { diff: rawDiff };
  if (rawDiff.includes('\uFFFD')) return unchanged;
  const sections = rawDiff.split(/(?<=\n)(?=diff --git )/);
  const candidates = sections.flatMap((section, index) => {
    const match = MAP_HEADER.exec(section);
    return match ? [{ index, file: match[1] }] : [];
  });
  if (candidates.length !== 1) return unchanged;
  const [{ index, file }] = candidates;
  let stage;
  try {
    const revision = fetchPrRevision(pr, repoRoot, runner);
    if (
      !revision ||
      (expectedBase && expectedBase !== revision.base) ||
      (expectedHead && expectedHead !== revision.head)
    )
      return unchanged;
    const { base, head } = revision;
    const gitOptions = { cwd: repoRoot, timeout: 60_000, env: { GIT_NO_REPLACE_OBJECTS: '1' } };
    const git = (...args) => {
      const result = runner('git', args, gitOptions);
      if (result.status !== 0) throw new Error('Cannot read exact PR objects');
      return result.stdout;
    };
    const ancestor = git('merge-base', '--all', base, head).trim();
    if (
      !SHA.test(ancestor) ||
      git(
        'diff',
        '--text',
        '--no-ext-diff',
        '--no-textconv',
        '--color=never',
        ancestor,
        head,
        '--'
      ) !== rawDiff
    ) {
      return unchanged;
    }
    const oldMap = normalizeMap(git('show', `${ancestor}:${file}`));
    const newMap = normalizeMap(git('show', `${head}:${file}`));
    stage = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-source-map-'));
    fs.writeFileSync(path.join(stage, 'before'), oldMap, { mode: 0o600 });
    fs.writeFileSync(path.join(stage, 'after'), newMap, { mode: 0o600 });
    const delta = runner(
      'git',
      [
        'diff',
        '--no-index',
        '--text',
        '--no-ext-diff',
        '--no-textconv',
        '--color=never',
        '--unified=1',
        '--',
        'before',
        'after'
      ],
      { ...gitOptions, cwd: stage }
    );
    const hunks = delta.stdout?.indexOf('\n@@ ') ?? -1;
    if (delta.status !== 1 || hunks < 0 || delta.stdout.includes('\uFFFD')) return unchanged;
    const section =
      `diff --git a/${file} b/${file}\n` +
      '[Validated source map delta: source content split on newlines and mappings on semicolons; real anchor: line 1]' +
      delta.stdout.slice(hunks);
    if (section.length >= sections[index].length) return unchanged;
    sections[index] = section;
    return { diff: sections.join(''), sourceMapPath: file, base, head };
  } catch {
    // Unsupported or unverifiable input remains subject to the original size gate.
    return unchanged;
  } finally {
    if (stage) {
      try {
        fs.rmSync(stage, { force: true, recursive: true });
      } catch (error) {
        console.warn(
          `[gitguardex] Warning: could not remove source map staging directory ${stage}: ${error.message}`
        );
      }
    }
  }
}

module.exports = { projectSourceMap };
