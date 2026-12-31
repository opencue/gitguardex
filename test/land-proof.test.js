'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cli = path.resolve(__dirname, '../package/gitguardex/bin/multiagent-safety.js');
const { MONITORED } = require('../package/gitguardex/src/land/index');
const { publicCommand } = require('../package/gitguardex/src/land/proof');
const { chosenRepos, guard } = require('../package/gitguardex/src/merge-guard/decide');

// A GitHub of one JSON file. `calls` is a file of its own: the checks change the state meanwhile.
const GH = `#!/usr/bin/env node
const fs = require('fs'); const { execFileSync } = require('child_process');
const args = process.argv.slice(2); const file = process.env.FAKE_GH;
const all = JSON.parse(fs.readFileSync(file, 'utf8'));
const save = () => { fs.writeFileSync(file + process.pid, JSON.stringify(all)); fs.renameSync(file + process.pid, file); };
const value = (name) => args[args.indexOf(name) + 1];
const git = (...a) => execFileSync('git', ['-C', process.env.FAKE_ORIGIN, ...a], { encoding: 'utf8' }).trim();
const fail = (text) => { console.error(text); process.exit(1); };
const fields = args.flatMap((arg, i) => (args[i - 1] === '-f' ? [arg.split('=')] : []));
const body = args.includes('--input') ? JSON.parse(fs.readFileSync(0, 'utf8')) : fields.length ? Object.fromEntries(fields) : undefined;
fs.appendFileSync(file + '.calls', JSON.stringify({ call: args.join(' '), body }) + '\\n');
const headOf = (pr) => (pr.state === 'OPEN' ? git('rev-parse', pr.branch) : pr.headRefOid);
const merge = (pr) => {
  const head = headOf(pr);
  const oid = git('commit-tree', head + '^{tree}', '-p', 'main', '-m', 'squash');
  if (!all.notOnBase) git('update-ref', 'refs/heads/main', oid);
  Object.assign(pr, { state: 'MERGED', headRefOid: head, mergeCommit: { oid } }); save();
};
const pr = all.prs[0];
if (args[0] === 'act') {
  if (args[1] === 'merged') merge(pr);
  if (args[1] === 'red') { all.statuses = [{ context: 'team/gate', state: 'error', description: null }]; save(); }
  if (args[1] === 'closed') { Object.assign(pr, { headRefOid: headOf(pr), state: 'CLOSED' }); save(); }
  if (args[1] === 'moved') git('update-ref', 'refs/heads/' + pr.branch, git('commit-tree', 'main^{tree}', '-p', pr.branch, '-m', 'x'));
  process.exit(0);
}
const cloud = process.env.CLAUDE_CODE_REMOTE === 'true';
if (args[0] === 'api') {
  const url = new URL('https://x/' + args.find((a) => a.startsWith('repos/')));
  const route = (args.includes('-X') ? value('-X') : 'GET') + ' ' + url.pathname.split('/').slice(4).join('/');
  let answer = {};
  const show = (p) => ({ number: 1, state: p.state === 'OPEN' ? 'open' : 'closed', merged: p.state === 'MERGED', merged_at: p.state === 'MERGED' ? 'now' : null,
    merge_commit_sha: p.mergeCommit?.oid, html_url: p.url, draft: false, head: { sha: headOf(p), repo: { full_name: 'acme/shop' } }, base: { ref: 'main', repo: { full_name: 'acme/shop' } } });
  if (/statuses/.test(route)) {
    if (all.forbidden) fail('HTTP 403: Resource not accessible');
    if (route.startsWith('GET')) answer = all.statuses ?? [];
  } else if (route === 'GET pulls/1' && !cloud && all.down) fail('error connecting');
  else if (route === 'GET pulls/1') answer = show(pr);
  else if (route === 'GET pulls') answer = all.prs.filter((p) => (p.state === 'OPEN') === (url.searchParams.get('state') === 'open')).map(show);
  else if (route === 'POST pulls') { all.prs.push({ number: 1, branch: body.head, state: 'OPEN', url: 'pull/1', baseRefName: 'main' }); save(); }
  else if (/commits.*status$/.test(route)) answer = { total_count: 0 };
  else if (/check-runs$/.test(route)) answer = { check_runs: [] };
  else if (route === 'PUT pulls/1/merge') { if (args.includes('--input') || body.sha !== headOf(pr) || body.merge_method !== 'squash') fail('unclear merge'); if (all.refuse) fail('refused by a rule'); merge(pr); }
  else fail('HTTP 404 ' + route);
  console.log(JSON.stringify(answer));
  process.exit(0);
}
if (cloud) fail('HTTP 403: GraphQL');
if (args[1] === 'list') console.log(JSON.stringify(all.prs.filter((p) => p.state === value('--state').toUpperCase()).map((p) => ({ ...p, isDraft: all.draft, headRefOid: headOf(p) }))));
if (args[1] === 'create') { all.prs.push({ number: 1, branch: value('--head'), state: 'OPEN', url: 'pull/1', baseRefName: 'main' }); save(); }
if (args[1] === 'merge') { if (all.refuse) fail('refused by a rule'); merge(pr); }
if (args[1] === 'view') console.log(JSON.stringify({ ...pr, headRefOid: headOf(pr) }));
`;

function fixture(
  t,
  {
    check = 'true',
    files = { 'b.txt': 'b\n' },
    state = {},
    env: more = {},
    open = false,
    slug = 'acme/shop'
  } = {}
) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gx-proof-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = (...parts) => path.join(dir, ...parts);
  fs.mkdirSync(at('bin'));
  fs.mkdirSync(at('tmp'));
  const tool = (name, text) => fs.writeFileSync(at('bin', name), text, { mode: 0o755 });
  tool('gh', GH);
  tool('claude', `#!/bin/sh\ncat > /dev/null\necho '{"findings":[]}'\n`);
  tool(
    'fcc-worker',
    `#!/bin/sh\necho "$*" >> "${at('worker')}"
[ "$4" != --detach ] || echo "detached id $6 https://claude.ai/code/session_a"\n`
  );
  const prs = open
    ? [{ number: 1, branch: 'work', state: 'OPEN', url: 'pull/1', baseRefName: 'main' }]
    : [];
  fs.writeFileSync(at('gh.json'), JSON.stringify({ prs, ...state }));
  fs.writeFileSync(at('gh.json.calls'), '');
  const env = {
    ...process.env,
    PATH: at('bin') + path.delimiter + process.env.PATH,
    ...{ FAKE_GH: at('gh.json'), FAKE_ORIGIN: at('origin.git'), TMPDIR: at('tmp') },
    ...{
      XDG_CONFIG_HOME: at('config'),
      XDG_STATE_HOME: at('state'),
      GUARDEX_HEAVY_LOCAL: '1',
      GUARDEX_REVIEW_BUG_HUNTER: '0'
    },
    ...{ GUARDEX_GH_BIN: at('bin/gh'), GUARDEX_REVIEW_CLAUDE_BIN: at('bin/claude') },
    ...{ GUARDEX_LAND_POLL_MS: '100', CLAUDE_CODE_REMOTE: '' },
    ...{ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    ...{
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t'
    },
    ...more
  };
  const git = (...args) => {
    const result = spawnSync('git', args, {
      cwd: fs.existsSync(at('repo')) ? at('repo') : dir,
      env,
      encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = (some) => {
    for (const [name, text] of Object.entries(some)) {
      fs.mkdirSync(path.dirname(at('repo', name)), { recursive: true });
      fs.writeFileSync(at('repo', name), text, { mode: name.endsWith('.sh') ? 0o755 : 0o644 });
    }
    git('add', '-A');
    git('commit', '-qm', 'work');
  };
  git('init', '-q', '--bare', '-b', 'main', at('origin.git'));
  git('init', '-q', '-b', 'main', at('repo'));
  git('config', `url.${at('origin.git')}.insteadOf`, `https://github.com/${slug}.git`);
  git('remote', 'add', 'origin', `https://github.com/${slug}.git`);
  git('config', 'guardex.landReviewer', 'claude');
  git('config', 'guardex.landCheck', check);
  git('config', 'guardex.landStatus', 'team/gate');
  commit({
    'a.txt': 'a\n',
    'scripts/remote-check.sh': '#!/bin/sh\nexit 0\n',
    'scripts/help.sh': 'one\n'
  });
  git('push', '-q', 'origin', 'main');
  git('checkout', '-q', '-b', 'work');
  commit(files);
  if (open) git('push', '-q', 'origin', 'work');
  const calls = () =>
    fs
      .readFileSync(at('gh.json.calls'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  return {
    ...{ at, git, calls },
    head: git('rev-parse', 'HEAD'),
    guardSettings(text) {
      fs.mkdirSync(at('config/gitguardex'), { recursive: true });
      fs.writeFileSync(at('config/gitguardex/merge-guard.json'), text);
    },
    start(...args) {
      const child = spawn(process.execPath, [cli, 'land', ...args], { cwd: at('repo'), env });
      let out = '';
      child.stdout.on('data', (data) => (out += data));
      child.stderr.on('data', (data) => (out += data));
      const ended = new Promise((resolve) =>
        child.on('close', (status) => resolve({ status, out }))
      );
      return { child, ended };
    },
    /** What was written, and where between the other calls. */
    written: () =>
      calls().flatMap(({ call, body }, index) =>
        /POST .*statuses/.test(call) ? [{ call, body, index }] : []
      ),
    merges: () =>
      calls().flatMap(({ call }, index) => (/^pr merge|\/merge /.test(call) ? [index] : [])),
    /** Nothing of a run is left: no process of a check, no ticket, no temporary worktree. */
    assertGone() {
      const pid = Number(fs.readFileSync(at('pid'), 'utf8'));
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      const tickets = fs
        .readdirSync(at('repo/.git/guardex/land'), { recursive: true })
        .filter(
          (name) =>
            /(runs|turns|merges)\/./.test(name) &&
            fs.statSync(at('repo/.git/guardex/land', name)).isFile()
        );
      assert.deepEqual(tickets, []);
      assert.equal(git('worktree', 'list').split('\n').length, 1);
      assert.deepEqual(
        fs.readdirSync(at('tmp')).filter((name) => name.startsWith('gx-')),
        []
      );
    }
  };
}

const helper = { 'scripts/help.sh': 'two\n' };
const launcher = `scripts/remote-check.sh "pnpm gate"`;
/** Says its process, does `act` on GitHub, and would then run for a minute. */
const long = (act = 'none') => `echo $$ > ../pid; "$GUARDEX_GH_BIN" act ${act}; exec sleep 60`;

describe('gx land and the proof on GitHub', { concurrency: 4 }, () => {
  for (const [name, options] of Object.entries({
    'on this computer': {},
    'by a remote launcher': { check: launcher, env: { GUARDEX_HEAVY_LOCAL: '0' } },
    'by an external runner, for a change under scripts/': {
      check: launcher,
      files: helper,
      env: { GUARDEX_HEAVY_LOCAL: '0' },
      runner: true
    },
    'in a cloud session': { env: { CLAUDE_CODE_REMOTE: 'true' } }
  })) {
    test(`green checks ${name}: success on exactly this commit, before the merge`, async (t) => {
      const f = fixture(t, options);
      if (options.runner) f.git('config', 'guardex.landScriptsRunner', 'fcc-worker');
      const { status, out } = await f.start().ended;
      assert.equal(status, 0, out);
      const [proof, ...others] = f.written();
      assert.deepEqual(others, []);
      assert.match(proof.call, new RegExp(`repos/acme/shop/statuses/${f.head} `));
      assert.deepEqual([proof.body.state, proof.body.context], ['success', 'team/gate']);
      assert.equal(f.merges().length, 1);
      assert.ok(proof.index < f.merges()[0]);
      assert.equal(fs.existsSync(f.at('worker')), Boolean(options.runner));
    });
  }

  test('without guardex.landStatus nothing is asked or written', async (t) => {
    for (const check of ['true', 'false']) {
      const f = fixture(t, { check });
      f.git('config', '--unset', 'guardex.landStatus');
      const { status, out } = await f.start().ended;
      assert.equal(status, check === 'true' ? 0 : 1, out);
      assert.ok(!f.calls().some(({ call }) => call.includes('statuses')));
    }
  });

  test('the settings of the guard name the status, before and without guardex.landStatus', async (t) => {
    for (const [own, entry, name] of [
      ['team/gate', { context: 'guard/gate' }, 'guard/gate'],
      [null, { context: 'guard/gate' }, 'guard/gate'],
      [null, {}, 'gx/gate']
    ]) {
      const f = fixture(t);
      if (!own) f.git('config', '--unset', 'guardex.landStatus');
      f.guardSettings(JSON.stringify({ repos: { 'Acme/Shop': entry } }));
      const { status, out } = await f.start().ended;
      assert.equal(status, 0, out);
      assert.deepEqual(
        f.written().map(({ body }) => [body.state, body.context]),
        [['success', name]]
      );
    }
  });

  test('a gate of its own gives the status: gx says so first, writes nothing and needs its success', async (t) => {
    const entry = { context: 'guard/gate', gate: 'make gate' };
    for (const [state, code] of [
      ['success', 0],
      ['pending', 3],
      [null, 3]
    ]) {
      const statuses = state ? [{ context: 'guard/gate', state }] : [];
      const f = fixture(t, { state: { statuses } });
      f.guardSettings(JSON.stringify({ repos: { 'acme/shop': entry } }));
      const { status, out } = await f.start().ended;
      assert.equal(status, code, out);
      assert.ok(out.indexOf('gx does not write it: make gate') < out.indexOf('1 check(s)'), out);
      assert.ok(out.includes('gx does not write it: make gate'));
      if (code) assert.match(out, /not merged: the status "guard\/gate" is not green/);
      assert.deepEqual([f.written().length, f.merges().length], [0, code ? 0 : 1]);
    }
    const red = fixture(t, { check: 'false' });
    red.guardSettings(JSON.stringify({ repos: { 'acme/shop': entry } }));
    assert.equal((await red.start().ended).status, 1);
    assert.deepEqual(red.written(), []);
    red.git('config', 'guardex.landCloud', 'claude');
    const cloud = await red.start('--cloud').ended;
    assert.equal(cloud.status, 2, cloud.out);
    assert.ok(!fs.existsSync(red.at('worker')));
  });

  test('gx writes the status of the guard when its gate is gx, or the clone names it too', async (t) => {
    for (const entry of [
      { context: 'guard/gate', gate: 'gx land' },
      { context: 'team/gate', gate: 'make gate' }
    ]) {
      const f = fixture(t);
      f.guardSettings(JSON.stringify({ repos: { 'acme/shop': entry } }));
      const { status, out } = await f.start().ended;
      assert.equal(status, 0, out);
      assert.deepEqual(
        f.written().map(({ body }) => [body.state, body.context]),
        [['success', entry.context]]
      );
    }
  });

  test('a red status of another gate is not overwritten and stops the merge with 3', async (t) => {
    for (const [state, description, code] of [
      ['failure', 'e2e failed', 3],
      ['error', null, 3],
      ['pending', 'runs', 0],
      ['failure', 'gx land: failed: npm test', 0]
    ]) {
      const f = fixture(t, {
        state: { statuses: [{ context: 'team/gate', state, description }] }
      });
      const { status, out } = await f.start().ended;
      assert.equal(status, code, out);
      if (code) assert.match(out, /not merged: the status "team\/gate" is .* not from gx/);
      assert.deepEqual([f.written().length, f.merges().length], code ? [0, 0] : [1, 1]);
    }
    const f = fixture(t, { check: '"$GUARDEX_GH_BIN" act red; exit 1', open: true });
    const { status, out } = await f.start().ended;
    assert.equal(status, 1, out);
    assert.deepEqual(f.written(), []);
  });

  test('settings of the guard that cannot be read stop before any check', async (t) => {
    const f = fixture(t, { check: 'touch ../ran' });
    f.guardSettings('{');
    const { status, out } = await f.start().ended;
    assert.equal(status, 2, out);
    assert.match(out, /merge-guard\.json cannot be read/);
    assert.ok(!fs.existsSync(f.at('ran')));
  });

  test('the guard lets the merge of a cloud session through', async (t) => {
    const f = fixture(t, { env: { CLAUDE_CODE_REMOTE: 'true' } });
    const { status, out } = await f.start().ended;
    assert.equal(status, 0, out);
    const args = f.calls()[f.merges()[0]].call.split(' ');
    const world = {
      env: {},
      repos: chosenRepos(() => ({ repos: { 'acme/shop': {} } })),
      aliases: () => '',
      api: ([route]) =>
        route.includes('/statuses')
          ? '[{"context":"gx/gate","state":"success"}]'
          : JSON.stringify({ head: { sha: f.head } })
    };
    assert.equal(guard(args, world), args);
  });

  test('an incident that begins during the checks is waited out, and then the checks run again', async (t) => {
    const f = fixture(t, { slug: MONITORED, check: '../incident' });
    const base = f.git('rev-parse', 'origin/main');
    const file = f.at('state/gitguardex/main-health', `${base}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const incident = { base, status: 'MAIN_BLOCKED', kind: 'gate', owner: 'ci' };
    fs.writeFileSync(
      f.at('incident'),
      `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync('../runs', 'x');
if (fs.readFileSync('../runs', 'utf8') === 'x')
  fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify({ ...${JSON.stringify(incident)}, updatedAt: Date.now() }));
`,
      { mode: 0o755 }
    );
    const { child, ended } = f.start();
    let seen = '';
    child.stdout.on('data', (data) => {
      seen += data;
      if (/main health: .* is MAIN_BLOCKED/.test(seen))
        fs.writeFileSync(
          file,
          JSON.stringify({ ...incident, status: 'READY', updatedAt: Date.now() + 1 })
        );
    });
    const { status, out } = await ended;
    assert.equal(status, 0, out);
    assert.match(out, /MAIN_BLOCKED/);
    assert.equal(fs.readFileSync(f.at('runs'), 'utf8'), 'xx');
    assert.equal(f.merges().length, 1);
  });

  test('a red check writes failure with its name and not its output', async (t) => {
    const f = fixture(t, { check: 'cat ../secret; exit 1' });
    fs.writeFileSync(f.at('secret'), 'hidden-text');
    const { status, out } = await f.start().ended;
    assert.equal(status, 1, out);
    assert.match(out, /hidden-text/);
    const [{ body }, ...others] = f.written();
    assert.deepEqual(others, []);
    assert.deepEqual(body, {
      state: 'failure',
      context: 'team/gate',
      description: 'gx land: failed: cat ../secret; exit 1'
    });
    assert.deepEqual(f.merges(), []);
  });

  test('the public command has no variables and no credentials', () => {
    for (const [command, shown] of [
      ['A=1 B="x y" npm test', 'npm test'],
      ["env A='s p' make gate && C=$(cat key) run", 'env make gate && run'],
      ['bash -c "KEY=abc npm test"', 'bash -c "npm test"'],
      ['curl https://me:pa/ss@host/x', 'curl ***@host/x'],
      [
        'run --token abc --password="d e" --api-key=k all',
        'run --token *** --password=*** --api-key=*** all'
      ],
      ['node check-secrets.js --all && npm run a:b', 'node check-secrets.js --all && npm run a:b']
    ])
      assert.equal(publicCommand(command), shown);
  });

  test('a red check with a secret in its command is public without it', async (t) => {
    const f = fixture(t, { check: 'KEY=hidden-a false --token hidden-b' });
    assert.equal((await f.start().ended).status, 1);
    assert.equal(f.written()[0].body.description, 'gx land: failed: false --token ***');
  });

  for (const code of [126, 127])
    test(`exit ${code}: the check could not run, which is no result`, async (t) => {
      const f = fixture(t, { check: `echo x >> ../runs; exit ${code}` });
      const { status, out } = await f.start().ended;
      assert.equal(status, 96, out);
      assert.match(out, /could not run/);
      assert.equal(fs.readFileSync(f.at('runs'), 'utf8'), 'x\n');
      assert.deepEqual([f.written(), f.merges()], [[], []]);
    });

  for (const code of [75, 78, 96, 124, 137])
    test(`exit ${code} is no result and writes nothing`, async (t) => {
      const f = fixture(t, { check: `exit ${code}` });
      const { status, out } = await f.start().ended;
      assert.notEqual(status, 0, out);
      assert.deepEqual([f.written(), f.merges()], [[], []]);
    });

  test('a stopped run writes nothing, whatever its check ends with', async (t) => {
    for (const code of [0, 1]) {
      const f = fixture(t, {
        check: `trap 'exit ${code}' TERM; echo $$ > ../pid; while :; do sleep 0.1; done`
      });
      const { child, ended } = f.start();
      while (!fs.existsSync(f.at('pid')) || !fs.readFileSync(f.at('pid'), 'utf8'))
        await new Promise((next) => setTimeout(next, 20));
      child.kill('SIGTERM');
      assert.equal((await ended).status, 143);
      assert.deepEqual([f.written(), f.merges()], [[], []]);
      f.assertGone();
    }
  });

  test('a commit that went on in the worktree gets no red proof', async (t) => {
    const f = fixture(t, { check: 'git commit -q --allow-empty -m more; exit 1' });
    assert.equal((await f.start().ended).status, 1);
    assert.deepEqual(f.written(), []);
  });

  test('a success that is there already is not written again', async (t) => {
    const f = fixture(t, { state: { statuses: [{ context: 'team/gate', state: 'success' }] } });
    const { status, out } = await f.start().ended;
    assert.equal(status, 0, out);
    assert.deepEqual(f.written(), []);
  });

  test('a status that cannot be written is one warning, and a refused merge says why', async (t) => {
    const env = { CLAUDE_CODE_REMOTE: 'true' };
    const warning = /the status "team\/gate" could not be written: .*HTTP 403/g;
    const merged = fixture(t, { env, state: { forbidden: true } });
    const good = await merged.start().ended;
    assert.equal(good.status, 0, good.out);
    assert.equal(good.out.match(warning).length, 1);
    const refused = fixture(t, { env, state: { forbidden: true, refuse: true } });
    const bad = await refused.start().ended;
    assert.equal(bad.status, 1, bad.out);
    assert.equal(bad.out.match(warning).length, 2); // The warning, and the reason at the end.
    assert.match(bad.out, /not merged: [\s\S]*refused by a rule[\s\S]*could not be written/);
  });

  test('the status name travels with a job for a cloud session', async (t) => {
    const f = fixture(t, { state: { draft: true } });
    f.git('config', 'guardex.landCloud', 'claude');
    const { status, out } = await f.start('--cloud').ended;
    assert.equal(status, 0, out);
    const job = fs.readFileSync(f.at('worker'), 'utf8').trim().split(' ').pop();
    assert.equal(JSON.parse(Buffer.from(job, 'base64')).status, 'team/gate');
  });
});

describe('gx land stops when its checks are for nothing', { concurrency: 4 }, () => {
  for (const [act, code, text] of [
    ['merged', 0, /merged meanwhile[\s\S]*without a finished check/],
    ['closed', 3, /was closed, not merged/],
    ['moved', 3, /has other commits now/]
  ])
    test(`${act} by somebody else`, async (t) => {
      const f = fixture(t, { check: long(act), open: true });
      const began = Date.now();
      const { status, out } = await f.start().ended;
      assert.equal(status, code, out);
      assert.match(out, text);
      assert.ok(Date.now() - began < 30_000);
      assert.deepEqual([f.written(), f.merges()], [[], []]);
      f.assertGone();
    });

  test('merged by somebody else after a check ended red: red on GitHub and by its name', async (t) => {
    const f = fixture(t, { check: 'echo why; exit 1', open: true });
    f.git('config', '--add', 'guardex.landCheck', `sleep 1; ${long('merged')}`);
    const { status, out } = await f.start().ended;
    assert.equal(status, 0, out);
    assert.match(
      out,
      /exit 1: echo why; exit 1[\s\S]*merged meanwhile[\s\S]*It is red here: echo why; exit 1\./
    );
    assert.doesNotMatch(out, /without a finished check/);
    assert.deepEqual(
      f.written().map(({ body }) => [body.state, body.description]),
      [['failure', 'gx land: failed: echo why; exit 1']]
    );
    f.assertGone();
  });

  test('merged by somebody else: the findings of a finished review are shown', async (t) => {
    const f = fixture(t, { check: `sleep 2; ${long('merged')}`, open: true });
    const finding = { severity: 'high', path: 'b.txt', line: 1, message: 'loses data' };
    const answer = JSON.stringify({ findings: [finding] });
    fs.writeFileSync(f.at('bin/claude'), `#!/bin/sh\ncat > /dev/null\necho '${answer}'\n`);
    const { status, out } = await f.start().ended;
    assert.equal(status, 0, out);
    assert.match(out, /review: blocked, 1 finding[\s\S]*high b\.txt:1 loses data/);
    assert.match(out, /without a finished check/);
    assert.deepEqual(f.written(), []);
  });

  test('merged by somebody else while only the review ran: green checks are called green', async (t) => {
    const f = fixture(t, { open: true });
    fs.writeFileSync(
      f.at('bin/claude'),
      `#!/bin/sh\nsleep 1\ncd "${f.at('repo')}"\n${long('merged')}\n`
    );
    const { status, out } = await f.start().ended;
    assert.equal(status, 0, out);
    assert.match(out, /The checks here were green, the review was not finished\./);
    f.assertGone();
  });

  test('a remote launcher in its temporary worktree is ended too', async (t) => {
    const f = fixture(t, { check: launcher, open: true, env: { GUARDEX_HEAVY_LOCAL: '0' } });
    const script = `#!/bin/sh\necho $$ > "${f.at('pid')}"\n"$GUARDEX_GH_BIN" act closed\nexec sleep 60\n`;
    f.git('checkout', '-q', 'main');
    fs.writeFileSync(f.at('repo/scripts/remote-check.sh'), script);
    f.git('commit', '-qam', 'slow');
    f.git('push', '-q', 'origin', 'main');
    f.git('checkout', '-q', 'work');
    const { status, out } = await f.start().ended;
    assert.equal(status, 3, out);
    f.assertGone();
  });

  test('a merge that is not on the base is no success', async (t) => {
    const f = fixture(t, { check: long('merged'), open: true, state: { notOnBase: true } });
    const { status, out } = await f.start().ended;
    assert.equal(status, 1, out);
    assert.match(out, /not on main/);
  });

  test('no answer from GitHub stops nothing', async (t) => {
    const f = fixture(t, { check: 'sleep 1', open: true, state: { down: true } });
    const { status, out } = await f.start().ended;
    assert.equal(status, 0, out);
    assert.ok(f.calls().some(({ call }) => call === 'api repos/acme/shop/pulls/1'));
    assert.equal(f.written().length, 1);
  });

  test('without an open pull request, and without a minute gone by, nothing is asked', async (t) => {
    for (const options of [{}, { open: true, env: { GUARDEX_LAND_POLL_MS: '' } }]) {
      const f = fixture(t, { check: 'sleep 1', ...options });
      const { status, out } = await f.start().ended;
      assert.equal(status, 0, out);
      assert.ok(!f.calls().some(({ call }) => call === 'api repos/acme/shop/pulls/1'));
    }
  });
});
