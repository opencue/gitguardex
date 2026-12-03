const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { projectSourceMap } = require('../package/gitguardex/src/review/source-map');
const { runPrReview } = require('../package/gitguardex/src/pr-review');

function fixture(t, changeMap = (text) => text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-review-map-test-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  function git(...args) {
    const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  git('init', '-q');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', path.join(dir, '.git', 'fixture-hooks'));
  fs.mkdirSync(path.join(dir, 'dist'));
  const file = 'dist/index.js.map';
  const write = (name, contents) => fs.writeFileSync(path.join(dir, name), contents);
  const stable = 'const same = 0;\n'.repeat(12000);
  const map = (source, mapping) =>
    JSON.stringify({
      version: 3,
      sources: ['../package/gitguardex/src/index.ts'],
      sourcesContent: [stable + source],
      mappings: 'AAAA;'.repeat(300) + mapping,
      names: []
    });
  const before = map('old source', 'AAEA');
  const after = changeMap(map('new source', 'AAFA'));
  write(file, before);
  write('.gitattributes', 'dist/*.map -diff\n');
  write('script.js', 'export const value = "old";\n');
  git('add', '.');
  git('commit', '-qm', 'before');
  const base = git('rev-parse', 'HEAD').trim();
  write(file, after);
  write('script.js', 'export const value = "new";\n');
  git('add', '.');
  git('commit', '-qm', 'after');
  const head = git('rev-parse', 'HEAD').trim();
  const diff = git('diff', '--text', base, head, '--');
  const observed = [];
  const runner = (cmd, args, { cwd, env }) => {
    if (cmd === 'git' && args.includes('--no-index')) {
      for (const name of ['before', 'after']) {
        const normalized = JSON.parse(fs.readFileSync(path.join(cwd, name), 'utf8'));
        observed.push(
          JSON.stringify({
            ...normalized,
            sourcesContent: normalized.sourcesContent.map((lines) => lines.join('\n')),
            mappings: normalized.mappings.join(';')
          })
        );
      }
    }
    return cmd === 'git'
      ? spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } })
      : { status: 0, stdout: JSON.stringify({ baseRefOid: base, headRefOid: head }) };
  };
  return {
    before,
    after,
    base,
    head,
    file,
    diff,
    observed,
    opts: { pr: '1', repoRoot: dir, runner }
  };
}

test('a pinned, oversized source map diff is reversible and keeps the rest of the diff verbatim', (t) => {
  const { before, after, base, head, file, diff, observed, opts } = fixture(t);
  const review = projectSourceMap(diff, { ...opts, expectedBase: base, expectedHead: head });
  assert.deepEqual(observed, [before, after]);
  assert.equal(review.sourceMapPath, file);
  assert.equal(review.base, base);
  assert.equal(review.head, head);
  assert.ok(diff.length > 220000);
  assert.ok(review.diff.length < 2000);
  assert.match(review.diff, /old source[\s\S]+new source[\s\S]+AAEA[\s\S]+AAFA/);
  const marker = 'diff --git a/script.js b/script.js';
  assert.equal(review.diff.slice(review.diff.indexOf(marker)), diff.slice(diff.indexOf(marker)));
  assert.deepEqual(projectSourceMap(diff, { ...opts, expectedHead: '0'.repeat(40) }), { diff });
  const altered = diff.replace('new source', 'forged source');
  assert.deepEqual(projectSourceMap(altered, opts), { diff: altered });
});

test('unexpected metadata and duplicate keys are not projected', (t) => {
  for (const transform of [
    (s) => s.replace('"names":[]', '"names":[],"sourceRoot":"unexpected"'),
    (s) => s.replace('"version":3', '"version":3,"version":3')
  ]) {
    const { diff, opts } = fixture(t, transform);
    assert.deepEqual(projectSourceMap(diff, opts), { diff });
  }
});

test('complete review reaches the provider and only anchors generated findings at actual line one', (t) => {
  const { diff, file, opts, base } = fixture(t);
  let called = false;
  const artifact = path.join(opts.repoRoot, 'review.md');
  const result = runPrReview(
    {
      target: opts.repoRoot,
      pr: opts.pr,
      provider: 'codex',
      prLens: false,
      abide: false,
      requireCompleteDiff: true,
      expectedBaseSha: base,
      artifact,
      agentQuiet: true
    },
    {
      run(cmd, args, options) {
        if (args[0] === 'pr' && args[1] === 'diff') return { status: 0, stdout: diff };
        if (args[0] !== 'exec') return opts.runner(cmd, args, options);
        called = true;
        assert.match(options.input, /Validated source map delta/);
        assert.match(options.input, /export const value = "new"/);
        return {
          status: 0,
          stdout: JSON.stringify({
            findings: [
              {
                path: file,
                line: 12000,
                message: 'synthetic issue',
                severity: 'medium',
                suggestion: 'cannot apply'
              }
            ]
          })
        };
      }
    }
  );
  assert.equal(called, true);
  assert.equal(result.truncated, false);
  assert.equal(result.findings[0].line, 1);
  assert.equal(result.findings[0].suggestion, '');
  assert.match(fs.readFileSync(artifact, 'utf8'), /Validated JavaScript source map delta/);
});
