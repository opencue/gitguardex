// openPullRequest({ push: true }) must push on EVERY call, not only when it
// creates the PR.
//
// The merge gate calls it before each review and then reviews the PR's REMOTE
// head. Skipping the push once a PR existed meant a rerun re-reviewed the old
// head: the operator fixed the blocking finding, reran, and got the identical
// finding back while the fix sat unpushed on disk. The gate's documented
// recovery loop ("fix the findings, rerun") could not converge
// (lifted.sk-storefront #512).

const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const prModule = require('../package/gitguardex/src/pull-request/index');

const BRANCH = 'agent/test/push-on-rerun';

/** A repo on BRANCH with a real `origin` bare remote, plus a fake `gh`. */
function makeRepoWithOrigin(sourceBase = 'main') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-pr-push-'));
  const repo = path.join(dir, 'repo');
  const origin = path.join(dir, 'origin.git');
  const git = (cwd, ...args) => cp.spawnSync('git', args, { cwd, encoding: 'utf8' });

  assert.equal(cp.spawnSync('git', ['init', '-q', '--bare', origin], { encoding: 'utf8' }).status, 0);
  fs.mkdirSync(repo);
  assert.equal(git(repo, 'init', '-q', '-b', 'main').status, 0);
  // An empty hooksPath detaches this throwaway repo from the developer's global
  // git config: signing keys that do not exist in the sandbox, and gitguardex's
  // own installed branch-guard hook, which refuses a push to `main` and would
  // otherwise fail the setup rather than the assertion under test.
  const hooksDir = path.join(dir, 'no-hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  for (const [key, value] of [
    ['user.email', 'test@example.com'],
    ['user.name', 'Test'],
    ['commit.gpgsign', 'false'],
    ['tag.gpgsign', 'false'],
    ['core.hooksPath', hooksDir],
  ]) {
    assert.equal(git(repo, 'config', key, value).status, 0);
  }
  fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
  assert.equal(git(repo, 'add', '.').status, 0);
  assert.equal(git(repo, 'commit', '-q', '-m', 'seed').status, 0);
  assert.equal(git(repo, 'remote', 'add', 'origin', origin).status, 0);
  assert.equal(git(repo, 'push', '-q', 'origin', 'main').status, 0);
  if (sourceBase !== 'main') {
    assert.equal(git(repo, 'checkout', '-q', '-b', sourceBase).status, 0);
    assert.equal(git(repo, 'commit', '-q', '--allow-empty', '-m', 'chore: release-only commit').status, 0);
    assert.equal(git(repo, 'push', '-q', 'origin', sourceBase).status, 0);
  }
  assert.equal(git(repo, 'checkout', '-q', '-b', BRANCH, sourceBase).status, 0);

  return { dir, repo, origin, git };
}

/**
 * Fake `gh` that reports an already-open PR for the branch, so openPullRequest
 * takes the "existing PR" path — the one that used to skip the push.
 */
function installFakeGh(dir) {
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const gh = path.join(binDir, 'gh');
  const pr = JSON.stringify([{ number: 512, url: 'https://example.test/pr/512', headRefName: BRANCH, state: 'OPEN', isDraft: false }]);
  fs.writeFileSync(
    gh,
    [
      '#!/usr/bin/env bash',
      'if [[ "$1" == "--version" ]]; then echo "gh version 2.0.0 (fake)"; exit 0; fi',
      'if [[ "$1" == "auth" ]]; then echo "Logged in"; exit 0; fi',
      `if [[ "$1" == "pr" && "$2" == "list" ]]; then echo '${pr}'; exit 0; fi`,
      'echo "unexpected gh call: $*" >&2',
      'exit 1',
    ].join('\n'),
    'utf8',
  );
  fs.chmodSync(gh, 0o755);
  return binDir;
}

const remoteSha = (origin) => cp.spawnSync(
  'git', ['rev-parse', BRANCH], { cwd: origin, encoding: 'utf8' },
).stdout.trim();

test('a rerun pushes new commits even though the PR already exists', (t) => {
  const { dir, repo, origin, git } = makeRepoWithOrigin();
  const binDir = installFakeGh(dir);
  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // First run: PR gets opened/found and the branch reaches the remote.
  const first = prModule.openPullRequest({ repoRoot: repo, branch: BRANCH, base: 'main' });
  assert.equal(first.created, false, 'the fake gh reports an existing PR');
  assert.equal(remoteSha(origin), git(repo, 'rev-parse', 'HEAD').stdout.trim());

  // The operator fixes the blocking finding locally.
  fs.writeFileSync(path.join(repo, 'seed.txt'), 'fixed\n');
  assert.equal(git(repo, 'commit', '-qam', 'fix: address the blocking finding').status, 0);
  const fixSha = git(repo, 'rev-parse', 'HEAD').stdout.trim();
  assert.notEqual(remoteSha(origin), fixSha, 'precondition: the fix is local only');

  // Rerunning the gate must publish that fix, or the review re-reads old code.
  prModule.openPullRequest({ repoRoot: repo, branch: BRANCH, base: 'main' });
  assert.equal(remoteSha(origin), fixSha, 'the rerun must push the fix to the PR head');
});

test('push: false still opts out when a PR exists', (t) => {
  const { dir, repo, origin, git } = makeRepoWithOrigin();
  const binDir = installFakeGh(dir);
  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  prModule.openPullRequest({ repoRoot: repo, branch: BRANCH, base: 'main' });
  const published = remoteSha(origin);

  fs.writeFileSync(path.join(repo, 'seed.txt'), 'local only\n');
  assert.equal(git(repo, 'commit', '-qam', 'chore: local work').status, 0);

  prModule.openPullRequest({ repoRoot: repo, branch: BRANCH, base: 'main', push: false });
  assert.equal(remoteSha(origin), published, 'push: false must not publish anything');
});

/**
 * Fake `gh` that simulates the first-create path: no open PR on list, pr
 * create succeeds and prints the URL, pr view returns the full PR object.
 * `pr list` must NOT be called after a successful create; the test enforces
 * this by making it exit 1.
 */
function installFakeGhForCreate(dir, expectedBase = 'main') {
  const binDir = path.join(dir, 'bin-create');
  fs.mkdirSync(binDir, { recursive: true });
  const gh = path.join(binDir, 'gh');
  const PR_URL = 'https://github.com/test-owner/test-repo/pull/99';
  const viewObj = JSON.stringify({
    number: 99,
    url: PR_URL,
    state: 'OPEN',
    isDraft: true,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    headRefName: BRANCH,
    headRefOid: 'abc123',
    baseRefName: expectedBase,
    title: 'feat: test pr',
    statusCheckRollup: [],
  });
  fs.writeFileSync(
    gh,
    [
      '#!/usr/bin/env bash',
      'if [[ "$1" == "--version" ]]; then echo "gh version 2.0.0 (fake)"; exit 0; fi',
      'if [[ "$1" == "auth" ]]; then echo "Logged in"; exit 0; fi',
      'if [[ "$*" == "pr list --state merged"* ]]; then echo "[]"; exit 0; fi',
      // Initial pr list (no open PR yet) → empty array
      `if [[ "$1" == "pr" && "$2" == "list" && "$3" == "--head" ]]; then echo '[]'; exit 0; fi`,
      // pr create → output the URL
      `if [[ "$1" == "pr" && "$2" == "create" && "$3" == "--base" && "$4" == '${expectedBase}' && "$9" == "--body" ]]; then`,
      '  printf "%s" "${10}" > "$0.body" || exit 1',
      `  echo '${PR_URL}'; exit 0`,
      'fi',
      // pr view → return the full object
      `if [[ "$1" == "pr" && "$2" == "view" ]]; then echo '${viewObj}'; exit 0; fi`,
      'echo "unexpected gh call: $*" >&2',
      'exit 1',
    ].join('\n'),
    'utf8',
  );
  fs.chmodSync(gh, 0o755);
  return { binDir, PR_URL };
}

test('openPullRequest uses gh pr view URL from stdout, skips second pr list on create', (t) => {
  const { dir, repo, git } = makeRepoWithOrigin();
  const { binDir, PR_URL } = installFakeGhForCreate(dir);
  assert.equal(git(repo, 'commit', '-q', '--allow-empty', '-m', 'feat: work').status, 0);
  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const result = prModule.openPullRequest({ repoRoot: repo, branch: BRANCH, base: 'main' });
  assert.equal(result.created, true, 'should report the PR as newly created');
  assert.equal(result.pr.url, PR_URL, 'pr.url should come from gh pr view, not pr list');
  assert.equal(result.pr.number, 99);
  assert.equal(result.pr.headRefName, BRANCH);
});

for (const [label, recorded, base] of [
  ['uses the recorded task base', true, undefined],
  ['infers the starting branch for a legacy task', false, undefined],
  ['honors an explicit base override', true, 'main'],
]) {
  test(`openPullRequest ${label}`, (t) => {
    const source = 'ksskkfb03';
    const { dir, repo, git } = makeRepoWithOrigin(source);
    const expectedBase = base || source;
    const { binDir } = installFakeGhForCreate(dir, expectedBase);
    const previousPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${previousPath}`;
    t.after(() => {
      process.env.PATH = previousPath;
      fs.rmSync(dir, { recursive: true, force: true });
    });
    if (recorded) {
      assert.equal(git(repo, 'config', `branch.${BRANCH}.guardexBase`, source).status, 0);
    } else {
      assert.equal(git(repo, 'branch', 'competing-base', source).status, 0);
      assert.equal(git(repo, 'push', '-q', 'origin', 'competing-base').status, 0);
    }

    assert.equal(git(repo, 'commit', '-q', '--allow-empty', '-m', 'feat: task head commit').status, 0);
    const result = prModule.openPullRequest({ repoRoot: repo, branch: BRANCH, base });
    assert.equal(result.created, true);
    assert.equal(result.pr.baseRefName, expectedBase);
    const body = fs.readFileSync(path.join(binDir, 'gh.body'), 'utf8');
    assert.match(body, /- feat: task head commit/);
    if (expectedBase === source) {
      assert.doesNotMatch(body, /- chore: release-only commit/);
    } else {
      assert.match(body, /- chore: release-only commit/);
    }
  });
}

/**
 * Fake `gh` that returns no URL on pr create (empty stdout). openPullRequest
 * must fall back to findOpenPrForBranch (pr list).
 * A counter file tracks how many times `pr list` was called so the first call
 * returns an empty array and the second (fallback after create) returns the PR.
 */
function installFakeGhForCreateNoUrl(dir) {
  const binDir = path.join(dir, 'bin-create-nourl');
  fs.mkdirSync(binDir, { recursive: true });
  const gh = path.join(binDir, 'gh');
  const counterFile = path.join(dir, 'pr-list-count');
  const PR_URL = 'https://github.com/test-owner/test-repo/pull/77';
  const listObj = JSON.stringify([{
    number: 77,
    url: PR_URL,
    state: 'OPEN',
    isDraft: true,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    headRefName: BRANCH,
    headRefOid: 'def456',
    baseRefName: 'main',
    title: 'feat: fallback pr',
    statusCheckRollup: [],
  }]);
  fs.writeFileSync(counterFile, '0', 'utf8');
  fs.writeFileSync(
    gh,
    [
      '#!/usr/bin/env bash',
      `COUNTER_FILE='${counterFile}'`,
      'if [[ "$1" == "--version" ]]; then echo "gh version 2.0.0 (fake)"; exit 0; fi',
      'if [[ "$1" == "auth" ]]; then echo "Logged in"; exit 0; fi',
      'if [[ "$*" == "pr list --state merged"* ]]; then echo "[]"; exit 0; fi',
      'if [[ "$1" == "pr" && "$2" == "list" ]]; then',
      '  COUNT=$(cat "$COUNTER_FILE" 2>/dev/null || echo 0)',
      '  echo $((COUNT + 1)) > "$COUNTER_FILE"',
      `  if [[ "$COUNT" == "0" ]]; then echo '[]'; exit 0; fi`,
      `  echo '${listObj}'; exit 0`,
      'fi',
      // pr create → empty stdout (no URL)
      `if [[ "$1" == "pr" && "$2" == "create" ]]; then echo ''; exit 0; fi`,
      'echo "unexpected gh call: $*" >&2',
      'exit 1',
    ].join('\n'),
    'utf8',
  );
  fs.chmodSync(gh, 0o755);
  return { binDir, PR_URL };
}

test('openPullRequest falls back to pr list when gh pr create stdout has no URL', (t) => {
  const { dir, repo, git } = makeRepoWithOrigin();
  const { binDir, PR_URL } = installFakeGhForCreateNoUrl(dir);
  assert.equal(git(repo, 'commit', '-q', '--allow-empty', '-m', 'feat: work').status, 0);
  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const result = prModule.openPullRequest({ repoRoot: repo, branch: BRANCH, base: 'main' });
  assert.equal(result.created, true, 'should report the PR as newly created');
  assert.equal(result.pr.url, PR_URL, 'pr.url should come from the fallback pr list');
  assert.equal(result.pr.number, 77);
});

/** Fake `gh` with separate answers for merged and open PR lists; logs every call. */
function installListGh(dir, { merged = '[]', open = '[]', mergedExit = 0 } = {}) {
  const binDir = path.join(dir, 'bin');
  const log = path.join(dir, 'gh.log');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'gh'), [
    '#!/usr/bin/env bash',
    `echo "$*" >> '${log}'`,
    'case "$*" in',
    `  *"--state merged"*) echo '${merged}'; exit ${mergedExit} ;;`,
    `  *"--state open"*) echo '${open}' ;;`,
    '  "pr create"*) echo "https://github.com/o/r/pull/9" ;;',
    '  "pr view"*) echo \'{"number":9,"state":"OPEN"}\' ;;',
    'esac',
    'exit 0',
  ].join('\n'), { mode: 0o755 });
  return { binDir, calls: () => fs.readFileSync(log, 'utf8') };
}

/** Commits on BRANCH, squash-merges it into main and moves main on over the same lines. */
function landLane({ repo, git }) {
  const ok = (...args) => {
    const result = git(repo, ...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = (text, message) => {
    fs.writeFileSync(path.join(repo, 'seed.txt'), text);
    ok('commit', '-qam', message);
  };
  commit('lane 1\n', 'lane 1');
  commit('lane 2\n', 'lane 2');
  const head = ok('rev-parse', 'HEAD');
  ok('checkout', '-q', 'main');
  ok('merge', '-q', '--squash', BRANCH);
  ok('commit', '-qm', 'lane (#1)');
  commit('rewritten later\n', 'newer work');
  ok('push', '-q', 'origin', 'main');
  ok('checkout', '-q', BRANCH);
  return { head, commit };
}

function withGh(t, fixture, answers) {
  const gh = installListGh(fixture.dir, answers);
  const previousPath = process.env.PATH;
  process.env.PATH = `${gh.binDir}${path.delimiter}${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  });
  return gh;
}

const mergedList = (head, isCrossRepository = false) => JSON.stringify([{ headRefOid: head, isCrossRepository }]);
const open = (repo) => prModule.openPullRequest({ repoRoot: repo, branch: BRANCH, base: 'main' });

test('a squash-merged branch is neither pushed nor given a second PR', (t) => {
  const fixture = makeRepoWithOrigin();
  const { head } = landLane(fixture);
  const gh = withGh(t, fixture, { merged: mergedList(head) });
  assert.throws(() => open(fixture.repo), { code: 'already-landed' });
  assert.doesNotMatch(gh.calls(), /pr create/);
  assert.equal(remoteSha(fixture.origin), BRANCH, 'the remote branch must not come back');
});

test('new work after the merge still gets a PR', (t) => {
  const fixture = makeRepoWithOrigin();
  const { head, commit } = landLane(fixture);
  commit('follow-up\n', 'follow-up');
  const gh = withGh(t, fixture, { merged: mergedList(head) });
  assert.equal(open(fixture.repo).created, true);
  assert.match(gh.calls(), /pr create/);
});

test("a fork's merged PR with the same branch name does not hide local work", (t) => {
  const fixture = makeRepoWithOrigin();
  const { head } = landLane(fixture);
  withGh(t, fixture, { merged: mergedList(head, true) });
  assert.equal(open(fixture.repo).created, true);
});

test('no PR is opened when GitHub cannot say what was merged', (t) => {
  const fixture = makeRepoWithOrigin();
  const { commit } = landLane(fixture);
  commit('follow-up\n', 'follow-up');
  const gh = withGh(t, fixture, { mergedExit: 1 });
  assert.throws(() => open(fixture.repo), { code: 'gh-list-failed' });
  assert.doesNotMatch(gh.calls(), /pr create/);
});
