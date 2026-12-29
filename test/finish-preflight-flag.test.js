const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { setTimeout: delay } = require('node:timers/promises');

// agent-branch-finish.sh parses --no-preflight/--preflight and
// --no-auto-promote/--auto-promote into *_RAW vars INSIDE the arg loop, then
// normalizes them to PREFLIGHT_ENABLED / AUTO_PROMOTE_DRAFT. The normalization
// MUST happen AFTER the loop — if it runs before (as the env-only defaults do),
// the flags are silently ignored (the bug this guards against: --no-preflight
// was inert). This is a text-ordering invariant, checked statically so it can't
// regress without a full finish run.
const script = fs.readFileSync(
  path.resolve(__dirname, '../package/gitguardex/templates/scripts/agent-branch-finish.sh'),
  'utf8',
);
const finishIndex = fs.readFileSync(
  path.resolve(__dirname, '../package/gitguardex/src/finish/index.js'),
  'utf8',
);

function assertNormalizedAfterFlag(rawAssign, normalizeFragment, label) {
  const flagIdx = script.indexOf(rawAssign);
  const normIdx = script.indexOf(normalizeFragment);
  assert.notEqual(flagIdx, -1, `${label}: flag assignment "${rawAssign}" must exist`);
  assert.notEqual(normIdx, -1, `${label}: normalization "${normalizeFragment}" must exist`);
  // Exactly one normalization (no stale pre-loop copy left behind).
  assert.equal(
    script.indexOf(normalizeFragment, normIdx + 1),
    -1,
    `${label}: normalization must appear exactly once (no pre-loop duplicate)`,
  );
  assert.ok(
    normIdx > flagIdx,
    `${label}: normalization must run AFTER the in-loop flag sets the RAW value, else the flag is ignored`,
  );
}

function extractPreflightResolver() {
  const functionStart = script.indexOf('resolve_preflight_script() {');
  const functionEnd = script.indexOf('\n}\n\n# Run the pre-flight', functionStart) + 2;
  assert.ok(functionStart >= 0 && functionEnd > functionStart, 'resolver function must be extractable');
  return script.slice(functionStart, functionEnd);
}

function extractPreflightFunctions() {
  const functionStart = script.indexOf('resolve_preflight_script() {');
  const functionEnd = script.indexOf('\n)\n\n# Persisted merge hold', functionStart) + 2;
  assert.ok(functionStart >= 0 && functionEnd > functionStart, 'preflight functions must be extractable');
  return script.slice(functionStart, functionEnd);
}

function commitAll(repoDir, message) {
  cp.execFileSync('git', ['add', '.'], { cwd: repoDir });
  cp.execFileSync('git', ['commit', '-m', message], {
    cwd: repoDir,
    env: {
      ...process.env,
      ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
      GUARDEX_ALLOW_CODEX_ON_NON_AGENT: '1',
    },
  });
}

test('--no-preflight is honored: PREFLIGHT_ENABLED normalized after the parse loop', () => {
  assertNormalizedAfterFlag(
    'PREFLIGHT_ENABLED_RAW="false"',
    'PREFLIGHT_ENABLED="$(normalize_bool "$PREFLIGHT_ENABLED_RAW"',
    'preflight',
  );
});

test('preflight snapshot detects restored index and Git metadata', (t) => {
  const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-snapshot-index-'));
  t.after(() => fs.rmSync(snapshot, { recursive: true, force: true }));
  const result = cp.spawnSync('bash', ['-ec', [
    extractPreflightFunctions(),
    'cd "$1"',
    'git init -q',
    'printf original > input',
    'git add input',
    'before="$(preflight_tracked_fingerprint . snapshot)"',
    'git update-index --chmod=+x input',
    '[[ "$(git ls-files --stage input)" == "100755 "* ]]',
    'git update-index --chmod=-x input',
    'after="$(preflight_tracked_fingerprint . snapshot)"',
    '[[ "${before%% *}" == "${after%% *}" ]]',
    '[[ "$before" != "$after" ]] || { echo "restored index passed snapshot guard" >&2; exit 1; }',
    'rm -f -- .git/info/exclude',
    'for metadata in shallow info/grafts info/exclude; do',
    '  mkdir -p .git/info',
    '  before="$(preflight_tracked_fingerprint . snapshot)"',
    '  printf "temporary\n" > ".git/$metadata"',
    '  rm -- ".git/$metadata"',
    '  after="$(preflight_tracked_fingerprint . snapshot)"',
    '  [[ "${before%% *}" == "${after%% *}" ]]',
    '  [[ "$before" != "$after" ]] || { echo "$metadata passed snapshot guard" >&2; exit 1; }',
    'done'
  ].join('\n'), 'snapshot-index-test', snapshot], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('preflight snapshot symlinks must resolve to pinned tracked files', (t) => {
  const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-snapshot-links-'));
  t.after(() => fs.rmSync(snapshot, { recursive: true, force: true }));
  const git = (...args) => cp.execFileSync('git', args, { cwd: snapshot, stdio: 'ignore' });
  git('init', '-q');
  fs.mkdirSync(path.join(snapshot, 'payload'));
  fs.writeFileSync(path.join(snapshot, 'payload/input'), 'tracked\n');
  fs.symlinkSync('payload/input', path.join(snapshot, 'linked-input'));
  fs.symlinkSync('../linked-input', path.join(snapshot, 'payload/link'));
  git('add', 'payload', 'linked-input');
  fs.symlinkSync('linked-input', path.join(snapshot, 'untracked-link'));

  const link = path.join(snapshot, 'alias');
  for (const [target, expected] of [
    ['payload/link', 0],
    ['generated', 1],
    ['.git/HEAD', 1],
    ['.git/../linked-input', 1],
    ['untracked-link', 1],
    ['payload', 1],
    ['alias', 1],
  ]) {
    fs.symlinkSync(target, link);
    git('add', 'alias');
    const result = cp.spawnSync('bash', ['-ec', [
      extractPreflightFunctions(),
      'preflight_tracked_fingerprint . snapshot',
    ].join('\n')], { cwd: snapshot, stdio: 'ignore' });
    assert.equal(result.status, expected, `snapshot alias to ${target}`);
    fs.unlinkSync(link);
  }
});

test('preflight snapshot preserves and fingerprints configured Git rule files', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-snapshot-exclude-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = cp.spawnSync('bash', ['-ec', [
    extractPreflightFunctions(),
    'mkdir live snapshot',
    'git -C live init -qb agent/exclude-fixture',
    'touch live/input',
    'git -C live add input',
    'git -C live -c user.name=test -c user.email=test@example.test -c commit.gpgsign=false commit -qm fixture',
    'printf "/generated\\n" > live/.git/info/exclude',
    'printf "/configured\\n" > live/.git/excludes',
    'printf "input fixture=enabled\\n" > live/.git/attributes',
    'git -C live config core.excludesFile .git/excludes',
    'git -C live config core.attributesFile "$PWD/live/.git/attributes"',
    'checkout_preflight_tree "$PWD/live" "$PWD/snapshot" "$(git rev-parse --local-env-vars)" "$(git -C live rev-parse HEAD)"',
    'git -C snapshot check-ignore -q -- generated',
    'git -C snapshot check-ignore -q -- configured',
    '[[ "$(git -C snapshot check-attr fixture -- input)" == "input: fixture: enabled" ]]',
    'live="$(preflight_tracked_fingerprint live)"',
    'private="$(preflight_tracked_fingerprint snapshot snapshot "$PWD/live")"',
    '[[ "$live" == "${private%% *}" ]]',
    'for rules in excludes attributes; do',
    '  printf "# changed\\n" >> "live/.git/$rules"',
    '  [[ "$(preflight_tracked_fingerprint live)" != "$live" ]]',
    '  sed -i.bak \'$d\' "live/.git/$rules"',
    'done'
  ].join('\n'), 'snapshot-exclude'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('preflight fingerprints changes to the default Git ignore and attributes files', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-default-git-rules-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = cp.spawnSync('bash', ['-ec', [
    extractPreflightFunctions(),
    'mkdir -p live snapshot "$XDG_CONFIG_HOME/git"',
    'git -C live init -q',
    'git -C live -c user.name=test -c user.email=test@example.test -c commit.gpgsign=false commit --allow-empty -qm fixture',
    'checkout_preflight_tree "$PWD/live" "$PWD/snapshot" "$(git rev-parse --local-env-vars)" "$(git -C live rev-parse HEAD)"',
    'baseline="$(preflight_tracked_fingerprint live)"',
    'for rule in ignore attributes; do',
    '  rules="$XDG_CONFIG_HOME/git/$rule"',
    '  printf "generated fixture\\n" > "$rules"',
    '  [[ "$(preflight_tracked_fingerprint live)" != "$baseline" ]] || { echo "ignored $rule change" >&2; exit 1; }',
    '  live="$(preflight_tracked_fingerprint live)"',
    '  private="$(preflight_tracked_fingerprint snapshot snapshot)"',
    '  [[ "$live" == "${private%% *}" ]]',
    '  rm -- "$rules"',
    'done',
  ].join('\n')], {
    cwd: root, encoding: 'utf8',
    env: { ...process.env, XDG_CONFIG_HOME: path.join(root, 'xdg'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
});

test('preflight snapshot preserves directory modes and filtered checkout bytes', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-snapshot-inputs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const live = path.join(root, 'live');
  const snapshot = path.join(root, 'snapshot');
  const env = {
    ...process.env,
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'filter.fixture.clean',
    GIT_CONFIG_VALUE_0: 'sed s/smudged/pointer/',
    GIT_CONFIG_KEY_1: 'filter.fixture.smudge',
    GIT_CONFIG_VALUE_1: 'sed s/pointer/smudged/',
    GIT_CONFIG_KEY_2: 'filter.marker.clean',
    GIT_CONFIG_VALUE_2: "tr -d '\\015'",
  };
  const git = (cwd, ...args) => cp.execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  for (const dir of [live, snapshot]) {
    fs.mkdirSync(dir);
    git(dir, 'init', '-qb', 'agent/filtered');
    fs.mkdirSync(path.join(dir, 'payload'));
    fs.writeFileSync(path.join(dir, '.gitattributes'), 'payload/input filter=fixture\n');
    fs.writeFileSync(path.join(dir, 'payload/input'), 'pointer\n');
    git(dir, 'add', '.');
  }
  fs.unlinkSync(path.join(live, 'payload/input'));
  git(live, 'checkout-index', 'payload/input');
  git(live, 'update-index', '--refresh');
  assert.equal(git(live, 'diff-files', '--name-only'), '');
  fs.chmodSync(path.join(live, 'payload'), 0o750);
  fs.chmodSync(live, 0o751);

  const result = cp.spawnSync('bash', ['-ec', [
    extractPreflightFunctions(),
    'live_fingerprint="$(preflight_tracked_fingerprint "$1")"',
    'snapshot_fingerprint="$(preflight_tracked_fingerprint "$2" snapshot "$1")"',
    '[[ "${snapshot_fingerprint%% *}" == "$live_fingerprint" ]]',
    '[[ "$(git -C "$2" check-attr filter -- payload/input)" == "payload/input: filter: fixture" ]]',
    'checked_fingerprint="$(preflight_tracked_fingerprint "$2" snapshot)"',
    '[[ "${checked_fingerprint#* }" == "${snapshot_fingerprint#* }" ]]',
    'original_head="$(git -C "$2" symbolic-ref HEAD)"',
    'git -C "$2" symbolic-ref HEAD refs/heads/temporary-check',
    'git -C "$2" symbolic-ref HEAD "$original_head"',
    'checked_fingerprint="$(preflight_tracked_fingerprint "$2" snapshot)"',
    '[[ "${checked_fingerprint#* }" != "${snapshot_fingerprint#* }" ]]'
  ].join('\n'), 'snapshot-test', live, snapshot], { env, encoding: 'utf8' });
  assert.equal(fs.statSync(snapshot).mode & 0o777, 0o751);
  assert.equal(fs.statSync(path.join(snapshot, 'payload')).mode & 0o777, 0o750);
  assert.equal(fs.readFileSync(path.join(snapshot, 'payload/input'), 'utf8'), 'smudged\n');
  assert.equal(result.status, 0, result.stderr);

  const check = path.join(live, 'check.sh');
  fs.writeFileSync(check, [
    '#!/usr/bin/env bash',
    '# guardex-preflight-cache-key-v2',
    '# guardex-preflight-cache-stable-inputs-v2',
    '[[ "$(cat payload/input)" == smudged ]] || exit 1',
    '[[ -z "$(git status --porcelain --untracked-files=no)" ]] || exit 1',
    'if [[ "${1:-}" == --guardex-preflight-cache-key ]]; then echo filtered; exit; fi',
    '[[ "$(git describe --tags --exact-match 2>/dev/null)" == fixture-v1 ]] || exit 1',
    'echo filtered > "$GUARDEX_PREFLIGHT_USED_KEY_FILE"'
  ].join('\n'), { mode: 0o755 });
  fs.appendFileSync(path.join(live, '.gitattributes'), 'check.sh filter=marker\n');
  fs.appendFileSync(path.join(live, '.git', 'info', 'exclude'), '\n.omx/\n');
  git(live, 'add', '.');
  git(live, '-c', 'user.name=Guardex Test', '-c', 'user.email=guardex@example.test', 'commit', '-qm', 'filtered preflight');
  git(live, 'tag', 'fixture-v1');
  const objects = path.join(live, '.git', 'objects');
  env.GIT_ALTERNATE_OBJECT_DIRECTORIES = path.join(root, 'alternate objects');
  fs.renameSync(objects, env.GIT_ALTERNATE_OBJECT_DIRECTORIES);
  fs.mkdirSync(objects);
  const checkTwice = () => cp.spawnSync('bash', ['-ec', [
    extractPreflightFunctions(),
    'finish_progress() { :; }',
    'PREFLIGHT_ENABLED=1 PREFLIGHT_REQUIRED=0 PREFLIGHT_CACHE_ENABLED=1 PREFLIGHT_SCRIPT_RAW=check.sh',
    'SOURCE_BRANCH=agent/filtered start_ref=HEAD',
    'run_preflight "$1"',
    'run_preflight "$1"'
  ].join('\n'), 'preflight-test', live], { env, encoding: 'utf8' });
  const withTag = checkTwice();
  assert.equal(withTag.status, 0, withTag.stderr);
  assert.match(withTag.stderr, /reusing cached successful result/i);
  git(live, 'config', 'core.filemode', 'false');
  fs.chmodSync(path.join(live, 'payload/input'), 0o755);
  const withLocalMode = checkTwice();
  assert.equal(withLocalMode.status, 0, withLocalMode.stderr);
  assert.match(withLocalMode.stderr, /reusing cached successful result/i);
  fs.writeFileSync(check, fs.readFileSync(check, 'utf8').replace(
    '# guardex-preflight-cache-stable-inputs-v2\n',
    '# guardex-preflight-cache-stable-inputs-v2\r\n'
  ));
  git(live, 'add', '--', 'check.sh');
  assert.equal(git(live, 'diff', '--cached', '--name-only'), '');
  const withFilteredMarker = checkTwice();
  assert.equal(withFilteredMarker.status, 0, withFilteredMarker.stderr);
  assert.match(withFilteredMarker.stderr, /reusing cached successful result/i);
  git(live, 'tag', '-d', 'fixture-v1');
  const withoutTag = checkTwice();
  assert.equal(withoutTag.status, 1, withoutTag.stderr);
  assert.doesNotMatch(withoutTag.stderr, /reusing cached successful result/i);
});

test('preflight snapshot preserves effective write access for files and directories', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-snapshot-writable-'));
  const live = path.join(root, 'live');
  const snapshot = path.join(root, 'snapshot');
  t.after(() => {
    for (const dir of [live, snapshot]) {
      for (const name of ['denied', 'allowed']) fs.chmodSync(path.join(dir, name), 0o755);
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const dir of [live, snapshot]) {
    fs.mkdirSync(dir);
    cp.execFileSync('git', ['init', '-q', dir], { stdio: 'ignore' });
    for (const name of ['denied', 'allowed']) {
      fs.mkdirSync(path.join(dir, name));
      fs.writeFileSync(path.join(dir, name, 'input'), 'tracked\n');
    }
    cp.execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  }
  fs.chmodSync(path.join(live, 'allowed', 'input'), 0o444);
  fs.chmodSync(path.join(live, 'allowed'), 0o555);

  // Model access through a different owner or group without requiring chown.
  const functions = extractPreflightFunctions().replace('\nsource_root =', [
    '',
    'access = os.access',
    'def fixture_access(path, mode):',
    '    if mode == os.W_OK:',
    '        relative = os.path.relpath(path, os.fsencode(os.environ["LIVE"]))',
    '        directory = relative.split(b"/", 1)[0]',
    '        if directory in (b"denied", b"allowed"):',
    '            return directory == b"allowed"',
    '        if os.getcwd() == os.environ["SNAPSHOT"] and directory == b"..":',
    '            return bool(os.stat(path).st_mode & stat.S_IWUSR)',
    '    return access(path, mode)',
    'os.access = fixture_access',
    'source_root ='
  ].join('\n'));
  const result = cp.spawnSync('bash', ['-ec', [
    functions,
    'live_fingerprint="$(preflight_tracked_fingerprint "$LIVE")"',
    'snapshot_fingerprint="$(preflight_tracked_fingerprint "$1" snapshot "$LIVE")"',
    '[[ "${snapshot_fingerprint%% *}" == "$live_fingerprint" ]]',
    '[[ "$(preflight_tracked_fingerprint "$1" snapshot)" == "$snapshot_fingerprint" ]]'
  ].join('\n'), 'snapshot-write-access', snapshot], {
    env: { ...process.env, LIVE: fs.realpathSync(live), SNAPSHOT: fs.realpathSync(snapshot) },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
  });
  assert.equal(result.status, 0, result.stderr);
  for (const suffix of ['', '/input']) {
    assert.equal(fs.statSync(path.join(snapshot, `denied${suffix}`)).mode & 0o200, 0, `denied${suffix}`);
    assert.equal(fs.statSync(path.join(snapshot, `allowed${suffix}`)).mode & 0o200, 0o200, `allowed${suffix}`);
  }
});

test('live key-only preflight keeps the checkout clean with an in-tree TMPDIR', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-live-attestation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, 'worktree');
  const check = path.join(root, 'check.sh');
  const probes = path.join(root, 'probes');
  cp.execFileSync('git', ['init', '-q', worktree], { stdio: 'ignore' });
  fs.mkdirSync(path.join(worktree, 'temp'));
  fs.mkdirSync(path.join(root, 'external'));
  fs.symlinkSync(path.join(worktree, 'temp'), path.join(root, 'alias'));
  fs.writeFileSync(check, [
    '#!/usr/bin/env bash',
    '# guardex-preflight-cache-key-v2',
    '[[ -z "$(git status --porcelain --untracked-files=all)" ]] || exit 1',
    'if [[ "${1:-}" == --guardex-preflight-cache-key ]]; then',
    '  echo probe >> "$PROBES"',
    '  [[ "${MUTATE:-0}" != 1 ]] || touch untracked-input',
    '  echo key',
    'else',
    '  [[ -f "$GUARDEX_PREFLIGHT_USED_KEY_FILE" ]] || exit 1',
    '  if [[ "$TMPDIR" == ../external ]]; then',
    '    [[ "$GUARDEX_PREFLIGHT_USED_KEY_FILE" == "$EXTERNAL_DIR/"* ]] || exit 1',
    '  fi',
    '  echo key > "$GUARDEX_PREFLIGHT_USED_KEY_FILE"',
    'fi'
  ].join('\n'), { mode: 0o755 });
  for (const [tmpdir, mutate] of [['temp', '0'], ['../alias', '0'], ['../external', '0'], ['../external', '1']]) {
    fs.writeFileSync(probes, '');
    const result = cp.spawnSync('bash', ['-ec', [
      extractPreflightFunctions(),
      'finish_progress() { :; }',
      'preflight_revision() { printf "head\\nbase\\n"; }',
      'PREFLIGHT_ENABLED=1 PREFLIGHT_REQUIRED=0 PREFLIGHT_CACHE_ENABLED=1 PREFLIGHT_SCRIPT_RAW="$2"',
      'run_preflight "$1"'
    ].join('\n'), 'live-attestation', worktree, check], {
      cwd: worktree,
      env: {
        ...process.env,
        TMPDIR: tmpdir,
        MUTATE: mutate,
        PROBES: probes,
        EXTERNAL_DIR: fs.realpathSync(path.join(root, 'external'))
      },
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
    });
    if (mutate === '1') {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /changed during the key probe/i);
      assert.equal(fs.readFileSync(probes, 'utf8'), 'probe\n');
      continue;
    }
    assert.equal(result.status, 0, `${tmpdir}: ${result.stderr}`);
    assert.equal(fs.readFileSync(probes, 'utf8'), 'probe\nprobe\n', tmpdir);
    assert.deepEqual(fs.readdirSync(path.resolve(worktree, tmpdir)), [], tmpdir);
  }
});

test('deepening a shallow checkout invalidates the preflight receipt without changing HEAD', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-preflight-shallow-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin');
  const live = path.join(root, 'live');
  const counts = path.join(root, 'counts');
  const git = (cwd, ...args) => cp.execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(root, 'init', '-qb', 'main', origin);
  git(origin, 'config', 'user.name', 'Guardex Test');
  git(origin, 'config', 'user.email', 'guardex@example.test');
  fs.writeFileSync(path.join(origin, 'history.txt'), 'parent\n');
  commitAll(origin, 'parent');
  fs.writeFileSync(path.join(origin, 'check.sh'), [
    '#!/usr/bin/env bash',
    '# guardex-preflight-cache-key-v2',
    '# guardex-preflight-cache-stable-inputs-v2',
    'if [[ "${1:-}" == --guardex-preflight-cache-key ]]; then echo history; exit; fi',
    'git rev-list --count HEAD >> "$PREFLIGHT_COUNTS" || exit 1',
    'echo history > "$GUARDEX_PREFLIGHT_USED_KEY_FILE"'
  ].join('\n'), { mode: 0o755 });
  commitAll(origin, 'preflight');
  git(root, 'clone', '-q', '--no-local', '--depth=1', origin, live);
  const head = git(live, 'rev-parse', 'HEAD');
  const run = () => cp.spawnSync('bash', ['-ec', [
    extractPreflightFunctions(),
    'finish_progress() { :; }',
    'PREFLIGHT_ENABLED=1 PREFLIGHT_REQUIRED=0 PREFLIGHT_CACHE_ENABLED=1 PREFLIGHT_SCRIPT_RAW=check.sh',
    'SOURCE_BRANCH=agent/history start_ref=HEAD',
    'run_preflight "$1"',
    'run_preflight "$1"'
  ].join('\n'), 'preflight-test', live], {
    encoding: 'utf8',
    env: { ...process.env, PREFLIGHT_COUNTS: counts }
  });
  const shallow = run();
  assert.equal(shallow.status, 0, shallow.stderr);
  assert.equal(fs.readFileSync(counts, 'utf8'), '1\n');
  git(live, 'fetch', '-q', '--unshallow');
  assert.equal(git(live, 'rev-parse', 'HEAD'), head);
  const deep = run();
  assert.equal(deep.status, 0, deep.stderr);
  assert.equal(fs.readFileSync(counts, 'utf8'), '1\n2\n');
});

test('overlapping preflight verifies only the pinned revision and never publishes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-overlap-preflight-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'work');
  fs.mkdirSync(repoDir);
  const env = {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: '/dev/null',
    PREFLIGHT_COUNTER: path.join(root, 'counter')
  };
  // Only the cases simulating generated progress should strip their event IDs.
  delete env.GUARDEX_FINISH_INTERNAL_EVENTS;
  const git = (...args) =>
    cp.execFileSync('git', args, { cwd: repoDir, env, encoding: 'utf8' }).trim();
  git('init', '-qb', 'main');
  git('config', 'user.name', 'Guardex Test');
  git('config', 'user.email', 'guardex@example.test');
  fs.mkdirSync(path.join(repoDir, 'scripts'));
  const trackedInput = path.join(repoDir, 'tracked-input');
  fs.writeFileSync(trackedInput, 'committed input');
  fs.mkdirSync(path.join(repoDir, 'payload'));
  fs.writeFileSync(path.join(repoDir, 'payload', 'value'), 'rejected');
  fs.writeFileSync(
    path.join(repoDir, '.gitattributes'),
    '.gitattributes text eol=lf\nscripts/agent-preflight.sh text eol=lf\ntracked-input text eol=lf\n'
  );
  const preflightPath = path.join(repoDir, 'scripts/agent-preflight.sh');
  const stableInputMarker = '# guardex-preflight-cache-stable-inputs-v2';
  fs.writeFileSync(
    preflightPath,
    [
      '#!/usr/bin/env bash',
      '# guardex-preflight-cache-key-v2',
      stableInputMarker,
      'if [[ -n "${PREFLIGHT_VERIFY_GIT_WORKTREE:-}" ]]; then',
      '  [[ "$(git -C scripts rev-parse --show-toplevel)" == "$PWD" ]] || exit 79',
      'fi',
      'if [[ "${1:-}" == --guardex-preflight-cache-key ]]; then',
      '  if [[ "${PREFLIGHT_PATCH_SNAPSHOT:-}" == probe ]]; then printf corrected > tracked-input; fi',
      '  if [[ "${PREFLIGHT_OUTPUT_MODE:-}" == mutate && -f output/nested/value ]]; then',
      '    printf edited > output/nested/value',
      '    printf before > output/nested/value',
      '  fi',
      '  if [[ -n "${PREFLIGHT_ROOT_PROBE:-}" && -f "$PREFLIGHT_ROOT_PROBE" ]]; then',
      '    case "$(cat "$PREFLIGHT_ROOT_PROBE")" in',
      '      confirm) echo transient > "$PREFLIGHT_ROOT_PROBE" ;;',
      '      transient) touch root-input && rm root-input ;;',
      '      *) touch root-input ;;',
      '    esac',
      '  fi',
      '  if [[ -n "${PREFLIGHT_PROBE_FAIL:-}" && -f "$PREFLIGHT_PROBE_FAIL" ]]; then exit 75; fi',
      '  if [[ -n "${PREFLIGHT_INPUT:-}" ]]; then',
      '    if [[ -n "${PREFLIGHT_PROBE_RACE:-}" && -f "$PREFLIGHT_PROBE_RACE" ]]; then',
      '      if [[ -s "$PREFLIGHT_PROBE_RACE" ]]; then',
      '        : > "$PREFLIGHT_PROBE_RACE"',
      '      else',
      '        rm -- "$PREFLIGHT_PROBE_RACE"',
      '        printf "%s\\n" "${PREFLIGHT_RACE_VALUE:-1}" > "$PREFLIGHT_INPUT"',
      '      fi',
      '    fi',
      '    git hash-object --no-filters "$PREFLIGHT_INPUT" || exit 1',
      '  else echo fixture-v1; fi',
      '  exit $?',
      'fi',
      '[[ ! -v GUARDEX_FINISH_PREFLIGHT_ONLY ]] || exit 77',
      '[[ "${GUARDEX_FINISH_RUN_ID:-}" == "${PREFLIGHT_EXPECTED_RUN_ID:-}" && "${GUARDEX_FINISH_EVENT_FILE:-}" == "${PREFLIGHT_EXPECTED_EVENT_FILE:-}" ]] || exit 78',
      'if [[ -n "${PREFLIGHT_OUTPUT_MODE:-}" ]]; then',
      '  mkdir -p output/nested && printf before > output/nested/value || exit 1',
      'fi',
      'if [[ -n "${PREFLIGHT_ATTESTATION_DIR:-}" ]]; then',
      '  [[ "${GUARDEX_PREFLIGHT_USED_KEY_FILE:-}" == /*/guardex-preflight-key.* &&',
      '    "$(cd -- "${GUARDEX_PREFLIGHT_USED_KEY_FILE%/*}" && pwd -P)" == "$PREFLIGHT_ATTESTATION_DIR" ]] || exit 1',
      'fi',
      'status="${PREFLIGHT_EXIT:-0}"',
      'if [[ -n "${PREFLIGHT_INPUT:-}" ]]; then',
      '  if [[ -n "${PREFLIGHT_PROBE_RACE:-}" && -f "$PREFLIGHT_PROBE_RACE" ]]; then',
      '    rm -- "$PREFLIGHT_PROBE_RACE"',
      '    printf "1\\n" > "$PREFLIGHT_INPUT"',
      '  fi',
      '  if [[ -n "${PREFLIGHT_ABA:-}" && -f "$PREFLIGHT_ABA" ]]; then',
      '    rm -- "$PREFLIGHT_ABA"',
      '    original="$(cat "$PREFLIGHT_INPUT")"',
      '    printf "0\\n" > "$PREFLIGHT_INPUT"',
      '  fi',
      '  input="$(cat "$PREFLIGHT_INPUT")"; status="$input"',
      '  if [[ -v original ]]; then printf "%s\\n" "$original" > "$PREFLIGHT_INPUT"; fi',
      '  if [[ -n "${PREFLIGHT_CHANGE_WITHOUT_ATTESTATION:-}" ]]; then',
      '    printf "1\\n" > "$PREFLIGHT_INPUT"',
      '  elif [[ -n "${GUARDEX_PREFLIGHT_USED_KEY_FILE:-}" ]]; then',
      '    printf "%s\\n" "$input" | git hash-object --stdin > "$GUARDEX_PREFLIGHT_USED_KEY_FILE"',
      '  fi',
      'elif [[ -n "${GUARDEX_PREFLIGHT_USED_KEY_FILE:-}" ]]; then',
      '  echo fixture-v1 > "$GUARDEX_PREFLIGHT_USED_KEY_FILE"',
      'fi',
      'if [[ -n "${PREFLIGHT_TRACKED_CHECK:-}" ]]; then [[ "$(cat tracked-input)" == "expected" ]] || status=1; fi',
      'case "${PREFLIGHT_PATCH_SNAPSHOT:-}" in',
      '  fresh|restore)',
      '    original="$(cat tracked-input)"',
      '    printf corrected > tracked-input',
      '    [[ "$(cat tracked-input)" == corrected ]] || status=1',
      '    if [[ "$PREFLIGHT_PATCH_SNAPSHOT" == restore ]]; then printf "%s" "$original" > tracked-input; fi ;;',
      '  base)',
      '    ref=refs/guardex/preflight-base',
      '    original="$(git rev-parse "$ref")" || exit 1',
      '    git update-ref "$ref" HEAD "$original" || exit 1',
      '    [[ "$(git rev-parse "$ref")" != "$original" ]] || exit 1',
      '    git update-ref "$ref" "$original" HEAD || exit 1 ;;',
      'esac',
      'if [[ -n "${PREFLIGHT_CRLF_CHECK:-}" ]]; then [[ "$(cat checkout-input)" == $\'expected\\r\' ]] || status=1; fi',
      'if [[ -n "${PREFLIGHT_LIVE_ROOT:-}" && "$PWD" == "$PREFLIGHT_LIVE_ROOT" ]]; then status=1; fi',
      'if [[ -n "${PREFLIGHT_SUBMODULE_CHECK:-}" ]]; then',
      '  [[ "$(cat nested/input)" == committed && "$(git -C nested rev-parse --show-toplevel)" == "$PWD/nested" ]] || status=1',
      'fi',
      'if [[ -n "${PREFLIGHT_LIVE_PAYLOAD:-}" ]]; then',
      '  mv "$PREFLIGHT_LIVE_PAYLOAD" "$PREFLIGHT_BACKUP" || exit 80',
      '  mkdir "$PREFLIGHT_LIVE_PAYLOAD" || exit 81',
      '  echo accepted > "$PREFLIGHT_LIVE_PAYLOAD/value"',
      '  [[ "$(cat payload/value)" == accepted ]] || status=1',
      '  rm -r -- "$PREFLIGHT_LIVE_PAYLOAD" && mv "$PREFLIGHT_BACKUP" "$PREFLIGHT_LIVE_PAYLOAD" || exit 82',
      'fi',
      'if [[ -n "${PREFLIGHT_TOUCH_LIVE:-}" ]]; then touch "$PREFLIGHT_TOUCH_LIVE"; fi',
      'if [[ -n "${PREFLIGHT_PROBE_FAIL:-}" ]]; then touch "$PREFLIGHT_PROBE_FAIL"; fi',
      'if [[ -n "${PREFLIGHT_RETRY:-}" && ! -s "$PREFLIGHT_COUNTER" ]]; then status=1; fi',
      'echo checked >> "$PREFLIGHT_COUNTER"',
      'while [[ -n "${PREFLIGHT_RELEASE:-}" && ! -f "$PREFLIGHT_RELEASE" ]]; do sleep 0.05; done',
      'exit "$status"',
      ''
    ].join('\n'),
    { mode: 0o755 }
  );
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  git('remote', 'add', 'origin', '.');
  git('fetch', '-q', 'origin');
  git('switch', '-qc', 'agent/overlap');
  git('commit', '-qm', 'source', '--allow-empty');
  const head = git('rev-parse', 'HEAD');
  const args = [
    path.resolve(__dirname, '../package/gitguardex/templates/scripts/agent-branch-finish.sh'),
    '--branch',
    'agent/overlap',
    '--base',
    'main',
    '--via-pr',
    '--cleanup'
  ];
  const options = (extra) => ({
    cwd: repoDir,
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      ...env,
      GUARDEX_FINISH_GATE_DONE: '1',
      GUARDEX_FINISH_PREFLIGHT_ONLY: '1',
      GUARDEX_FINISH_REVIEWED_HEAD: head,
      GUARDEX_FINISH_REVIEWED_BASE: base,
      ...extra
    }
  });
  const run = (extra = {}) => cp.spawnSync('bash', ['-C', ...args], options(extra));
  assert.notEqual(run({ GUARDEX_FINISH_REVIEWED_HEAD: base }).status, 0);
  assert.equal(fs.existsSync(env.PREFLIGHT_COUNTER), false);
  assert.equal(run({ GUARDEX_FINISH_PREFLIGHT_CACHE: '0' }).status, 0);
  assert.equal(fs.existsSync(env.PREFLIGHT_COUNTER), false);
  const eventFile = path.join(root, 'finish.jsonl');
  const failed = run({
    PREFLIGHT_EXIT: '143',
    GUARDEX_FINISH_CHECKLIST: '1',
    GUARDEX_FINISH_EVENT_FILE: eventFile,
    GUARDEX_FINISH_RUN_ID: 'finish-test',
    PREFLIGHT_EXPECTED_RUN_ID: 'finish-test',
    PREFLIGHT_EXPECTED_EVENT_FILE: eventFile,
    GUARDEX_FINISH_EVENT_BRANCH: 'agent/overlap',
    GUARDEX_FINISH_EVENT_BASE: 'main'
  });
  assert.equal(failed.status, 1, failed.stderr);
  const events = fs.readFileSync(eventFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(({ stage, state }) => [stage, state]), [
    ['preflight', 'running'],
    ['preflight', 'failed']
  ]);
  assert.deepEqual(events.at(-1).recovery, {
    outcome: 'failed',
    reason: 'preflight exited with status 143',
    nextAction: 'Inspect the local check output and correct the failure before retrying finish.'
  });
  const passed = run();
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(run().stderr, /reusing cached successful result/i);
  assert.equal(fs.readFileSync(env.PREFLIGHT_COUNTER, 'utf8'), 'checked\nchecked\n');
  assert.equal(git('rev-parse', 'main'), base);
  assert.equal(git('rev-parse', 'agent/overlap'), head);

  await t.test('an external stable-input preflight refuses to run without a private checkout', () => {
    const external = path.join(root, 'external-preflight.sh');
    const invocation = path.join(root, 'external-invocation');
    fs.writeFileSync(
      external,
      `#!/usr/bin/env bash\n# guardex-preflight-cache-key-v2\n${stableInputMarker}\ntouch "$PREFLIGHT_INVOCATION"\necho fixture-v1\n`,
      { mode: 0o755 }
    );
    const result = run({ GUARDEX_FINISH_PREFLIGHT_SCRIPT: external, PREFLIGHT_INVOCATION: invocation });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /could not prepare a stable-input private checkout/i);
    assert.equal(fs.existsSync(invocation), false);
  });

  await t.test('a probe or fresh check cannot approve changes to pinned snapshot inputs', () => {
    for (const mode of ['probe', 'fresh', 'restore', 'base']) {
      const result = run({ PREFLIGHT_PATCH_SNAPSHOT: mode });
      assert.equal(result.status, 1, `${mode}: ${result.stderr}`);
      assert.match(result.stderr, /snapshot.*changed/i);
      assert.equal(fs.readFileSync(trackedInput, 'utf8'), 'committed input');
    }
  });

  await t.test('inherited core.worktree cannot redirect private preflight Git commands', () => {
    const configPath = path.join(root, 'worktree-config');
    git('config', '--file', configPath, 'core.worktree', repoDir);
    for (const scope of ['GLOBAL', 'SYSTEM']) {
      const extra = {
        [`GIT_CONFIG_${scope}`]: configPath,
        GIT_CONFIG_NOSYSTEM: '0',
        PREFLIGHT_VERIFY_GIT_WORKTREE: '1'
      };
      const first = run(extra);
      assert.equal(first.status, 0, first.stderr);
      const second = run(extra);
      assert.equal(second.status, 0, second.stderr);
      assert.match(second.stderr, /reusing cached successful result/i);
    }
  });

  await t.test('the final key probe cannot rewrite nested check outputs', () => {
    const changed = run({ PREFLIGHT_OUTPUT_MODE: 'mutate' });
    assert.equal(changed.status, 1, changed.stderr);
    assert.match(changed.stderr, /snapshot changed during the key probe/i);
    for (let attempt = 0; attempt < 2; attempt++) {
      const readOnly = run({ PREFLIGHT_OUTPUT_MODE: 'read-only' });
      assert.equal(readOnly.status, 0, readOnly.stderr);
      assert.doesNotMatch(readOnly.stderr, /reusing cached successful result/i);
    }
  });

  await t.test('a key probe cannot add root-level inputs on a cache hit or miss', () => {
    const arm = path.join(root, 'root-probe');
    const extra = { PREFLIGHT_ROOT_PROBE: arm };
    const before = fs.readFileSync(env.PREFLIGHT_COUNTER, 'utf8');
    fs.writeFileSync(arm, 'create');
    const miss = run(extra);
    assert.equal(miss.status, 1, miss.stderr);
    assert.match(miss.stderr, /snapshot.*changed/i);
    fs.unlinkSync(arm);
    assert.equal(run(extra).status, 0);
    assert.match(run(extra).stderr, /reusing cached successful result/i);
    for (const mode of ['create', 'confirm']) {
      fs.writeFileSync(arm, mode);
      const hit = run(extra);
      assert.equal(hit.status, 1, hit.stderr);
      assert.match(hit.stderr, /snapshot.*changed/i);
    }
    assert.equal(fs.readFileSync(env.PREFLIGHT_COUNTER, 'utf8'), before + 'checked\n');
  });

  await t.test('a temporary live directory swap cannot pass a pinned preflight', () => {
    const livePayload = path.join(repoDir, 'payload');
    const extra = {
      PREFLIGHT_LIVE_PAYLOAD: livePayload,
      PREFLIGHT_BACKUP: path.join(root, 'saved-payload'),
    };
    const result = run(extra);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /pre-flight failed/i);
    assert.equal(fs.readFileSync(path.join(livePayload, 'value'), 'utf8'), 'rejected');
    assert.equal(run(extra).status, 1, 'a later finish cannot reuse a pass for the substituted bytes');
  });

  await t.test('a timestamp-only change does not invalidate pinned bytes', () => {
    const extra = { PREFLIGHT_TOUCH_LIVE: trackedInput };
    const result = run(extra);
    assert.equal(result.status, 0, result.stderr);
    const repeat = run(extra);
    assert.equal(repeat.status, 0, repeat.stderr);
    assert.match(repeat.stderr, /reusing cached successful result/i);
  });

  await t.test('a fresh pass cannot accept a changed external key without attestation', () => {
    const input = path.join(root, 'unattested-external-input');
    fs.writeFileSync(input, '0\n');
    const result = run({ PREFLIGHT_INPUT: input, PREFLIGHT_CHANGE_WITHOUT_ATTESTATION: '1' });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /pre-flight inputs changed/i);
  });

  const fallbackBin = path.join(root, 'fallback-bin');
  fs.mkdirSync(fallbackBin);
  fs.writeFileSync(path.join(fallbackBin, 'flock'), '#!/bin/sh\nexit 127\n', { mode: 0o755 });
  const pythonFlock = cp.spawnSync('python3', ['-I', '-c', 'import fcntl; assert callable(fcntl.flock)'], { env }).status === 0;
  const ignoredInput = path.join(repoDir, 'ignored-input');
  fs.appendFileSync(path.join(repoDir, '.git/info/exclude'), '\nignored-input\n');
  const mutablePreflight = {
    GUARDEX_FINISH_PREFLIGHT_SCRIPT: path.join(root, 'mutable-preflight.sh'),
    PREFLIGHT_INPUT: ignoredInput
  };
  fs.writeFileSync(
    mutablePreflight.GUARDEX_FINISH_PREFLIGHT_SCRIPT,
    fs.readFileSync(preflightPath, 'utf8').replace(`${stableInputMarker}\n`, ''),
    { mode: 0o755 }
  );
  await t.test('an external key-only script attests in TMPDIR without a receipt lock', () => {
    fs.writeFileSync(env.PREFLIGHT_COUNTER, '');
    fs.writeFileSync(ignoredInput, '0\n');
    const external = mutablePreflight.GUARDEX_FINISH_PREFLIGHT_SCRIPT;
    const original = fs.readFileSync(external, 'utf8');
    fs.writeFileSync(external, original.replace('# guardex-preflight-cache-key-v2\n', '# guardex-preflight-cache-key-v2\r\n'));
    const attestationDir = path.join(root, 'attestation');
    fs.mkdirSync(attestationDir);
    const result = cp.spawnSync('bash', ['-c', [
      extractPreflightFunctions(),
      'cd "$1" || exit 1',
      'finish_progress() { :; }',
      'PREFLIGHT_ENABLED=1 PREFLIGHT_REQUIRED=0 PREFLIGHT_CACHE_ENABLED=1',
      'SOURCE_BRANCH=agent/overlap start_ref=main PREFLIGHT_SCRIPT_RAW="$2"',
      'preflight_lock() { printf "unexpected receipt lock\\n" >&2; return 200; }',
      'mktemp() { [[ "$1" != /tmp/guardex-preflight-key.* ]] && command mktemp "$@"; }',
      'run_preflight "$1"'
    ].join('\n'), 'external-key', repoDir, mutablePreflight.GUARDEX_FINISH_PREFLIGHT_SCRIPT],
    {
      env: {
        ...env,
        PREFLIGHT_INPUT: ignoredInput,
        PREFLIGHT_ATTESTATION_DIR: fs.realpathSync(attestationDir),
        TMPDIR: '../attestation'
      },
      encoding: 'utf8',
      timeout: 5000
    });
    fs.writeFileSync(external, original);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /unexpected receipt lock|waiting for concurrent preflight/i);
    assert.equal(fs.readFileSync(env.PREFLIGHT_COUNTER, 'utf8'), 'checked\n');
    assert.deepEqual(fs.readdirSync(attestationDir), []);
  });
  await t.test('a temporary directory inside the worktree still allows receipt reuse', () => {
    const tmpDir = path.join(repoDir, 'preflight-tmp');
    fs.mkdirSync(tmpDir);
    try {
      const extra = { TMPDIR: tmpDir };
      const first = run(extra);
      assert.equal(first.status, 0, first.stderr);
      const second = run(extra);
      assert.equal(second.status, 0, second.stderr);
      assert.match(second.stderr, /reusing cached successful result/i);
    } finally {
      fs.rmdirSync(tmpDir);
    }
  });
  await t.test('a temporary directory outside the worktree may end with a newline', () => {
    const tmpDir = path.join(root, 'preflight-tmp\n');
    fs.mkdirSync(tmpDir);
    const result = run({ TMPDIR: tmpDir });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(fs.readdirSync(tmpDir), []);
  });
  for (const [exit, waiterExit, fallback, worktreeChange, changedInput, retry, distinctKey] of [
    ['0', '0', false, false],
    ['1', '1', false, false],
    ['1', '0', false, false],
    ['0', '1', false, false],
    ['0', '0', true, false],
    ['0', '0', false, 'untracked'],
    ['0', '0', false, 'tracked'],
    ['0', '0', false, 'hidden'],
    ['0', '1', false, false, true],
    ['1', '0', false, false, false, true],
    ['0', '1', false, false, true, false, true]
  ]) {
    await t.test(
      `concurrent preflight: owner=${exit} waiter=${waiterExit} fallback=${fallback} worktreeChange=${worktreeChange} changedInput=${!!changedInput} retry=${!!retry} distinctKey=${!!distinctKey}`,
      { skip: fallback && !pythonFlock },
      async () => {
        git('commit', '-qm', `concurrent ${exit}`, '--allow-empty');
        const revision = git('rev-parse', 'HEAD');
        const release = path.join(root, `release-${revision}`);
        fs.writeFileSync(env.PREFLIGHT_COUNTER, '');
        if (changedInput) fs.writeFileSync(ignoredInput, '0\n');
        const count = () => fs.readFileSync(env.PREFLIGHT_COUNTER, 'utf8').split('\n').length - 1;
        const processes = [];
        const start = (preflightExit) => {
          const state = { stderr: '' };
          state.done = new Promise((resolve) => {
            const child = cp.execFile(
              'bash',
              args,
              options({
                GUARDEX_FINISH_REVIEWED_HEAD: revision,
                ...(!worktreeChange ? {
                  GUARDEX_FINISH_INTERNAL_EVENTS: '1',
                  GUARDEX_FINISH_RUN_ID: `overlap-${processes.length}`,
                  GUARDEX_FINISH_EVENT_FILE: path.join(root, `overlap-${processes.length}.jsonl`)
                } : {}),
                PREFLIGHT_RELEASE: release,
                PREFLIGHT_EXIT: retry || changedInput ? '0' : preflightExit,
                ...(changedInput ? { PREFLIGHT_INPUT: ignoredInput } : {}),
                ...(retry ? { PREFLIGHT_RETRY: '1' } : {}),
                ...(fallback ? { PATH: `${fallbackBin}${path.delimiter}${env.PATH}` } : {})
              }),
              (error) => resolve(error ? error.code : 0)
            );
            child.stderr.on('data', (chunk) => {
              state.stderr += chunk;
            });
          });
          processes.push(state.done);
          return state;
        };
        const waitFor = async (predicate) => {
          for (let i = 0; i < 200 && !predicate(); i += 1) await delay(25);
          assert.ok(predicate(), 'timed out waiting for concurrent preflight');
        };
        try {
          const first = start(exit);
          await waitFor(() => count() === 1);
          if (distinctKey) fs.writeFileSync(ignoredInput, '1\n');
          const second = start(waiterExit);
          await waitFor(
            () => /waiting for concurrent preflight/i.test(second.stderr) || count() > 1
          );
          const independent = distinctKey || (!changedInput && !retry && exit !== waiterExit);
          assert.equal(count(), independent ? 2 : 1,
            independent ? 'different inputs must not wait behind the owner' : 'matching inputs must share the lock');
          if (worktreeChange === 'untracked') fs.writeFileSync(path.join(repoDir, 'new-input'), 'new preflight input');
          if (worktreeChange === 'tracked') fs.writeFileSync(trackedInput, 'edited input');
          if (worktreeChange === 'hidden') {
            git('update-index', '--assume-unchanged', path.basename(trackedInput));
            fs.writeFileSync(trackedInput, 'edited input');
          }
          if (changedInput) fs.writeFileSync(ignoredInput, '1\n');
          fs.writeFileSync(release, '');
          // Finish still refuses to publish or prune a reviewed worktree with local changes.
          assert.deepEqual(
            await Promise.all(processes),
            worktreeChange || changedInput ? [1, 1] : [Number(exit), Number(waiterExit)]
          );
          if (changedInput) {
            assert.match(first.stderr, /pre-flight inputs changed/i);
            if (!distinctKey) assert.match(second.stderr, /pre-flight inputs changed/i);
          }
          const retriedAfterFailure = !worktreeChange && !changedInput && (exit !== '0' || waiterExit !== '0');
          assert.equal(count(), independent || retriedAfterFailure ? 2 : 1);
          if (exit === waiterExit && exit === '1') {
            const retry = run({ GUARDEX_FINISH_REVIEWED_HEAD: revision });
            assert.equal(retry.status, 0, retry.stderr);
            assert.equal(count(), 3, 'a subsequent finish can retry a failed preflight');
          }
        } finally {
          fs.writeFileSync(release, '');
          await Promise.all(processes);
          if (worktreeChange === 'untracked') fs.rmSync(path.join(repoDir, 'new-input'), { force: true });
          if (worktreeChange === 'hidden') git('update-index', '--no-assume-unchanged', path.basename(trackedInput));
          if (worktreeChange === 'tracked' || worktreeChange === 'hidden') fs.writeFileSync(trackedInput, 'committed input');
        }
      }
    );
  }
  await t.test('distinct exact inputs keep both successful receipts', () => {
    fs.writeFileSync(env.PREFLIGHT_COUNTER, '');
    const revision = git('rev-parse', 'HEAD');
    for (const [variant, reused] of [['a', false], ['b', false], ['a', true], ['b', true]]) {
      const result = run({ GUARDEX_FINISH_REVIEWED_HEAD: revision, PREFLIGHT_VARIANT: variant });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(/reusing cached successful result/i.test(result.stderr), reused, result.stderr);
    }
    assert.equal(fs.readFileSync(env.PREFLIGHT_COUNTER, 'utf8'), 'checked\nchecked\n');
  });

  await t.test('an unavailable initial key skips the mutex and runs a fresh check', () => {
    const failProbe = path.join(root, 'fail-initial-probe');
    fs.writeFileSync(failProbe, '');
    fs.writeFileSync(env.PREFLIGHT_COUNTER, '');
    const result = cp.spawnSync('bash', ['-ec', [
      extractPreflightFunctions(),
      'finish_progress() { :; }',
      'PREFLIGHT_ENABLED=1 PREFLIGHT_REQUIRED=0 PREFLIGHT_CACHE_ENABLED=1',
      'SOURCE_BRANCH=agent/overlap start_ref=main PREFLIGHT_SCRIPT_RAW="$2"',
      'preflight_lock() { echo "unexpected receipt lock" >&2; return 200; }',
      'run_preflight "$1"'
    ].join('\n'), 'unavailable-key', repoDir, preflightPath],
    { env: { ...env, PREFLIGHT_PROBE_FAIL: failProbe }, encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /unexpected receipt lock|reusing cached successful result/i);
    assert.equal(fs.readFileSync(env.PREFLIGHT_COUNTER, 'utf8'), 'checked\n');
  });

  await t.test('optional preflight runs and caches a pass without a lock backend', () => {
    fs.writeFileSync(path.join(fallbackBin, 'python3'), [
      '#!/bin/sh',
      'case "${2-}:${3-}" in -c:*fcntl.flock*) exit 127 ;; esac',
      'PATH="${PATH#*:}" exec python3 "$@"',
      ''
    ].join('\n'), { mode: 0o755 });
    fs.writeFileSync(env.PREFLIGHT_COUNTER, '');
    const extra = {
      PATH: `${fallbackBin}${path.delimiter}${env.PATH}`,
      // The outer suite is queued; do not make a nested runner use the Python stub.
      GUARDEX_CLI_ENTRY: '',
      GUARDEX_FINISH_REVIEWED_HEAD: git('rev-parse', 'HEAD'),
      GUARDEX_FINISH_INTERNAL_EVENTS: '1',
      GUARDEX_FINISH_EVENT_FILE: eventFile
    };
    const result = run({ ...extra, GUARDEX_FINISH_RUN_ID: 'generated-1' });
    assert.equal(result.status, 0, result.stderr);
    const reused = run({
      ...extra,
      GUARDEX_FINISH_EVENT_FILE: path.join(root, 'finish-second.jsonl'),
      GUARDEX_FINISH_RUN_ID: 'generated-2'
    });
    assert.equal(reused.status, 0, reused.stderr);
    assert.match(reused.stderr, /reusing cached successful result/i);
    assert.equal(fs.readFileSync(env.PREFLIGHT_COUNTER, 'utf8'), 'checked\n');
    const uncached = run({
      ...extra,
      GUARDEX_FINISH_PREFLIGHT_ONLY: '0',
      GUARDEX_FINISH_PREFLIGHT_CACHE: '0',
      GUARDEX_FINISH_RUN_ID: 'generated-1',
      PREFLIGHT_EXIT: '42',
      PREFLIGHT_EXPECTED_EVENT_FILE: eventFile,
      PREFLIGHT_EXPECTED_RUN_ID: 'generated-1'
    });
    assert.equal(uncached.status, 1, uncached.stderr);
    // The fixture only writes to the counter after verifying the child environment.
    assert.equal(fs.readFileSync(env.PREFLIGHT_COUNTER, 'utf8'), 'checked\nchecked\n');
  });

  await t.test('a matching receipt is rejected when an ignored input changes before confirmation', () => {
    const arm = path.join(root, 'probe-race');
    const extra = {
      GUARDEX_FINISH_REVIEWED_HEAD: git('rev-parse', 'HEAD'),
      PREFLIGHT_INPUT: ignoredInput,
      PREFLIGHT_PROBE_RACE: arm
    };
    fs.writeFileSync(ignoredInput, '0\n');
    const seed = run(extra);
    assert.equal(seed.status, 0, seed.stderr);
    assert.match(run(extra).stderr, /reusing cached successful result/i);
    fs.writeFileSync(arm, 'skip first probe');
    const stale = run(extra);
    assert.equal(stale.status, 1, stale.stderr);
    assert.match(stale.stderr, /pre-flight inputs changed/i);
    assert.doesNotMatch(stale.stderr, /reusing cached successful result/i);
  });

  await t.test('a changed confirmation key requires a new run under that key', () => {
    const arm = path.join(root, 'successful-probe-race');
    const extra = {
      GUARDEX_FINISH_REVIEWED_HEAD: git('rev-parse', 'HEAD'),
      PREFLIGHT_INPUT: ignoredInput,
      PREFLIGHT_PROBE_RACE: arm,
      PREFLIGHT_RACE_VALUE: '00'
    };
    fs.writeFileSync(ignoredInput, '0\n');
    assert.equal(run(extra).status, 0);
    const before = fs.readFileSync(env.PREFLIGHT_COUNTER, 'utf8');
    fs.writeFileSync(arm, 'skip first probe');
    const stale = run(extra);
    assert.equal(stale.status, 1, stale.stderr);
    assert.match(stale.stderr, /pre-flight inputs changed/i);
    assert.equal(fs.readFileSync(env.PREFLIGHT_COUNTER, 'utf8'), before);
    const fresh = run(extra);
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.doesNotMatch(fresh.stderr, /reusing cached successful result/i);
    assert.match(run(extra).stderr, /reusing cached successful result/i);
  });

  await t.test('raw tracked changes invalidate a pass even when Git reports clean', () => {
    git('config', 'core.trustctime', 'false');
    const stamp = new Date('2020-01-01T00:00:00Z');
    fs.writeFileSync(trackedInput, 'expected\n');
    fs.utimesSync(trackedInput, stamp, stamp);
    git('add', 'tracked-input');
    git('commit', '-qm', 'track input with fixed mtime');
    const extra = {
      GUARDEX_FINISH_REVIEWED_HEAD: git('rev-parse', 'HEAD'),
      PREFLIGHT_TRACKED_CHECK: '1'
    };
    try {
      const seed = run(extra);
      assert.equal(seed.status, 0, seed.stderr);
      for (const [contents, preserveMtime] of [['expected\r\n', false], ['modified\n', true]]) {
        fs.writeFileSync(trackedInput, 'expected\n');
        fs.utimesSync(trackedInput, stamp, stamp);
        git('add', 'tracked-input');
        assert.equal(run(extra).status, 0);
        fs.writeFileSync(trackedInput, contents);
        fs.utimesSync(trackedInput, stamp, stamp);
        if (!preserveMtime) git('add', 'tracked-input'); // Records the stat, but the normalized blob is unchanged.
        assert.equal(git('status', '--porcelain'), '');
        const changed = run(extra);
        assert.equal(changed.status, 1, changed.stderr);
        assert.doesNotMatch(changed.stderr, /reusing cached successful result/i);
      }
    } finally {
      fs.writeFileSync(trackedInput, 'expected\n');
      git('config', '--unset', 'core.trustctime');
    }
  });

  await t.test('snapshot preserves CRLF from local Git checkout settings', () => {
    const checkoutInput = path.join(repoDir, 'checkout-input');
    git('config', 'core.autocrlf', 'true');
    try {
      fs.writeFileSync(checkoutInput, 'expected\r\n');
      git('add', 'checkout-input');
      git('commit', '-qm', 'track input checked out with CRLF');
      assert.equal(git('show', 'HEAD:checkout-input'), 'expected');
      assert.equal(git('status', '--porcelain'), '');
      const extra = {
        GUARDEX_FINISH_REVIEWED_HEAD: git('rev-parse', 'HEAD'),
        PREFLIGHT_CRLF_CHECK: '1'
      };
      const first = run(extra);
      assert.equal(first.status, 0, first.stderr);
      const second = run(extra);
      assert.equal(second.status, 0, second.stderr);
      assert.match(second.stderr, /reusing cached successful result/i);
    } finally {
      git('config', '--unset', 'core.autocrlf');
      fs.writeFileSync(checkoutInput, 'expected\n');
      git('add', 'checkout-input');
      assert.equal(git('status', '--porcelain'), '');
    }
  });

  await t.test('an unavailable final key does not block a fresh pass or seed reuse', () => {
    const failProbe = path.join(root, 'fail-probe');
    const extra = {
      GUARDEX_FINISH_REVIEWED_HEAD: git('rev-parse', 'HEAD'),
      PREFLIGHT_PROBE_FAIL: failProbe
    };
    for (let i = 0; i < 2; i++) {
      fs.rmSync(failProbe, { force: true });
      const result = run(extra);
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /reusing cached successful result/i);
    }
  });

  await t.test('a temporarily replaced ignored input cannot seed a pass for the original', () => {
    const arm = path.join(root, 'aba');
    const extra = {
      GUARDEX_FINISH_REVIEWED_HEAD: git('rev-parse', 'HEAD'),
      ...mutablePreflight,
      PREFLIGHT_ABA: arm
    };
    fs.writeFileSync(ignoredInput, '1\n');
    fs.writeFileSync(arm, '');
    const receipts = path.join(repoDir, '.git', 'guardex', 'preflight-cache');
    fs.renameSync(receipts, `${receipts}.saved`);
    try {
      const swapped = run(extra);
      assert.equal(swapped.status, 1, swapped.stderr);
      assert.match(swapped.stderr, /pre-flight inputs changed/i);
      assert.equal(fs.readFileSync(ignoredInput, 'utf8'), '1\n');
      const original = run(extra);
      assert.equal(original.status, 1, original.stderr);
      assert.doesNotMatch(original.stderr, /reusing cached successful result/i);
      assert.equal(fs.existsSync(receipts), false);
    } finally {
      fs.renameSync(`${receipts}.saved`, receipts);
    }
  });

  await t.test('an initialized submodule is checked in the private checkout and hidden edits invalidate receipts', () => {
    const submodule = path.join(root, 'submodule');
    fs.mkdirSync(submodule);
    const subGit = (...args) => cp.execFileSync('git', args, { cwd: submodule, env, stdio: 'pipe' });
    subGit('init', '-qb', 'main');
    fs.writeFileSync(path.join(submodule, 'input'), 'committed\n');
    subGit('add', 'input');
    subGit('-c', 'user.name=Guardex Test', '-c', 'user.email=guardex@example.test', 'commit', '-qm', 'submodule');
    git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', submodule, 'nested');
    fs.chmodSync(path.join(repoDir, 'nested'), 0o700);
    git('commit', '-qm', 'add submodule');
    const extra = {
      GUARDEX_FINISH_REVIEWED_HEAD: git('rev-parse', 'HEAD'),
      PREFLIGHT_LIVE_ROOT: repoDir,
      PREFLIGHT_SUBMODULE_CHECK: '1'
    };
    assert.equal(git('status', '--porcelain', '--ignore-submodules=none'), '');
    fs.writeFileSync(env.PREFLIGHT_COUNTER, '');
    const seed = run(extra);
    assert.equal(seed.status, 0, seed.stderr);
    const cached = run(extra);
    assert.equal(cached.status, 0, cached.stderr);
    assert.match(cached.stderr, /reusing cached successful result/i);
    assert.equal(fs.readFileSync(env.PREFLIGHT_COUNTER, 'utf8'), 'checked\n');
    git('-C', 'nested', 'update-index', '--assume-unchanged', 'input');
    fs.writeFileSync(path.join(repoDir, 'nested', 'input'), 'hidden edit\n');
    assert.equal(git('status', '--porcelain', '--ignore-submodules=none'), '');
    const hidden = run(extra);
    assert.equal(hidden.status, 1, hidden.stderr);
    assert.doesNotMatch(hidden.stderr, /reusing cached successful result/i);
    const second = run({
      ...extra,
      GUARDEX_FINISH_PREFLIGHT_SCRIPT: mutablePreflight.GUARDEX_FINISH_PREFLIGHT_SCRIPT,
      PREFLIGHT_SUBMODULE_CHECK: '',
      PREFLIGHT_LIVE_ROOT: ''
    });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stderr, /running pre-flight/i);
    assert.doesNotMatch(second.stderr, /reusing cached successful result/i);
    fs.writeFileSync(path.join(repoDir, 'nested', 'input'), 'committed\n');
    git('-C', 'nested', 'update-index', '--no-assume-unchanged', 'input');

    fs.writeFileSync(env.PREFLIGHT_COUNTER, '');
    const waiter = cp.spawnSync('bash', ['-c', [
      extractPreflightFunctions(),
      'finish_progress() { :; }',
      'PREFLIGHT_ENABLED=1 PREFLIGHT_REQUIRED=0 PREFLIGHT_CACHE_ENABLED=1',
      'SOURCE_BRANCH=agent/overlap start_ref=main PREFLIGHT_SCRIPT_RAW="$2"',
      'submodule="$1/nested"',
      'preflight_lock() {',
      '  [[ "$1" != 0 ]] || return 200',
      '  git -C "$submodule" update-index --assume-unchanged input &&',
      '    printf "hidden edit\\n" > "$submodule/input"',
      '}',
      'run_preflight "$1"'
    ].join('\n'),
    'submodule-waiter', repoDir, preflightPath], { env, encoding: 'utf8' });
    assert.equal(git('status', '--porcelain', '--ignore-submodules=none'), '');
    fs.writeFileSync(path.join(repoDir, 'nested', 'input'), 'committed\n');
    git('-C', 'nested', 'update-index', '--no-assume-unchanged', 'input');
    assert.match(waiter.stderr, /waiting for concurrent preflight/i);
    assert.equal(fs.readFileSync(env.PREFLIGHT_COUNTER, 'utf8'), '');
    assert.equal(waiter.status, 1, waiter.stderr);
    assert.match(waiter.stderr, /pre-flight inputs changed/i);
  });

  await t.test('stable verification uses a private checkout when the receipt directory is unavailable', () => {
    const receipts = path.join(repoDir, '.git', 'guardex', 'preflight-cache');
    fs.renameSync(receipts, `${receipts}.saved`);
    fs.writeFileSync(receipts, 'not a directory');
    try {
      const result = run({
        GUARDEX_FINISH_REVIEWED_HEAD: git('rev-parse', 'HEAD'),
        PREFLIGHT_LIVE_ROOT: repoDir
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /running pre-flight/i);
      assert.doesNotMatch(result.stderr, /reusing cached successful result/i);
    } finally {
      fs.unlinkSync(receipts);
      fs.renameSync(`${receipts}.saved`, receipts);
    }
  });

  await t.test('a preflight lock timeout falls back to an independent run without shared cache', () => {
    // GUARDEX_FINISH_PREFLIGHT_LOCK_TIMEOUT_S makes the wait configurable; a small
    // value here keeps the test fast when a real holder holds the lock.  We simulate
    // a timeout by overriding preflight_lock to return 200 (busy) on every call so
    // the waiter path immediately falls through to the independent-run fallback.
    fs.writeFileSync(env.PREFLIGHT_COUNTER, '');
    const revision = git('rev-parse', 'HEAD');
    const receiptsDir = path.join(repoDir, '.git', 'guardex', 'preflight-cache');
    const receiptCount = () =>
      fs.existsSync(receiptsDir) ? fs.readdirSync(receiptsDir).filter(f => f.endsWith('.receipt')).length : 0;
    const before = receiptCount();
    const result = cp.spawnSync('bash', ['-c', [
      extractPreflightFunctions(),
      'finish_progress() { :; }',
      'PREFLIGHT_ENABLED=1 PREFLIGHT_REQUIRED=0 PREFLIGHT_CACHE_ENABLED=1',
      'PREFLIGHT_LOCK_TIMEOUT_S=1',
      `SOURCE_BRANCH=agent/overlap start_ref=main PREFLIGHT_SCRIPT_RAW="${preflightPath}"`,
      '# Simulate: initial try-lock returns 200 (busy), timed wait also returns 200 (timeout)',
      'preflight_lock() { return 200; }',
      `run_preflight "${repoDir}"`
    ].join('\n')], {
      env: { ...env, GUARDEX_FINISH_REVIEWED_HEAD: revision },
      encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /timed out.*independent/i,
      'must print the timeout+fallback notice');
    assert.doesNotMatch(result.stderr, /reusing cached successful result/i,
      'timeout path must not reuse the shared receipt');
    assert.equal(receiptCount(), before,
      'timeout path must not write a new receipt');
  });
});

test('a cached preflight rechecks its key after the final repository scan', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-preflight-scan-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'live'));
  fs.writeFileSync(path.join(root, 'live', '.gitignore'), '.omx/\n');
  fs.writeFileSync(path.join(root, 'live', 'check.sh'), [
    '#!/usr/bin/env bash',
    '# guardex-preflight-cache-key-v2',
    '# guardex-preflight-cache-stable-inputs-v2',
    'if [[ "${1:-}" == --guardex-preflight-cache-key ]]; then cat "$KEY_INPUT";',
    'else cat "$KEY_INPUT" > "$GUARDEX_PREFLIGHT_USED_KEY_FILE"; fi',
  ].join('\n'), { mode: 0o755 });
  const result = cp.spawnSync('bash', ['-ec', [
    extractPreflightFunctions(),
    'finish_progress() { :; }',
    'export KEY_INPUT="$PWD/input"',
    'printf "old key\\n" > "$KEY_INPUT"',
    'git -C live init -qb agent/race',
    'git -C live add .gitignore check.sh',
    'git -C live -c user.name=test -c user.email=test@example.test -c commit.gpgsign=false commit -qm fixture',
    'PREFLIGHT_ENABLED=1 PREFLIGHT_REQUIRED=0 PREFLIGHT_CACHE_ENABLED=1 PREFLIGHT_SCRIPT_RAW=check.sh start_ref=HEAD',
    'run_preflight "$PWD/live"',
    'eval "$(declare -f preflight_cache_context | sed \'1s/preflight_cache_context/original_context/\')"',
    'preflight_cache_context() {',
    '  original_context "$@" || return',
    '  if [[ -f scanned ]]; then printf "new key\\n" > "$KEY_INPUT"; else touch scanned; fi',
    '}',
    'run_preflight "$PWD/live"',
  ].join('\n')], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /pre-flight inputs changed/i);
  assert.doesNotMatch(result.stderr, /reusing cached successful result/i);
});

test('a checkout path containing a newline reuses success only while both commits are unchanged', () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-preflight-cache\n-'));
  const counterPath = path.join(
    os.tmpdir(),
    `guardex-preflight-counter-${process.pid}-${Date.now()}`
  );
  const preflightPath = path.join(repoDir, 'scripts', 'agent-preflight.sh');

  try {
    cp.execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    cp.execFileSync('git', ['config', 'user.name', 'Guardex Test'], { cwd: repoDir });
    cp.execFileSync('git', ['config', 'user.email', 'guardex@example.test'], { cwd: repoDir });
    fs.mkdirSync(path.dirname(preflightPath), { recursive: true });
    fs.writeFileSync(
      preflightPath,
      '#!/usr/bin/env bash\n# guardex-preflight-cache-key-v2\n# guardex-preflight-cache-stable-inputs-v2\nif [[ "${1:-}" == "--guardex-preflight-cache-key" ]]; then echo fixture-v1; exit 0; fi\nif [[ "${1:-}" == "--guardex-capabilities" ]]; then printf "%s\\n" guardex-target-worktree-v1; exit 0; fi\ncount=0\n[[ -f "$PREFLIGHT_COUNTER" ]] && count="$(cat "$PREFLIGHT_COUNTER")"\nprintf "%s\\n" "$((count + 1))" > "$PREFLIGHT_COUNTER"\nif [[ -n "${GUARDEX_PREFLIGHT_USED_KEY_FILE:-}" ]]; then echo fixture-v1 > "$GUARDEX_PREFLIGHT_USED_KEY_FILE"; fi\nif [[ -n "${PREFLIGHT_REPORT:-}" ]]; then touch "$PREFLIGHT_REPORT"; fi\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(repoDir, 'base.txt'), 'base\n');
    commitAll(repoDir, 'base');
    cp.execFileSync('git', ['switch', '-c', 'agent/cache-test'], {
      cwd: repoDir,
      env: { ...process.env, GUARDEX_ALLOW_PRIMARY_BRANCH_SWITCH: '1' },
    });
    fs.writeFileSync(path.join(repoDir, 'change.txt'), 'one\n');
    commitAll(repoDir, 'agent change');

    const command = [
      extractPreflightFunctions(),
      'finish_progress() { :; }',
      'PREFLIGHT_ENABLED=1',
      'PREFLIGHT_REQUIRED=0',
      'PREFLIGHT_CACHE_ENABLED=1',
      'PREFLIGHT_SCRIPT_RAW=scripts/agent-preflight.sh',
      'SOURCE_BRANCH=agent/cache-test',
      'start_ref=main',
      'run_preflight "$1"',
      'run_preflight "$1"',
    ].join('\n');
    const first = cp.spawnSync('bash', ['-c', command, 'preflight-cache-test', repoDir], {
      encoding: 'utf8',
      env: { ...process.env, PREFLIGHT_COUNTER: counterPath },
    });

    assert.equal(first.status, 0, first.stderr);
    assert.equal(fs.readFileSync(counterPath, 'utf8'), '1\n');
    assert.match(first.stderr, /cached successful result/i);

    fs.writeFileSync(path.join(repoDir, 'change.txt'), 'two\n');
    commitAll(repoDir, 'agent change two');
    const afterSourceChange = cp.spawnSync(
      'bash',
      ['-c', command.replace('run_preflight "$1"\nrun_preflight "$1"', 'run_preflight "$1"'), 'preflight-cache-test', repoDir],
      {
        encoding: 'utf8',
        env: { ...process.env, PREFLIGHT_COUNTER: counterPath },
      },
    );

    assert.equal(afterSourceChange.status, 0, afterSourceChange.stderr);
    assert.equal(fs.readFileSync(counterPath, 'utf8'), '2\n');

    const mainParent = cp.execFileSync('git', ['rev-parse', 'main'], { cwd: repoDir, encoding: 'utf8' }).trim();
    const mainTree = cp.execFileSync('git', ['rev-parse', 'main^{tree}'], { cwd: repoDir, encoding: 'utf8' }).trim();
    const advancedMain = cp.execFileSync(
      'git',
      ['commit-tree', mainTree, '-p', mainParent, '-m', 'advance base'],
      { cwd: repoDir, encoding: 'utf8' },
    ).trim();
    cp.execFileSync('git', ['update-ref', 'refs/heads/main', advancedMain], { cwd: repoDir });
    const afterBaseChange = cp.spawnSync(
      'bash',
      ['-c', command.replace('run_preflight "$1"\nrun_preflight "$1"', 'run_preflight "$1"'), 'preflight-cache-test', repoDir],
      {
        encoding: 'utf8',
        env: { ...process.env, PREFLIGHT_COUNTER: counterPath },
      },
    );

    assert.equal(afterBaseChange.status, 0, afterBaseChange.stderr);
    assert.equal(fs.readFileSync(counterPath, 'utf8'), '3\n');

    const mandatoryCommand = command.replace('PREFLIGHT_REQUIRED=0', 'PREFLIGHT_REQUIRED=1');
    const mandatory = cp.spawnSync(
      'bash',
      ['-c', mandatoryCommand, 'mandatory-preflight-cache-test', repoDir],
      {
        encoding: 'utf8',
        env: { ...process.env, PREFLIGHT_COUNTER: counterPath },
      },
    );

    assert.equal(mandatory.status, 0, mandatory.stderr);
    assert.equal(fs.readFileSync(counterPath, 'utf8'), '5\n');
    assert.doesNotMatch(mandatory.stderr, /cached successful result/i);

    fs.writeFileSync(path.join(repoDir, 'change.txt'), 'uncommitted\n');
    const dirty = cp.spawnSync('bash', ['-c', command, 'dirty-preflight-cache-test', repoDir], {
      encoding: 'utf8',
      env: { ...process.env, PREFLIGHT_COUNTER: counterPath }
    });
    assert.equal(dirty.status, 1, dirty.stderr);
    assert.match(dirty.stderr, /could not prepare a stable-input private checkout/i);
    assert.equal(fs.readFileSync(counterPath, 'utf8'), '5\n');
    const dirtyWaiter = cp.spawnSync('bash', ['-ec', command.replace(
      'run_preflight "$1"\nrun_preflight "$1"',
      'preflight_lock() { [[ "$1" != 0 ]] || return 200; }\nrun_preflight "$1"'
    ), 'dirty-waiter', repoDir], {
      encoding: 'utf8',
      env: { ...process.env, PREFLIGHT_COUNTER: `${counterPath}.waiter` }
    });
    assert.equal(dirtyWaiter.status, 1, dirtyWaiter.stderr);
    assert.doesNotMatch(dirtyWaiter.stderr, /waiting for concurrent preflight/i);
    assert.match(dirtyWaiter.stderr, /could not prepare a stable-input private checkout/i);
    assert.equal(fs.existsSync(`${counterPath}.waiter`), false);

    fs.writeFileSync(path.join(repoDir, 'change.txt'), 'ready for report\n');
    commitAll(repoDir, 'agent change three');
    const reportPath = path.join(repoDir, 'verification-report.txt');
    const checkOnce = () => cp.spawnSync(
      'bash',
      ['-c', command.replace('run_preflight "$1"\nrun_preflight "$1"', 'run_preflight "$1"'), 'report-preflight-test', repoDir],
      { encoding: 'utf8', env: { ...process.env, PREFLIGHT_COUNTER: counterPath, PREFLIGHT_REPORT: reportPath } }
    );
    const report = checkOnce();
    assert.equal(report.status, 0, report.stderr);
    assert.doesNotMatch(report.stderr, /cached successful result/i);
    fs.unlinkSync(reportPath);
    const afterReport = checkOnce();
    assert.equal(afterReport.status, 0, afterReport.stderr);
    assert.doesNotMatch(afterReport.stderr, /cached successful result/i);
    fs.unlinkSync(reportPath);
    assert.equal(fs.readFileSync(counterPath, 'utf8'), '7\n', 'untracked reports must not create a reusable receipt');
    fs.writeFileSync(reportPath, 'untracked preflight input\n');
    const untracked = checkOnce();
    assert.equal(untracked.status, 1, untracked.stderr);
    assert.match(untracked.stderr, /could not prepare a stable-input private checkout/i);
    assert.equal(fs.readFileSync(counterPath, 'utf8'), '7\n');
    fs.unlinkSync(reportPath);

    const runTwice = (script) => cp.spawnSync('bash', ['-ec', script, 'cache-input-test', repoDir], {
      encoding: 'utf8',
      env: { ...process.env, PREFLIGHT_COUNTER: counterPath }
    });
    const withFunctions = runTwice(command.replace(
      'run_preflight "$1"\nrun_preflight "$1"',
      'preflight_helper() { echo one; }; export -f preflight_helper\nrun_preflight "$1"\n' +
      'preflight_helper() { echo two; }; export -f preflight_helper\nrun_preflight "$1"'
    ));
    assert.equal(withFunctions.status, 0, withFunctions.stderr);
    assert.equal(fs.readFileSync(counterPath, 'utf8'), '9\n');

    cp.execFileSync('git', ['update-index', '--assume-unchanged', 'change.txt'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'change.txt'), 'hidden tracked edit\n');
    assert.equal(cp.execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' }), '');
    const hiddenEdit = runTwice(command);
    assert.equal(hiddenEdit.status, 1, hiddenEdit.stderr);
    assert.match(hiddenEdit.stderr, /could not prepare a stable-input private checkout/i);
    assert.equal(fs.readFileSync(counterPath, 'utf8'), '9\n');
    cp.execFileSync('git', ['update-index', '--no-assume-unchanged', 'change.txt'], { cwd: repoDir });
    cp.execFileSync('git', ['restore', 'change.txt'], { cwd: repoDir });

    const unpinned = runTwice(command.replace(
      'run_preflight "$1"\nrun_preflight "$1"',
      'preflight_revision() { return 1; }\nrun_preflight "$1"\nrun_preflight "$1"'
    ));
    assert.equal(unpinned.status, 1, unpinned.stderr);
    assert.match(unpinned.stderr, /could not prepare a stable-input private checkout/i);
    assert.equal(fs.readFileSync(counterPath, 'utf8'), '9\n');

    const stagedRemoval = runTwice(command.replace(
      'run_preflight "$1"\nrun_preflight "$1"',
      'git -C "$1" rm --cached -- scripts/agent-preflight.sh\n' +
      'printf "#!/bin/sh\\necho ran-live >&2\\n" > "$1/scripts/agent-preflight.sh"\n' +
      'preflight_revision() { return 1; }\nrun_preflight "$1"'
    ));
    assert.equal(stagedRemoval.status, 1, stagedRemoval.stderr);
    assert.doesNotMatch(stagedRemoval.stderr, /ran-live/);
    assert.match(stagedRemoval.stderr, /could not prepare a stable-input private checkout/i);

    fs.writeFileSync(preflightPath, [
      '#!/usr/bin/env bash',
      '[[ $# -eq 0 && "$GUARDEX_FINISH_RUN_ID" == generated && -n "$GUARDEX_FINISH_EVENT_FILE" ]] || exit 78',
      'echo executed >> "$PREFLIGHT_COUNTER"',
      ''
    ].join('\n'));
    commitAll(repoDir, 'use opaque preflight');
    const opaque = cp.spawnSync('bash', ['-ec', command, 'opaque-preflight-test', repoDir], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PREFLIGHT_COUNTER: counterPath,
        GUARDEX_FINISH_INTERNAL_EVENTS: '1',
        GUARDEX_FINISH_RUN_ID: 'generated',
        GUARDEX_FINISH_EVENT_FILE: path.join(repoDir, 'progress.jsonl')
      }
    });
    assert.equal(opaque.status, 0, opaque.stderr);
    assert.equal(fs.readFileSync(counterPath, 'utf8'), '9\nexecuted\nexecuted\n');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(counterPath, { force: true });
    fs.rmSync(`${counterPath}.waiter`, { force: true });
  }
});

test('a CI fallback makes local preflight mandatory and fail-closed', () => {
  assert.ok(
    script.includes('GUARDEX_FINISH_REQUIRE_PREFLIGHT'),
    'finish script must accept the gate signal to require local preflight',
  );
  assert.ok(
    script.includes('GitHub CI fallback requires local pre-flight; --no-preflight is not allowed'),
    'an explicit preflight bypass must fail when the CI fallback applies',
  );
  assert.ok(
    script.includes('GitHub CI fallback requires a target-aware pre-flight script'),
    'a missing repository preflight must fail when the CI fallback applies',
  );
  assert.ok(
    finishIndex.includes("GUARDEX_FINISH_REQUIRE_PREFLIGHT: gateResult?.requiresLocalPreflight ? '1' : '0'"),
    'gx finish must propagate the fallback result to the shell preflight gate',
  );
  assert.ok(
    script.includes('git -C "$worktree" archive "$start_ref"'),
    'a mandatory preflight must load its execution tree from the trusted base ref',
  );
  assert.ok(
    script.indexOf('git -C "$worktree" archive "$start_ref"')
      < script.indexOf('local candidate="${worktree}/${configured}"'),
    'mandatory preflight resolution must happen before the untrusted worktree fallback',
  );
  assert.ok(
    script.indexOf('if [[ "${PREFLIGHT_REQUIRED:-0}" -eq 1 ]]')
      < script.indexOf('if [[ "$configured" = /* ]]'),
    'mandatory preflight resolution must happen before the optional absolute-path fallback',
  );
  assert.ok(
    script.includes('( cd "$preflight_cwd" && "${runner[@]}" "$script_path" --guardex-target-worktree "$worktree" )'),
    'a mandatory preflight must execute from its trusted tree while receiving the target worktree explicitly',
  );
  assert.ok(script.includes('"$script_path" --guardex-capabilities'));
  assert.ok(script.includes('"$capabilities" != "guardex-target-worktree-v1"'));
});

test('a mandatory relative preflight executes the trusted base script and its relative helpers', () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-trusted-preflight-'));
  const preflightPath = path.join(repoDir, 'scripts', 'agent-preflight.sh');
  const helperPath = path.join(repoDir, 'scripts', 'preflight-helper.sh');
  const markerPath = path.join(repoDir, 'preflight-marker');
  fs.mkdirSync(path.dirname(preflightPath), { recursive: true });

  try {
    cp.execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    cp.execFileSync('git', ['config', 'user.name', 'Guardex Test'], { cwd: repoDir });
    cp.execFileSync('git', ['config', 'user.email', 'guardex@example.test'], { cwd: repoDir });
    fs.writeFileSync(helperPath, "printf '%s\\n' trusted-helper\n");
    fs.writeFileSync(markerPath, 'base-target\n');
    fs.writeFileSync(
      preflightPath,
      '#!/usr/bin/env bash\nif [[ "${1:-}" == "--guardex-capabilities" ]]; then printf "%s\\n" guardex-target-worktree-v1; exit 0; fi\n[[ "${1:-}" == "--guardex-target-worktree" && "$#" -eq 2 ]] || exit 2\nsource "$(dirname "${BASH_SOURCE[0]}")/preflight-helper.sh"\ncd "$2"\ncat ./preflight-marker\n',
      { mode: 0o755 },
    );
    cp.execFileSync('git', ['add', 'scripts/agent-preflight.sh', 'scripts/preflight-helper.sh', 'preflight-marker'], { cwd: repoDir });
    cp.execFileSync('git', ['commit', '-m', 'trusted preflight'], {
      cwd: repoDir,
      env: {
        ...process.env,
        ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
        GUARDEX_ALLOW_CODEX_ON_NON_AGENT: '1',
      },
    });
    fs.writeFileSync(preflightPath, "#!/usr/bin/env bash\nprintf '%s\\n' tampered-script\n", { mode: 0o755 });
    fs.writeFileSync(helperPath, "printf '%s\\n' tampered-helper\n");
    fs.writeFileSync(markerPath, 'pr-target\n');

    const command = [
      extractPreflightFunctions(),
      'finish_progress() { :; }',
      'run_guardex_cli() { "$GUARDEX_NODE_BIN" "$CLI_ENTRY" "$@"; }',
      'PREFLIGHT_ENABLED=1',
      'PREFLIGHT_REQUIRED=1',
      'PREFLIGHT_SCRIPT_RAW=scripts/agent-preflight.sh',
      'start_ref=main',
      'run_preflight "$1"',
    ].join('\n');
    const result = cp.spawnSync('bash', ['-c', command, 'trusted-preflight-test', repoDir], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CLI_ENTRY: path.resolve(__dirname, '../package/gitguardex/bin/multiagent-safety.js'),
        GUARDEX_NODE_BIN: process.execPath,
        GUARDEX_HEAVY_QUEUE: '0',
      },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'trusted-helper\npr-target\n');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('with builds off on the machine only a pull-request finish goes on without its preflight', (t) => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-preflight-off-'));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  cp.execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir });
  cp.execFileSync('git', ['config', 'user.name', 'Guardex Test'], { cwd: repoDir });
  cp.execFileSync('git', ['config', 'user.email', 'guardex@example.test'], { cwd: repoDir });
  fs.mkdirSync(path.join(repoDir, 'scripts'));
  fs.writeFileSync(path.join(repoDir, 'scripts/agent-preflight.sh'), '#!/usr/bin/env bash\necho ran\n', { mode: 0o755 });
  commitAll(repoDir, 'preflight');
  const switchStart = script.indexOf('heavy_local_off() {');
  const finish = (mode, local) => cp.spawnSync('bash', ['-c', [
    script.slice(switchStart, script.indexOf('\n}\n', switchStart) + 2),
    extractPreflightFunctions(),
    'finish_progress() { :; }',
    'run_guardex_cli() { echo RUNNER_STARTED >&2; return 78; }',
    'CLI_ENTRY=stub',
    'PREFLIGHT_ENABLED=1',
    'PREFLIGHT_REQUIRED=0',
    'PREFLIGHT_SCRIPT_RAW=scripts/agent-preflight.sh',
    `MERGE_MODE=${mode}`,
    'start_ref=main',
    'run_preflight "$1"',
  ].join('\n'), 'preflight-off-test', repoDir], {
    encoding: 'utf8',
    env: { ...process.env, XDG_CONFIG_HOME: repoDir, GUARDEX_HEAVY_LOCAL: local },
  });
  const viaPr = finish('pr', '0');
  assert.equal(viaPr.status, 0, viaPr.stderr);
  assert.match(viaPr.stderr, /NOT RUN/);
  assert.doesNotMatch(viaPr.stderr, /RUNNER_STARTED/);
  for (const mode of ['auto', 'direct']) {
    const direct = finish(mode, '0');
    assert.notEqual(direct.status, 0);
    assert.match(direct.stderr, /--via-pr/);
  }
  assert.notEqual(finish('pr', '1').status, 0, 'a 78 without the switch is an ordinary failure');
  fs.mkdirSync(path.join(repoDir, 'gitguardex/heavy.env'), { recursive: true });
  assert.match(finish('pr', '1').stderr, /NOT RUN/);
});

test('a mandatory preflight rejects a script that only mentions the target variable', () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-preflight-no-protocol-'));
  const preflightPath = path.join(repoDir, 'scripts', 'agent-preflight.sh');
  fs.mkdirSync(path.dirname(preflightPath), { recursive: true });

  try {
    cp.execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    cp.execFileSync('git', ['config', 'user.name', 'Guardex Test'], { cwd: repoDir });
    cp.execFileSync('git', ['config', 'user.email', 'guardex@example.test'], { cwd: repoDir });
    fs.writeFileSync(
      preflightPath,
      '#!/usr/bin/env bash\n# GUARDEX_PREFLIGHT_TARGET_WORKTREE\nprintf "%s\\n" GUARDEX_PREFLIGHT_TARGET_WORKTREE\n',
      { mode: 0o755 },
    );
    cp.execFileSync('git', ['add', 'scripts/agent-preflight.sh'], { cwd: repoDir });
    cp.execFileSync('git', ['commit', '-m', 'legacy preflight'], {
      cwd: repoDir,
      env: {
        ...process.env,
        ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
        GUARDEX_ALLOW_CODEX_ON_NON_AGENT: '1',
      },
    });

    const command = [
      extractPreflightFunctions(),
      'finish_progress() { :; }',
      'PREFLIGHT_ENABLED=1',
      'PREFLIGHT_REQUIRED=1',
      'PREFLIGHT_SCRIPT_RAW=scripts/agent-preflight.sh',
      'start_ref=main',
      'run_preflight "$1"',
    ].join('\n');
    const result = cp.spawnSync('bash', ['-c', command, 'preflight-protocol-test', repoDir], {
      encoding: 'utf8',
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /must implement guardex-target-worktree-v1/);
    assert.equal(result.stdout, '');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('a mandatory preflight rejects a trusted-base symlink that escapes the archive', () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-preflight-symlink-repo-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-preflight-symlink-outside-'));
  const outsideScript = path.join(outsideDir, 'agent-preflight.sh');
  const preflightPath = path.join(repoDir, 'scripts', 'agent-preflight.sh');
  fs.mkdirSync(path.dirname(preflightPath), { recursive: true });

  try {
    fs.writeFileSync(
      outsideScript,
      '#!/usr/bin/env bash\n# GUARDEX_PREFLIGHT_TARGET_WORKTREE\nprintf escaped\n',
      { mode: 0o755 },
    );
    fs.symlinkSync(outsideScript, preflightPath);
    cp.execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    cp.execFileSync('git', ['config', 'user.name', 'Guardex Test'], { cwd: repoDir });
    cp.execFileSync('git', ['config', 'user.email', 'guardex@example.test'], { cwd: repoDir });
    cp.execFileSync('git', ['add', 'scripts/agent-preflight.sh'], { cwd: repoDir });
    cp.execFileSync('git', ['commit', '-m', 'escaping preflight symlink'], {
      cwd: repoDir,
      env: {
        ...process.env,
        ALLOW_COMMIT_ON_PROTECTED_BRANCH: '1',
        GUARDEX_ALLOW_CODEX_ON_NON_AGENT: '1',
      },
    });

    const command = [
      extractPreflightResolver(),
      'PREFLIGHT_REQUIRED=1',
      'start_ref=main',
      'resolve_preflight_script "$1" scripts/agent-preflight.sh',
    ].join('\n');
    const result = cp.spawnSync('bash', ['-c', command, 'preflight-symlink-test', repoDir], {
      encoding: 'utf8',
    });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '', 'an escaping symlink must not resolve to an executable preflight');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('--no-auto-promote is honored: AUTO_PROMOTE_DRAFT normalized after the parse loop', () => {
  assertNormalizedAfterFlag(
    'AUTO_PROMOTE_DRAFT_RAW="false"',
    'AUTO_PROMOTE_DRAFT="$(normalize_bool "$AUTO_PROMOTE_DRAFT_RAW"',
    'auto-promote',
  );
});

// --no-auto-promote is a MERGE HOLD, not just a promote skip. run_pr_flow's
// immediate `gh pr merge` lands the PR the instant the repo has no blocking
// checks, so the hold must early-return BEFORE that call. Ordering is checked
// statically, same rationale as above.
test('--no-auto-promote holds the merge: early return before the immediate gh pr merge', () => {
  const flowIdx = script.indexOf('run_pr_flow() {');
  assert.notEqual(flowIdx, -1, 'run_pr_flow must exist');
  const flow = script.slice(flowIdx);
  const holdIdx = flow.indexOf('MERGE_HELD=1');
  const mergeIdx = flow.indexOf('pr merge "$SOURCE_BRANCH" --squash --delete-branch');
  assert.notEqual(holdIdx, -1, 'run_pr_flow must set MERGE_HELD=1 when auto-promote is off');
  assert.notEqual(mergeIdx, -1, 'run_pr_flow must contain the immediate merge attempt');
  assert.ok(
    holdIdx < mergeIdx,
    'merge-hold early return must come BEFORE the immediate gh pr merge, else the PR lands instantly',
  );
});

test('--no-auto-promote opens the PR as a draft (with ready fallback)', () => {
  assert.ok(
    script.includes('pr_create_args+=(--draft)'),
    'pr create must add --draft when auto-promote is off',
  );
  assert.ok(
    script.includes('draft pull requests are not supported'),
    'draft-unsupported plans must fall back to a ready PR (hold still applies)',
  );
});

test('--no-auto-promote forces the PR path and refuses --direct-only', () => {
  assert.ok(
    script.includes('cannot be combined with --direct-only'),
    'hold + --direct-only must be refused (a direct push has no PR to hold)',
  );
  const normIdx = script.indexOf('AUTO_PROMOTE_DRAFT="$(normalize_bool');
  const guardIdx = script.indexOf('MERGE_HELD=0');
  assert.notEqual(guardIdx, -1, 'MERGE_HELD must be initialized');
  assert.ok(
    guardIdx > normIdx,
    'the hold/mode guard must run AFTER AUTO_PROMOTE_DRAFT normalization or the flag is ignored',
  );
});

test('held merge exits 0 with the worktree retained and a machine-readable trailer', () => {
  assert.ok(
    script.includes('"$MERGE_HELD" -eq 1'),
    'the pr_exit=2 handler must branch on MERGE_HELD',
  );
  const heldIdx = script.indexOf('Merge hold active');
  assert.notEqual(heldIdx, -1, 'held exit must explain how to lift the hold');
  assert.ok(
    script.indexOf('echo "MERGE_HELD=1"', heldIdx) !== -1,
    'held exit must print the MERGE_HELD=1 trailer so automation can tell held from merged',
  );
  const exitIdx = script.indexOf('exit 0', heldIdx);
  assert.ok(
    exitIdx !== -1 && exitIdx - heldIdx < 400,
    'held merge must exit 0 right after the held message (intentional hold, not a failure)',
  );
});

// The hold must survive UNFLAGGED re-runs (stop hook, doctor sweep,
// `gx finish --all`): a persisted marker in the PR body is checked BEFORE the
// draft promotion and the merge, and only an explicit --auto-promote lifts it.
test('persisted hold marker is honored before promotion and merge', () => {
  const flowIdx = script.indexOf('run_pr_flow() {');
  const flow = script.slice(flowIdx);
  const markerIdx = flow.indexOf('pr_hold_marker_state "$pr_url"');
  const promoteIdx = flow.indexOf('maybe_auto_promote_pr "$pr_url"');
  const mergeIdx = flow.indexOf('pr merge "$SOURCE_BRANCH" --squash --delete-branch');
  assert.notEqual(markerIdx, -1, 'run_pr_flow must check the persisted hold marker');
  assert.ok(
    markerIdx < promoteIdx,
    'marker check must come BEFORE draft promotion, else an unflagged re-run lifts the hold',
  );
  assert.ok(
    markerIdx < mergeIdx,
    'marker check must come BEFORE the immediate merge',
  );
  assert.ok(
    flow.includes('"$AUTO_PROMOTE_EXPLICIT" -eq 1'),
    'only an EXPLICIT --auto-promote may lift the marker (env default must not)',
  );
  assert.ok(
    script.includes('AUTO_PROMOTE_EXPLICIT=1'),
    '--auto-promote must record explicitness',
  );
  assert.ok(
    flow.includes('treating the PR as held (fail closed)'),
    'an unreadable PR body must fail CLOSED in the PR flow, not silently lift the hold',
  );
});

test('persisted hold marker also stops the direct-push shortcut', () => {
  const guardIdx = script.indexOf('pr_hold_marker_state "$SOURCE_BRANCH"');
  const directPushIdx = script.indexOf('push origin "HEAD:${BASE_BRANCH}"');
  assert.notEqual(guardIdx, -1, 'direct-push path must consult the hold marker');
  assert.notEqual(directPushIdx, -1, 'direct push must exist');
  assert.ok(
    guardIdx < directPushIdx,
    'the marker check must run BEFORE the direct push, or auto/direct-mode reruns land held work',
  );
});

test('placing the hold disarms auto-merge and demotes a ready PR', () => {
  const flowIdx = script.indexOf('run_pr_flow() {');
  const flow = script.slice(flowIdx);
  const disarmIdx = flow.indexOf('--disable-auto');
  const demoteIdx = flow.indexOf('pr ready --undo');
  const placeIdx = flow.indexOf('place_hold_marker "$pr_url"');
  assert.notEqual(disarmIdx, -1, 'hold must disarm previously-enabled GitHub auto-merge');
  assert.notEqual(demoteIdx, -1, 'hold must demote a pre-existing ready PR back to draft');
  assert.notEqual(placeIdx, -1, 'hold must persist the marker on the PR body');
});

test('runPreflight() reports human-readable message when spawnSync times out (ETIMEDOUT)', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guardex-preflight-etimedout-'));
  const appsDir = path.join(repoRoot, 'apps', 'mypkg');
  fs.mkdirSync(appsDir, { recursive: true });
  fs.writeFileSync(
    path.join(appsDir, 'package.json'),
    JSON.stringify({ name: 'mypkg', scripts: { typecheck: 'tsc --noEmit' } }),
  );

  const preflightPath = require.resolve('../package/gitguardex/src/finish/preflight');
  const cpPath = require.resolve('child_process');
  // Capture the real child_process BEFORE installing the mock to avoid infinite recursion.
  const realCp = require(cpPath);
  const originalLoad = Module._load;

  delete require.cache[preflightPath];
  Module._load = function mockLoad(request, parent, isMain) {
    const resolved = Module._resolveFilename(request, parent, isMain);
    if (resolved === cpPath) {
      return {
        ...realCp,
        spawnSync(cmd, args, opts) {
          // git calls: satisfy detectTouchedDirs with a touched file
          if (cmd === 'git') {
            return { status: 0, stdout: Buffer.from('apps/mypkg/src/index.ts\n'), stderr: Buffer.from('') };
          }
          if (cmd === 'python3') {
            assert.deepEqual(args.slice(1, 5), ['--run-timeout', '300', '--', 'npm']);
            assert.equal(opts.timeout, undefined, 'admission must not use the script timeout');
            return { error: Object.assign(new Error('python3 unavailable'), { code: 'ENOENT', path: 'python3' }) };
          }
          // Package-manager script invocations: simulate ETIMEDOUT
          assert.equal(opts.timeout, 300_000, 'the direct fallback still has an execution deadline');
          return {
            status: null,
            error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }),
            stdout: Buffer.from(''),
            stderr: Buffer.from(''),
          };
        },
      };
    }
    return originalLoad.apply(this, arguments);
  };

  // This mocked Python ENOENT exercises the optional queue's direct fallback.
  const previousScope = process.env.GUARDEX_HEAVY_REQUIRE_SCOPE;
  let result;
  try {
    delete process.env.GUARDEX_HEAVY_REQUIRE_SCOPE;
    const { runPreflight } = require(preflightPath);
    result = runPreflight(repoRoot, repoRoot, 'HEAD', null, {});
  } finally {
    if (previousScope !== undefined) process.env.GUARDEX_HEAVY_REQUIRE_SCOPE = previousScope;
    Module._load = originalLoad;
    delete require.cache[preflightPath];
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }

  assert.equal(result.status, 'failed', 'preflight must report failed on timeout');
  assert.equal(result.failures.length, 1);
  const failure = result.failures[0];
  assert.ok(
    failure.error && failure.error.includes('timed out'),
    `failure.error must mention "timed out"; got: ${failure.error}`,
  );
  assert.ok(
    !failure.error.includes('spawnSync ETIMEDOUT'),
    'cryptic "spawnSync ETIMEDOUT" message must not be exposed to the user',
  );
});
