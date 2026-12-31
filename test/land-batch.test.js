const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cli = path.resolve(__dirname, '../package/gitguardex/bin/multiagent-safety.js');
const { MONITORED } = require('../package/gitguardex/src/land/index');
const plan = require('../package/gitguardex/src/land/batch-plan');
const { parseArgs } = require('../package/gitguardex/src/land/batch');
const { readTickets, takeTicket } = require('../package/gitguardex/src/land/queue');

// A GitHub of one JSON file and one bare repository: it really squashes a head onto main.
const GH = `#!/usr/bin/env node
const fs = require('fs'); const { execFileSync } = require('child_process');
const args = process.argv.slice(2); const file = process.env.FAKE_GH;
const all = JSON.parse(fs.readFileSync(file, 'utf8'));
const save = () => fs.writeFileSync(file, JSON.stringify(all));
const git = (...a) => execFileSync('git', ['-C', process.env.FAKE_ORIGIN, ...a], { encoding: 'utf8' }).trim();
const value = (name) => args[args.indexOf(name) + 1];
const fail = (text) => { console.error(text); process.exit(1); };
const commit = (tree, title) => {
  const oid = git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', tree, '-p', 'main', '-m', title);
  git('update-ref', 'refs/heads/main', oid);
  return oid;
};
const sha = (p) => (p.state === 'MERGED' ? p.headRefOid : git('rev-parse', 'refs/heads/' + p.branch));
const show = (p) => ({ number: p.number, title: p.branch, state: p.state === 'OPEN' ? 'open' : 'closed',
  html_url: 'https://github.com/acme/shop/pull/' + p.number, body: p.body ?? null, draft: p.draft ?? false,
  auto_merge: p.auto ?? null, labels: (p.labels ?? ['gx-ready']).map((name) => ({ name })),
  head: { ref: p.branch, sha: sha(p), repo: { full_name: p.fork ?? process.env.SLUG } },
  base: { ref: p.base ?? 'main', repo: { full_name: process.env.SLUG } } });
if (args[0] === 'api') {
  const url = new URL('https://x/' + args.find((a) => a.startsWith('repos/')));
  const route = url.pathname.split('/').slice(4).join('/');
  if (route.startsWith('statuses/')) {
    const { state, context, description } = JSON.parse(fs.readFileSync(0, 'utf8'));
    all.status = { ...all.status, [route.slice(9)]: { state, context, description } };
    all.contexts = [...(all.contexts ?? []), context]; all.proofs.push([route.slice(9), state]); save(); console.log('{}');
  } else if (/^commits.*statuses$/.test(route)) console.log(JSON.stringify([all.status?.[route.split('/')[1]]].filter(Boolean)));
  else if (route === 'pulls') console.log(JSON.stringify(all.prs.filter((p) => p.state === 'OPEN').map(show)));
  else if (/^pulls\\/\\d+$/.test(route)) console.log(JSON.stringify(show(all.prs.find((p) => 'pulls/' + p.number === route))));
  else if (/^issues\\/\\d+\\/events$/.test(route)) {
    const pr = all.prs.find((p) => 'issues/' + p.number + '/events' === route);
    console.log(JSON.stringify(pr.at ? [{ event: 'labeled', label: { name: 'gx-ready' }, created_at: pr.at }] : []));
  } else fail('HTTP 404: ' + route);
  process.exit(0);
}
if (value('--repo') !== process.env.SLUG) fail('wrong repository');
const pr = all.prs.find((p) => String(p.number) === args[2]);
if (args[1] === 'list') console.log(JSON.stringify(all.prs.filter((p) => p.branch === value('--head') && p.state === 'OPEN')
  .map((p) => ({ number: p.number, reviewDecision: p.decision ?? '' }))));
if (args[1] === 'view') console.log(JSON.stringify({ state: pr.state, headRefOid: sha(pr), mergeCommit: pr.commit && { oid: pr.commit } }));
if (args[1] === 'merge') {
  if (all.refuse === pr.number) fail('the base branch policy prohibits the merge');
  if (sha(pr) !== value('--match-head-commit')) fail('head moved');
  const head = sha(pr);
  const tree = git('merge-tree', '--write-tree', 'main', head);
  Object.assign(pr, { commit: commit(tree, 'squash ' + pr.branch), headRefOid: head, state: 'MERGED' });
  save();
  if (all.moveAfter === pr.number) {
    git('update-ref', 'refs/heads/main', git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', git('rev-parse', 'elsewhere^{tree}'), '-p', 'main', '-m', 'moved'));
  }
}
`;

function fixture(t, prs, extra = {}, slug = 'acme/shop') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gx-batch-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = (...parts) => path.join(dir, ...parts);
  for (const name of ['bin', 'tmp']) fs.mkdirSync(at(name));
  fs.writeFileSync(at('bin/gh'), GH, { mode: 0o755 });
  const env = {
    ...process.env,
    FAKE_GH: at('gh.json'),
    FAKE_ORIGIN: at('origin.git'),
    RUNS: at('runs'),
    SLUG: slug,
    GUARDEX_GH_BIN: at('bin/gh'),
    TMPDIR: at('tmp'),
    XDG_CONFIG_HOME: at('config'),
    XDG_STATE_HOME: at('state'),
    GUARDEX_HEAVY_LOCAL: '1',
    GUARDEX_LAND_POLL_MS: '20',
    CLAUDE_CODE_REMOTE: '',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t'
  };
  const repo = at('repo');
  const git = (...args) => {
    const result = spawnSync('git', args, {
      cwd: fs.existsSync(repo) ? repo : dir,
      env,
      encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q', '--bare', '-b', 'main', at('origin.git'));
  git('init', '-q', '-b', 'main', repo);
  git('config', `url.${at('origin.git')}.insteadOf`, `https://github.com/${slug}.git`);
  git('remote', 'add', 'origin', `https://github.com/${slug}.git`);
  const push = (branch, files, from = 'main') => {
    git('checkout', '-q', '-B', branch, from);
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), text);
    }
    git('add', '-A');
    git('commit', '-qm', branch);
    git('push', '-q', 'origin', branch);
    const sha = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    return sha;
  };
  git('commit', '-q', '--allow-empty', '-m', 'first');
  push('main', { 'shared.txt': 'a\n' }, 'HEAD');
  push('elsewhere', { 'elsewhere.txt': 'x\n' });
  const heads = {};
  const rows = prs.map(({ files, ...row }, index) => {
    const number = index + 1;
    heads[number] = push(`work-${number}`, files ?? { [`f${number}.txt`]: `${number}\n` });
    return { number, branch: `work-${number}`, state: 'OPEN', ...row };
  });
  fs.writeFileSync(at('gh.json'), JSON.stringify({ prs: rows, proofs: [], ...extra }));
  fs.writeFileSync(at('runs'), '');
  git('config', 'guardex.landStatus', 'gx/gate');
  const checkIs = (script) => git('config', 'guardex.landCheck', `echo x >> "$RUNS"; ${script}`);
  checkIs('test ! -e broken');
  const hub = () => JSON.parse(fs.readFileSync(at('gh.json'), 'utf8'));
  /** A status that another gate gave. */
  const status = (number, state, context = 'gx/gate', description = 'from elsewhere') => {
    const all = hub();
    all.status = { ...all.status, [heads[number]]: { state, context, description } };
    fs.writeFileSync(at('gh.json'), JSON.stringify(all));
  };
  const guard = (entry) => {
    fs.mkdirSync(at('config/gitguardex'), { recursive: true });
    const settings = JSON.stringify({ repos: { 'Acme/Shop': entry } });
    fs.writeFileSync(at('config/gitguardex/merge-guard.json'), settings);
  };
  return {
    at,
    env,
    git,
    hub,
    status,
    guard,
    heads,
    push,
    checkIs,
    repo,
    batch: (...args) => {
      const result = spawnSync(process.execPath, [cli, 'batch', '--json', ...args], {
        cwd: repo,
        env,
        encoding: 'utf8'
      });
      return { status: result.status, err: result.stderr, ...JSON.parse(result.stdout) };
    },
    runs: () => fs.readFileSync(at('runs'), 'utf8').length / 2,
    merged: () =>
      hub()
        .prs.filter(({ state }) => state === 'MERGED')
        .map(({ number }) => number),
    proofs: (number) =>
      hub()
        .proofs.filter(([sha]) => sha === heads[number])
        .map(([, state]) => state),
    assertClean() {
      assert.equal(git('worktree', 'list').split('\n').length, 1);
      assert.deepEqual(
        fs.readdirSync(at('tmp')).filter((name) => name.startsWith('gx-batch-')),
        []
      );
      assert.equal(git('ls-remote', 'origin', 'refs/heads/gx-batch/*'), '');
      const land = path.join(repo, '.git/guardex/land');
      for (const turn of ['batch', 'merges/main'])
        assert.deepEqual(readTickets(path.join(land, turn)), []);
    }
  };
}

const numbers = (list) => list.map(({ number }) => number);

test('three green ones are merged after one check, in the order of their label', (t) => {
  const f = fixture(t, [
    { at: '2026-01-03T00:00:00Z' },
    { at: '2026-01-01T00:00:00Z' },
    { at: '2026-01-02T00:00:00Z' }
  ]);
  const result = f.batch();
  assert.equal(result.status, 0, result.err);
  assert.deepEqual(numbers(result.merged), [2, 3, 1]);
  assert.equal(f.runs(), 1);
  assert.equal(result.checkRuns, 1);
  for (const number of [1, 2, 3]) assert.deepEqual(f.proofs(number), ['success']);
  f.assertClean();
});

test('one red among four is found and named, the other three are merged', (t) => {
  const f = fixture(t, [{}, {}, { files: { broken: 'x' } }, {}]);
  const result = f.batch();
  assert.equal(result.status, 1, result.err);
  assert.deepEqual(result.red, [[3]]);
  assert.deepEqual(f.merged(), [1, 2, 4]);
  assert.equal(f.runs(), 4);
  assert.deepEqual(f.proofs(3), ['failure']);
  assert.deepEqual(f.proofs(4), ['success']);
  f.assertClean();
});

test('a red group that was not split further gets no failure proof', (t) => {
  const f = fixture(t, [{}, { files: { broken: 'x' } }]);
  f.git('config', 'guardex.batchTries', '0');
  const result = f.batch();
  assert.equal(result.status, 1, result.err);
  assert.deepEqual(result.red, [[1, 2]]);
  assert.deepEqual(f.merged(), []);
  assert.deepEqual(f.hub().proofs, []);
  assert.equal(f.runs(), 2); // the second one: is the base green by itself?
});

const BASE_RED = /the base itself is red, or the checks do not run in a fresh worktree/;
for (const [name, script, text] of [
  ['is red', 'exit 1', BASE_RED],
  ['lacks a dependency', 'test -d node_modules', BASE_RED],
  [
    'has no result',
    'ls f*.txt > /dev/null 2>&1 || exit 96; exit 1',
    /the check of the base alone gave no result; nothing was written/
  ]
])
  test(`a base that ${name}: nobody is blamed, nothing is written or merged`, (t) => {
    const f = fixture(t, [{}, {}]);
    f.checkIs(script);
    const result = f.batch();
    assert.equal(result.status, 96, result.err);
    assert.match(result.err, text);
    if (text !== BASE_RED) assert.doesNotMatch(result.err, /is red|was red/);
    assert.doesNotMatch(result.err, /\] red: /);
    assert.deepEqual([result.red, f.merged(), f.hub().proofs], [[], [], []]);
    f.assertClean();
  });

test('a single red one on a green base is blamed after the base was checked alone', (t) => {
  const f = fixture(t, [{ files: { broken: 'x' } }]);
  const result = f.batch();
  assert.equal(result.status, 1, result.err);
  assert.deepEqual([result.red, f.proofs(1), f.runs()], [[[1]], ['failure'], 2]);
  f.assertClean();
});

test('without guardex.landStatus the proof has the default name', (t) => {
  const f = fixture(t, [{}]);
  f.git('config', '--unset', 'guardex.landStatus');
  assert.equal(f.batch().status, 0);
  assert.deepEqual(f.proofs(1), ['success']);
  assert.deepEqual(f.hub().contexts, ['gx/gate']);
});

test('the settings of the guard name the status before guardex.landStatus', (t) => {
  const f = fixture(t, [{}]);
  f.guard({ context: 'guard/gate' });
  assert.equal(f.batch().status, 0);
  assert.deepEqual(f.hub().contexts, ['guard/gate']);
});

test('a gate of its own gives the status: only what is green there is merged, and nothing is written', (t) => {
  const f = fixture(t, [{}, {}, {}, {}]);
  f.guard({ context: 'guard/gate', gate: 'make gate' });
  f.status(1, 'success', 'guard/gate');
  f.status(2, 'pending', 'guard/gate');
  f.status(3, 'success', 'other/gate');
  const result = f.batch();
  assert.equal(result.status, 0, result.err);
  assert.deepEqual([f.merged(), numbers(result.leftOut)], [[1], [2, 3, 4]]);
  assert.match(result.leftOut[0].reason, /"guard\/gate" is not green .* make gate/);
  assert.deepEqual(f.hub().proofs, []);
  assert.ok(result.err.indexOf('gx does not write it: make gate') < result.err.indexOf('checking'));
  f.assertClean();

  // A refused merge takes nothing back that is not ours, and a red one is not written either.
  for (const change of [{ refuse: 1 }, {}]) {
    const g = fixture(t, [{ files: change.refuse ? undefined : { broken: 'x' } }], change);
    g.guard({ gate: 'make gate' });
    g.git('config', '--unset', 'guardex.landStatus');
    g.status(1, 'success');
    assert.equal(g.batch().status, 1);
    assert.deepEqual([g.merged(), g.hub().proofs], [[], []]);
  }
});

test('gx writes the status of the guard when its gate is gx, or the clone names it too', (t) => {
  for (const [context, gate] of [
    ['guard/gate', 'gx batch --only 1'],
    ['gx/gate', 'make gate']
  ]) {
    const f = fixture(t, [{}]);
    f.guard({ context, gate });
    const result = f.batch();
    assert.equal(result.status, 0, result.err);
    assert.deepEqual([f.proofs(1), f.hub().contexts], [['success'], [context]]);
  }
});

test('a red status of another gate is never overwritten, a pending one and our own are', (t) => {
  const f = fixture(t, [{}, {}, {}, {}]);
  f.status(1, 'failure');
  f.status(2, 'error');
  f.status(3, 'pending');
  f.status(4, 'failure', 'gx/gate', 'gx batch: red');
  const result = f.batch();
  assert.equal(result.status, 0, result.err);
  assert.deepEqual(
    [f.merged(), numbers(result.leftOut)],
    [
      [3, 4],
      [1, 2]
    ]
  );
  assert.match(result.leftOut[0].reason, /"failure" \(from elsewhere\) and not from gx/);
  assert.deepEqual([f.proofs(1), f.proofs(2)], [[], []]);
  assert.deepEqual([f.proofs(3), f.proofs(4)], [['success'], ['success']]);

  const only = fixture(t, [{}]);
  only.status(1, 'failure');
  assert.equal(only.batch().status, 3);
});

test('a red status that another gate gives during the check stops with 3 before any merge', (t) => {
  const f = fixture(t, [{}, {}]);
  const red = { state: 'failure', context: 'gx/gate', description: null };
  const script = `const fs = require('fs'); const all = JSON.parse(fs.readFileSync(process.env.FAKE_GH));
all.status = { '${f.heads[2]}': ${JSON.stringify(red)} }; fs.writeFileSync(process.env.FAKE_GH, JSON.stringify(all));`;
  fs.writeFileSync(f.at('red.js'), script);
  f.checkIs(`node "${f.at('red.js')}"`);
  const result = f.batch();
  assert.equal(result.status, 3, result.err);
  assert.deepEqual([f.merged(), f.hub().proofs, result.notMerged], [[], [], [1, 2]]);
  f.assertClean();
});

test('the focus checks for the paths of the batch run before the full ones', (t) => {
  const f = fixture(t, [{ files: { 'web/a.txt': 'a' } }, {}, { files: { 'web/bad': 'x' } }]);
  f.git('config', '--add', 'guardex.landFocus', 'web echo f >> "$RUNS"; test ! -e web/bad');
  f.git('config', '--add', 'guardex.landFocus', 'api exit 1');
  const result = f.batch();
  assert.equal(result.status, 1, result.err);
  assert.deepEqual([f.merged(), result.red, f.proofs(3)], [[1, 2], [[3]], ['failure']]);
  const order = fs.readFileSync(f.at('runs'), 'utf8').replaceAll('\n', '');
  // All: red at once. 1: green. 1+2+3 is red again, so 1+2, and 3 on top of them.
  assert.match(order, /^ffx/);
  f.assertClean();
});

test('a focus check that is red on the base alone blames nobody', (t) => {
  const f = fixture(t, [{ files: { 'web/a.txt': 'a' } }]);
  f.git('config', 'guardex.landFocus', 'web exit 1');
  const result = f.batch();
  assert.equal(result.status, 96, result.err);
  assert.match(result.err, BASE_RED);
  assert.deepEqual([result.red, f.hub().proofs, f.runs()], [[], [], 0]);
});

test('red only because the base is red, while another one repairs it: no failure proof', (t) => {
  const f = fixture(t, [{}, { files: { fixed: 'x' } }, { files: { broken: 'x' } }]);
  f.checkIs('test -e fixed && test ! -e broken');
  const result = f.batch();
  assert.equal(result.status, 1, result.err);
  assert.deepEqual([f.merged(), result.red, result.unclear], [[2], [[3]], [1]]);
  assert.deepEqual([f.proofs(1), f.proofs(3)], [[], ['failure']]);
  assert.doesNotMatch(result.err, /\] red: #1/);
  f.assertClean();
});

test('when only the base was red, the rest is no result and nobody is blamed', (t) => {
  const f = fixture(t, [{}, { files: { fixed: 'x' } }, { files: { broken: 'x' } }]);
  f.checkIs('test -e fixed');
  const result = f.batch('--only', '1,2');
  assert.equal(result.status, 0, result.err); // together they are green
  const g = fixture(t, [{ files: { old: 'x' } }, { files: { fixed: 'x' } }]);
  g.checkIs('test -e fixed && test ! -e old');
  const other = g.batch();
  assert.equal(other.status, 96, other.err);
  assert.match(other.err, /main was red by itself, so nobody is blamed: #1; merged: #2/);
  assert.deepEqual([other.red, other.unclear, g.proofs(1)], [[], [1], []]);
  const h = fixture(t, [{ files: { old: 'x' } }, { files: { fixed: 'x' } }]);
  h.checkIs('test ! -e old || exit 1; test -e fixed || exit 75');
  const none = h.batch();
  assert.equal(none.status, 96, none.err);
  assert.match(none.err, /main gave no result by itself, so nobody is blamed: #1; merged: #2/);
});

test('the first of a batch is blamed once the green base was checked alone', (t) => {
  const f = fixture(t, [{ files: { broken: 'x' } }, {}]);
  const result = f.batch();
  assert.equal(result.status, 1, result.err);
  assert.deepEqual([f.merged(), result.red, result.unclear], [[2], [[1]], []]);
  assert.deepEqual(f.proofs(1), ['failure']);
  assert.equal(result.checkRuns, 4);
  f.assertClean();
});

/** An incident of the base in the channel of the monitor. */
function incidents(f) {
  const base = f.git('rev-parse', 'origin/main');
  const file = f.at('state/gitguardex/main-health', `${base}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let at = Date.now() - 1000;
  return {
    file,
    report: (status) =>
      fs.writeFileSync(
        file,
        JSON.stringify({ base, status, kind: 'gate', owner: 'ci', updatedAt: (at += 1) })
      )
  };
}

test('an open incident of main is waited for before any check, and stops the batch when it stays', async (t) => {
  const f = fixture(t, [{}, {}], {}, MONITORED);
  const main = incidents(f);
  main.report('MAIN_BLOCKED');
  const stays = f.batch();
  assert.equal(stays.status, 96, stays.err);
  assert.match(stays.err, /MAIN_BLOCKED: shared repair still pending/);
  assert.deepEqual([f.runs(), f.merged()], [0, []]);
  f.assertClean();

  const child = spawn(process.execPath, [cli, 'batch'], { cwd: f.repo, env: f.env });
  const ended = new Promise((resolve) => child.on('close', resolve));
  let out = '';
  child.stdout.on('data', (data) => {
    out += data;
    if (/main health: .* is MAIN_BLOCKED/.test(out)) main.report('READY');
  });
  assert.equal(await ended, 0, out);
  assert.deepEqual([f.runs(), f.merged()], [1, [1, 2]]);
});

test('an incident that begins during the check merges nothing', (t) => {
  const f = fixture(t, [{}], {}, MONITORED);
  const main = incidents(f);
  main.report('MAIN_BLOCKED');
  fs.renameSync(main.file, f.at('incident'));
  f.checkIs(`cp "${f.at('incident')}" "${main.file}"`);
  const result = f.batch();
  assert.equal(result.status, 96, result.err);
  assert.deepEqual([f.runs(), f.merged(), f.hub().proofs], [1, [], []]);
  f.assertClean();
});

test('SIGTERM ends the wait for an incident', async (t) => {
  const f = fixture(t, [{}], {}, MONITORED);
  f.env.GUARDEX_LAND_POLL_MS = '200';
  incidents(f).report('MAIN_BLOCKED');
  const child = spawn(process.execPath, [cli, 'batch'], { cwd: f.repo, env: f.env });
  child.stdout.on('data', (data) => /MAIN_BLOCKED/.test(data) && child.kill('SIGTERM'));
  assert.equal(await new Promise((resolve) => child.on('close', resolve)), 143);
  f.assertClean();
});

test('an inherited GIT_DIR and its like reach neither git nor the checks', (t) => {
  const f = fixture(t, [{}]);
  const other = f.at('other');
  f.git('init', '-q', other);
  f.checkIs('test -z "$GIT_DIR$GIT_WORK_TREE$GIT_INDEX_FILE$GIT_PREFIX$GIT_COMMON_DIR"');
  Object.assign(f.env, {
    GIT_DIR: path.join(other, '.git'),
    GIT_WORK_TREE: other,
    GIT_INDEX_FILE: path.join(other, 'index'),
    GIT_PREFIX: 'x/',
    GIT_COMMON_DIR: path.join(other, '.git')
  });
  const result = f.batch();
  assert.equal(result.status, 0, result.err);
  assert.deepEqual(numbers(result.merged), [1]);
});

test('a conflict is left out and named', (t) => {
  const f = fixture(t, [
    { files: { 'shared.txt': 'b\n' } },
    { files: { 'shared.txt': 'c\n' } },
    {}
  ]);
  const result = f.batch();
  assert.equal(result.status, 0, result.err);
  assert.deepEqual(f.merged(), [1, 3]);
  assert.deepEqual(result.leftOut, [{ number: 2, reason: 'it conflicts in shared.txt' }]);
  assert.equal(f.runs(), 1);
  f.assertClean();
});

test('only reviewed, open work of this repository without a hold is taken, one serial path per batch', (t) => {
  const serial = (name) => ({ files: { [`migrations/${name}`]: name } });
  const f = fixture(t, [
    serial('a'),
    serial('b'),
    { labels: [] },
    { draft: true },
    { body: 'guardex:merge-hold' },
    { decision: 'CHANGES_REQUESTED' },
    { fork: 'other/shop' },
    { base: 'next' },
    { auto: {} },
    {},
    {}
  ]);
  f.git('config', 'guardex.landSerial', 'migrations');
  const dry = f.batch('--dry-run', '--max', '2');
  assert.equal(dry.status, 0, dry.err);
  assert.deepEqual(dry.batch, [1, 10]);
  assert.deepEqual(numbers(dry.leftOut), [4, 5, 6, 7, 9, 2]);
  assert.equal(f.runs(), 0);
  assert.deepEqual(f.merged(), []);
  f.assertClean();
  const only = f.batch('--only', '3,11');
  assert.equal(only.status, 0, only.err);
  assert.deepEqual(numbers(only.leftOut), [3]);
  assert.deepEqual(f.merged(), [11]);
});

test('a base that moves between two merges stops the rest', (t) => {
  const f = fixture(t, [{}, {}, {}], { moveAfter: 1 });
  const result = f.batch();
  assert.equal(result.status, 96, result.err);
  assert.deepEqual(f.merged(), [1]);
  assert.deepEqual(result.notMerged, [2, 3]);
  assert.match(result.err, /moved meanwhile\. Merged: #1; not merged: #2, #3/);
  assert.deepEqual(f.proofs(2), []);
  assert.equal(f.runs(), 1);
  f.assertClean();
});

test('a base that moved during the check merges nothing', (t) => {
  const f = fixture(t, [{}, {}]);
  f.checkIs('git -C "$FAKE_ORIGIN" update-ref refs/heads/main elsewhere');
  const result = f.batch();
  assert.equal(result.status, 96, result.err);
  assert.deepEqual(f.merged(), []);
  assert.equal(f.runs(), 1);
});

test('a head pushed during the check is not merged, nor what was checked with it', (t) => {
  const f = fixture(t, [{}, {}]);
  f.checkIs('git -C "$FAKE_ORIGIN" update-ref refs/heads/work-2 elsewhere');
  const result = f.batch();
  assert.equal(result.status, 96, result.err);
  assert.deepEqual(f.merged(), []);
  assert.match(result.err, /#2: it got new commits/);
  assert.deepEqual(f.hub().proofs, []);
  assert.equal(f.runs(), 1);
  f.assertClean();
});

test('a refused merge takes its proof back and stops', (t) => {
  const f = fixture(t, [{}, {}, {}], { refuse: 2 });
  const result = f.batch();
  assert.equal(result.status, 1, result.err);
  assert.deepEqual(f.merged(), [1]);
  assert.deepEqual(f.proofs(2), ['success', 'pending']);
  assert.deepEqual(f.proofs(3), []);
  f.assertClean();
});

test('SIGTERM leaves no worktree, branch or ticket', async (t) => {
  const f = fixture(t, [{}, {}]);
  f.checkIs('sleep 60');
  const child = spawn(process.execPath, [cli, 'batch'], { cwd: f.repo, env: f.env });
  const ended = new Promise((resolve) => child.on('close', resolve));
  for (let i = 0; i < 1000 && !f.runs(); i += 1)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.notEqual(f.git('ls-remote', 'origin', 'refs/heads/gx-batch/*'), '');
  child.kill('SIGTERM');
  assert.equal(await ended, 143);
  assert.deepEqual(f.merged(), []);
  assert.equal(f.runs(), 1);
  f.assertClean();
});

test('a check without a result merges nothing', (t) => {
  const f = fixture(t, [{}, {}]);
  let runs = 0;
  for (const code of [96, 75, 78, 124, 126, 127, 137]) {
    f.checkIs(`exit ${code}`);
    const result = f.batch();
    assert.equal(result.status, 96, result.err);
    runs += 1;
    assert.equal(f.runs(), runs);
  }
  assert.deepEqual(f.merged(), []);
  assert.deepEqual(f.hub().proofs, []);
  f.assertClean();
});

test('one batch per clone, and it waits for the merge turn of gx land', async (t) => {
  const f = fixture(t, [{}]);
  const land = path.join(f.repo, '.git/guardex/land');
  const other = takeTicket(path.join(land, 'batch'), 'gx batch');
  assert.equal(f.batch().status, 96);
  assert.equal(f.runs(), 0);
  other.release();
  const turn = takeTicket(path.join(land, 'merges/main'), 'agent/other');
  const child = spawn(process.execPath, [cli, 'batch'], { cwd: f.repo, env: f.env });
  const ended = new Promise((resolve) => child.on('close', resolve));
  let out = '';
  child.stdout.on('data', (data) => (out += data));
  for (let i = 0; i < 1000 && !out.includes('waiting for the turn'); i += 1)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(out, /waiting for the turn, ahead: agent\/other/);
  assert.deepEqual(f.merged(), []);
  turn.release();
  assert.equal(await ended, 0);
  assert.deepEqual(f.merged(), [1]);
});

test('the search finds any single red one of five and proves the last tree', () => {
  for (let bad = 1; bad <= 5; bad += 1) {
    const looking = plan.search([1, 2, 3, 4, 5], 4);
    let runs = 0;
    let last;
    let step = looking.next();
    while (!step.done) {
      runs += 1;
      const green = !step.value.includes(bad);
      if (green) last = step.value;
      step = looking.next({ green, members: step.value });
    }
    assert.deepEqual(
      step.value.red.map(({ members }) => members),
      [[bad]]
    );
    assert.deepEqual(
      step.value.good,
      [1, 2, 3, 4, 5].filter((one) => one !== bad)
    );
    assert.deepEqual(step.value.good, last);
    assert.ok(runs <= 5);
  }
  assert.equal(plan.verdict([1, 96]), 'none');
  assert.equal(plan.verdict([0, 1]), 'red');
  assert.deepEqual(
    numbers(
      plan.inOrder([{ number: 3 }, { number: 1 }, { number: 7, labeledAt: '2026-01-01T00:00:00Z' }])
    ),
    [7, 1, 3]
  );
});

test('wrong options are refused', () => {
  assert.deepEqual(parseArgs(['--max', '2', '--only', '12,15', '--base', 'dev']), {
    max: 2,
    only: [12, 15],
    base: 'dev'
  });
  for (const args of [
    ['--max', '0'],
    ['--max', '1,2'],
    ['--only', 'x'],
    ['--only'],
    ['--base'],
    ['--wat']
  ])
    assert.throws(() => parseArgs(args), { code: 2 });
});
