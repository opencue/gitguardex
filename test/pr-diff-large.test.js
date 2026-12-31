const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A GitHub of one JSON file: `gh pr diff` renders like GitHub, or refuses with the given stderr.
const GH = `#!/usr/bin/env node
const fs = require('fs'); const { execFileSync } = require('child_process');
const state = JSON.parse(fs.readFileSync(process.env.FAKE_GH, 'utf8')); const args = process.argv.slice(2);
if (args[1] === 'view') console.log(JSON.stringify(state.view));
else if (state.refuse) { process.stderr.write(state.refuse + '\\n'); process.exit(1); }
else process.stdout.write(execFileSync('git', ['-C', state.origin, 'diff', state.view.baseRefOid + '...' + state.view.headRefOid]));
`;

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-pr-diff-'));
const gh = path.join(sandbox, 'gh');
fs.writeFileSync(gh, GH, { mode: 0o755 });
process.env.GUARDEX_GH_BIN = gh;
process.env.FAKE_GH = path.join(sandbox, 'state.json');
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';
test.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

const source = '../package/gitguardex/src';
const { run } = require(`${source}/core/runtime`);
const { isDiffTooLarge, localPrDiff } = require(`${source}/review/pr-diff`);
const { parseDiffLineMap } = require(`${source}/review/diff`);
const { runPrReview } = require(`${source}/review/pull-request`);

const BY_FILES =
  'could not find pull request diff: HTTP 406: Sorry, the diff exceeded the maximum number of files (300).\nPullRequest.diff too_large';
const BY_LINES =
  'could not find pull request diff: HTTP 406: Sorry, the diff exceeded the maximum number of lines (20000)';

function git(cwd, ...args) {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', '-C', cwd, ...args],
    { encoding: 'utf8' }
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

const write = (dir, file, text) => fs.writeFileSync(path.join(dir, file), text);
const commit = (dir, message) => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', message);
  return git(dir, 'rev-parse', 'HEAD');
};

// origin has main and refs/pull/7/head only, as for a pull request from a fork: the head is on no branch.
function fixture(t, { deletion = false, shallow = false } = {}) {
  const dir = fs.mkdtempSync(path.join(sandbox, 'case-'));
  const origin = path.join(dir, 'origin');
  const clone = path.join(dir, 'clone');
  git(dir, 'init', '-q', '-b', 'main', origin);
  write(origin, 'keep.txt', 'one\ntwo\nthree\n');
  write(origin, 'moved.txt', 'a\nb\nc\nd\ne\n');
  write(origin, 'gone.txt', 'removed content\n');
  commit(origin, 'start');
  git(origin, 'checkout', '-qb', 'feature');
  write(origin, 'keep.txt', 'one\nTWO\nthree\n');
  git(origin, 'mv', 'moved.txt', 'renamed.txt');
  write(origin, 'added.txt', 'new\n');
  if (deletion) fs.rmSync(path.join(origin, 'gone.txt'));
  const head = commit(origin, 'change');
  git(origin, 'update-ref', 'refs/pull/7/head', head);
  git(origin, 'checkout', '-q', 'main');
  git(origin, 'branch', '-qD', 'feature');
  write(origin, 'later.txt', 'base moved on\n');
  const base = commit(origin, 'later');

  const url = 'https://github.com/acme/shop.git';
  const rewrite = `url.file://${origin}.insteadOf=${url}`;
  git(dir, '-c', rewrite, 'clone', '-q', ...(shallow ? ['--depth', '1'] : []), url, clone);
  git(clone, 'config', `url.file://${origin}.insteadOf`, url);
  const state = {
    origin,
    view: {
      number: 7,
      url: 'https://github.com/acme/shop/pull/7',
      baseRefName: 'main',
      baseRefOid: base,
      headRefOid: head
    }
  };
  const save = (change = {}) =>
    fs.writeFileSync(process.env.FAKE_GH, JSON.stringify(Object.assign(state, change)));
  save();
  const notes = [];
  t.mock.method(process.stderr, 'write', (text) => notes.push(String(text)) > 0);
  return { origin, clone, state, save, notes, base, head };
}

// The review up to its provider call: the diff it was given is in the prompt.
function reviewedDiff(clone) {
  let prompt = '';
  const runner = (cmd, args, options) => {
    if (cmd !== 'codex') return run(cmd, args, options);
    prompt = options.input;
    throw new Error('provider reached');
  };
  assert.throws(
    () => runPrReview({ pr: 7, target: clone, prLens: false }, { run: runner, env: {} }),
    /provider reached/
  );
  return prompt;
}

const untouched = (clone) => ({
  refs: git(clone, 'for-each-ref'),
  head: git(clone, 'rev-parse', '--symbolic-full-name', 'HEAD'),
  status: git(clone, 'status', '--porcelain'),
  fetchHead: fs.existsSync(path.join(clone, '.git', 'FETCH_HEAD'))
});

for (const [name, refuse] of [
  ['files', BY_FILES],
  ['lines', BY_LINES]
]) {
  test(`too many ${name}: the local diff of a fork is reviewed and no ref moves`, (t) => {
    const { origin, clone, save, notes, head } = fixture(t);
    assert.notEqual(run('git', ['-C', clone, 'cat-file', '-e', head]).status, 0);
    // Origin is ahead of the clone's remote-tracking branch, which must stay where it is.
    write(origin, 'newer.txt', 'after the clone\n');
    commit(origin, 'newer');
    const before = untouched(clone);
    save({ refuse });
    const prompt = reviewedDiff(clone);
    assert.match(prompt, /\+TWO/);
    assert.match(prompt, /rename from moved\.txt\nrename to renamed\.txt/);
    assert.doesNotMatch(prompt, /later\.txt/);
    assert.match(notes.join(''), /using the local diff of 3 files\.\n/);
    assert.deepEqual(untouched(clone), before);
  });
}

test('a small pull request gives the same text both ways, whatever the git config says', (t) => {
  const { clone } = fixture(t);
  const remote = run(gh, ['pr', 'diff', '7']).stdout;
  git(clone, 'config', 'diff.noprefix', 'true');
  git(clone, 'config', 'diff.external', 'false');
  git(clone, 'config', 'color.ui', 'always');
  git(clone, 'config', 'diff.context', '9');
  assert.equal(localPrDiff(7, clone, run), remote);
});

test('attributes and settings do not turn a text file into a binary one', (t) => {
  const { clone, origin } = fixture(t);
  const plain = localPrDiff(7, clone, run);
  assert.match(plain, /\+TWO/);
  const attributes = path.join(origin, '..', 'attributes');
  fs.writeFileSync(attributes, '*.txt -diff\n');
  git(clone, 'config', 'core.attributesFile', attributes);
  assert.equal(localPrDiff(7, clone, run), plain);
  git(clone, 'config', 'core.bigFileThreshold', '1');
  assert.equal(localPrDiff(7, clone, run), plain);
  write(clone, '.gitattributes', '*.txt binary\n');
  assert.equal(localPrDiff(7, clone, run), plain);
  fs.rmSync(path.join(clone, '.gitattributes'));
  fs.mkdirSync(path.join(clone, '.git/info'), { recursive: true });
  write(clone, '.git/info/attributes', '*.txt -diff\n');
  assert.equal(localPrDiff(7, clone, run), plain);
});

test('a real binary file stays one line, beside a text file that attributes hide', (t) => {
  const { clone, origin, save } = fixture(t);
  git(origin, 'checkout', '-q', '--detach', 'refs/pull/7/head');
  fs.writeFileSync(path.join(origin, 'image.bin'), Buffer.from([1, 0, 2, 10, 0, 3]));
  const head = commit(origin, 'binary');
  git(origin, 'update-ref', 'refs/pull/7/head', head);
  save();
  const view = JSON.parse(fs.readFileSync(process.env.FAKE_GH, 'utf8')).view;
  save({ view: { ...view, headRefOid: head } });
  write(clone, '.git/info/attributes', '*.txt -diff\n');
  const diff = localPrDiff(7, clone, run);
  assert.match(diff, /\nBinary files \/dev\/null and b\/image\.bin differ\n/);
  assert.equal(diff.match(/^Binary files/gm).length, 1);
  assert.match(diff, /\+TWO/);
  assert.match(diff, /\+new/);
});

test('only small files that show as binary are rendered as text; a large hidden text is, a large picture is not', (t) => {
  const { clone, origin, save } = fixture(t);
  git(origin, 'checkout', '-q', '--detach', 'refs/pull/7/head');
  const big = 1024 * 1024 + 1;
  fs.writeFileSync(path.join(origin, 'big.bin'), Buffer.alloc(big));
  fs.writeFileSync(path.join(origin, 'small.bin'), Buffer.from([1, 0, 2]));
  write(origin, 'large.txt', 'word\n'.repeat(big / 4));
  fs.rmSync(path.join(origin, 'keep.txt'));
  fs.symlinkSync('added.txt', path.join(origin, 'keep.txt'));
  const head = commit(origin, 'binary');
  git(origin, 'update-ref', 'refs/pull/7/head', head);
  const view = JSON.parse(fs.readFileSync(process.env.FAKE_GH, 'utf8')).view;
  save({ view: { ...view, headRefOid: head } });
  write(clone, '.git/info/attributes', '*.txt -diff\n');
  const texts = [];
  const diff = localPrDiff(7, clone, (cmd, args, options) => {
    if (args.includes('--text')) texts.push(args.slice(args.indexOf('--') + 1).join(' '));
    return run(cmd, args, options);
  });
  assert.deepEqual(diff.match(/^Binary files .*$/gm), [
    'Binary files /dev/null and b/big.bin differ',
    'Binary files /dev/null and b/small.bin differ'
  ]);
  assert.match(diff, /^\+word$/m);
  assert.match(diff, /^\+new$/m);
  assert.match(diff, /^rename from moved\.txt$/m);
  assert.equal(texts.length, 1);
  assert.match(texts[0], /small\.bin/);
  assert.doesNotMatch(texts[0], /big\.bin/);
});

test('a large binary that shows by itself does not excuse a hidden text file', (t) => {
  const { origin, clone, state, save } = fixture(t);
  write(origin, 'old.bin', Buffer.alloc(1024 * 1024 + 1));
  const base = commit(origin, 'picture');
  git(origin, 'checkout', '-qb', 'more');
  fs.rmSync(path.join(origin, 'old.bin'));
  write(clone, '.git/info/attributes', 'hidden.txt binary\n');
  write(origin, 'hidden.txt', 'secret change\n');
  const head = commit(origin, 'hide');
  git(origin, 'update-ref', 'refs/pull/7/head', head);
  git(origin, 'checkout', '-q', 'main');
  save({ view: { ...state.view, baseRefOid: base, headRefOid: head } });
  const diff = localPrDiff(7, clone, run);
  assert.match(diff, /\+secret change/);
  // As if git could not show the hidden one as text: the deleted picture is in the diff, it is no spare place.
  const blind = (cmd, args, options) =>
    args.includes('--text') ? { status: 0, stdout: '', stderr: '' } : run(cmd, args, options);
  assert.throws(() => localPrDiff(7, clone, blind), /text files that git calls binary/);
});

test('an inherited GIT_DIR does not lead to another repository', (t) => {
  const { clone, origin } = fixture(t);
  const plain = localPrDiff(7, clone, run);
  const other = path.join(origin, '../other');
  git(sandbox, 'init', '-q', other);
  process.env.GIT_DIR = path.join(other, '.git');
  t.after(() => delete process.env.GIT_DIR);
  try {
    assert.equal(localPrDiff(7, clone, run), plain);
  } finally {
    delete process.env.GIT_DIR;
  }
});

test('a deleted file keeps its name and status, not its lines', (t) => {
  const { clone } = fixture(t, { deletion: true });
  const diff = localPrDiff(7, clone, run);
  assert.match(diff, /diff --git a\/gone\.txt b\/gone\.txt\ndeleted file mode 100644\n/);
  assert.doesNotMatch(diff, /removed content/);
  assert.equal(parseDiffLineMap(diff).has('gone.txt'), false);
});

test('a moved head fails clearly', (t) => {
  const { origin, clone, save, base } = fixture(t);
  git(origin, 'update-ref', 'refs/pull/7/head', base);
  save({ refuse: BY_FILES });
  assert.throws(() => localPrDiff(7, clone, run), /head of the pull request moved .* rerun/);
});

test('a clone of another repository fails clearly', (t) => {
  const { clone } = fixture(t);
  git(clone, 'remote', 'set-url', 'origin', 'https://github.com/acme/other.git');
  assert.throws(() => localPrDiff(7, clone, run), /no remote for acme\/shop; run from a clone/);
});

test('an unreachable remote fails clearly', (t) => {
  const { origin, clone } = fixture(t);
  fs.rmSync(origin, { recursive: true });
  assert.throws(
    () => localPrDiff(7, clone, run),
    /cannot fetch from remote "origin"; check the network/
  );
});

test('a shallow clone without the merge base fails clearly', (t) => {
  const { clone } = fixture(t, { shallow: true });
  assert.throws(() => localPrDiff(7, clone, run), /shallow .*git fetch --unshallow origin/);
});

test('other failures of gh pr diff stay errors', (t) => {
  const { clone, save, notes } = fixture(t);
  save({ refuse: 'HTTP 404: Not Found' });
  assert.throws(
    () => runPrReview({ pr: 7, target: clone, prLens: false }, { run, env: {} }),
    /gh pr diff 7 failed\nHTTP 404/
  );
  assert.doesNotMatch(notes.join(''), /local diff/);
  assert.equal(isDiffTooLarge('HTTP 406: Not Acceptable'), false);
});
