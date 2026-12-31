const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

// A GitHub of one JSON file. The list can lag behind (`listed`): then a head moved after the page.
const GH = `#!/usr/bin/env node
const fs = require('fs');
const file = process.env.FAKE_GH; const all = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(file + '.calls', args.join(' ').replace(/\\s+/g, ' ') + '\\n');
const fail = (text) => { console.error(text); process.exit(1); };
if (all.down) fail('error connecting to api.github.com');
const field = (name) => args.find((a) => a.startsWith(name + '='))?.slice(name.length + 1);
const value = (name) => args[args.indexOf(name) + 1];
const upper = (s) => s && { state: s.state.toUpperCase(), description: s.description };
const show = (p) => ({ ...p, commits: { nodes: p.commits.map((oid) => ({ commit: { oid, status: {
  context: upper((all.statuses[oid] || []).find((s) => s.context === field('context'))) || null } } })) } });
if (args[1] === 'graphql') {
  if (field('owner') + '/' + field('name') !== 'acme/shop') fail('Could not resolve to a Repository');
  const n = field('number');
  const repository = n ? { pullRequest: show(all.prs.find((p) => String(p.number) === n)) }
    : { pullRequests: { pageInfo: { hasNextPage: !!all.pages && !field('after'), endCursor: 'c1' },
        nodes: all.prs.filter((p) => p.state === 'OPEN' && (!all.pages || (p.number > 5) === !!field('after'))).map(show) } };
  console.log(JSON.stringify({ data: { repository } }));
} else if (args[0] === 'api') {
  const sha = /^repos\\/acme\\/shop\\/commits\\/(\\w+)\\/statuses/.exec(args[1])?.[1];
  if (!sha) fail('HTTP 404');
  if (all.failStatuses) fail('HTTP 502');
  console.log(JSON.stringify(all.lateStatuses?.[sha] || all.statuses[sha] || []));
} else {
  const pr = all.prs.find((p) => String(p.number) === args[2]);
  if (value('--repo') !== 'acme/shop') fail('wrong repository');
  if (args[1] === 'merge') {
    if (!args.includes('--squash')) fail('not a squash');
    if (all.pushDuringMerge || value('--match-head-commit') !== pr.headRefOid) fail('Head branch was modified');
    if (all.queue) process.exit(0);
    pr.state = 'MERGED'; fs.writeFileSync(file, JSON.stringify(all));
  }
  if (args[1] === 'view' && all.mergedAs) Object.assign(pr, { state: 'MERGED', headRefOid: all.mergedAs });
  if (args[1] === 'view') console.log(JSON.stringify({ state: pr.state, headRefOid: pr.headRefOid }));
}
`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-ready-'));
const file = path.join(dir, 'github.json');
fs.writeFileSync(path.join(dir, 'gh'), GH, { mode: 0o755 });
process.env.GUARDEX_GH_BIN = path.join(dir, 'gh');
process.env.FAKE_GH = file;
process.env.XDG_CONFIG_HOME = path.join(dir, 'config');
delete process.env.CLAUDE_CODE_REMOTE; // There gh speaks REST only.
const { parseArgs, serve } = require('../package/gitguardex/src/ready');
const cli = path.resolve(__dirname, '../package/gitguardex/bin/multiagent-safety.js');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const sha = (n) => String(n).padStart(40, 'a');
const status = (state, description = '') => ({ state, description, context: 'gx/gate' });
const pull = (number, more = {}) => ({
  number,
  title: `Change ${number}`,
  body: null,
  state: 'OPEN',
  isDraft: false,
  mergeable: 'MERGEABLE',
  headRefName: `branch-${number}`,
  headRefOid: sha(number),
  baseRefName: 'main',
  commits: [sha(number)],
  ...more
});
const STATES = {
  prs: [
    pull(1, { isDraft: true }),
    pull(2, { mergeable: 'CONFLICTING' }),
    pull(3, { body: 'x <!-- guardex:merge-hold -->' }),
    pull(4),
    pull(5),
    pull(6, { commits: [sha(60), sha(6)] }),
    pull(7),
    pull(8, { mergeable: 'UNKNOWN' }),
    pull(9),
    pull(10),
    pull(11),
    pull(12)
  ],
  statuses: {
    ...Object.fromEntries([1, 2, 3, 8, 12, 60].map((n) => [sha(n), [status('success', 'ok')]])),
    [sha(4)]: [status('pending')],
    [sha(7)]: [status('failure', '2 tests failed'), status('success')], // the newest one counts
    [sha(9)]: [status('error', 'broken')],
    [sha(10)]: [{ ...status('success'), context: 'other/check' }]
  }
};
const EXPECTED = {
  ...{ 1: 'draft', 2: 'conflict', 3: 'hold', 4: 'running', 5: 'none', 6: 'older', 7: 'red' },
  ...{ 8: 'computing', 9: 'red', 10: 'none', 11: 'none', 12: 'ready' }
};

const write = (all) => fs.writeFileSync(file, JSON.stringify({ statuses: {}, ...all }));
const update = (more) => write({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...more });
const calls = () => fs.readFileSync(`${file}.calls`, 'utf8').trim().split('\n');
const merges = () => calls().filter((call) => call.startsWith('pr merge'));

async function start(t, all = STATES, options = {}) {
  write(all);
  fs.writeFileSync(`${file}.calls`, '');
  const page = await serve({
    repos: ['acme/shop'],
    contextFor: () => 'gx/gate',
    fresh: 0,
    ...options
  });
  t.after(() => page.server.close());
  /** Raw HTTP: fetch sets Host and Origin by itself. */
  const ask = (route, { method = 'GET', headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const { hostname, port } = new URL(page.origin);
      const all = { 'x-gx-token': page.token, ...headers };
      for (const name of Object.keys(all)) if (all[name] === undefined) delete all[name];
      const req = http.request({ hostname, port, path: route, method, headers: all }, (res) => {
        let text = '';
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => {
          const json = /json/.test(res.headers['content-type']);
          resolve({
            code: res.statusCode,
            headers: res.headers,
            body: json && text ? JSON.parse(text) : text
          });
        });
      });
      req.on('error', reject);
      req.end(body);
    });
  const merge = (number, headers = {}, more = {}) =>
    ask('/merge', {
      method: 'POST',
      headers: { origin: page.origin, ...headers },
      body: JSON.stringify({ slug: 'acme/shop', number, head: sha(number), base: 'main', ...more })
    });
  return { ...page, ask, merge };
}

test('every state is told apart, with one call to GitHub', async (t) => {
  const { ask } = await start(t);
  const { body } = await ask('/data');
  const [repo] = body.repos;
  assert.deepEqual(Object.fromEntries(repo.prs.map((pr) => [pr.number, pr.state])), EXPECTED);
  assert.equal(repo.prs.find((pr) => pr.number === 7).description, '2 tests failed');
  assert.equal(calls().length, 1);
});

test('open tabs share an answer, and more than one page of pull requests is read', async (t) => {
  const { ask } = await start(t, { ...STATES, pages: true }, { fresh: 60_000 });
  const [{ body }] = await Promise.all([ask('/data'), ask('/data')]);
  await ask('/data');
  assert.equal(body.repos[0].prs.length, STATES.prs.length);
  assert.equal(calls().length, 2);
});

test('only the green one can be merged, as a squash of exactly the commit shown', async (t) => {
  const { merge } = await start(t);
  for (const [number, state] of Object.entries(EXPECTED)) {
    if (state === 'ready') continue;
    const { code, body } = await merge(Number(number));
    assert.deepEqual([code, body.merged, body.reason], [409, false, state]);
  }
  assert.equal(merges().length, 0);
  assert.deepEqual((await merge(12)).body, { merged: true });
  assert.deepEqual(merges(), [
    `pr merge 12 --squash --match-head-commit ${sha(12)} --repo acme/shop`
  ]);
  assert.equal((await merge(12)).body.reason, 'already');
  assert.equal(merges().length, 1);
});

test('what changed between the page and the click is not merged', async (t) => {
  const { merge } = await start(t);
  const change = (more) => update({ prs: [pull(12, more)] });
  const moved = { headRefOid: sha(13), commits: [sha(12), sha(13)] };
  change(moved);
  update({ statuses: { [sha(12)]: [status('success')], [sha(13)]: [status('success')] } });
  assert.equal((await merge(12)).body.reason, 'moved');
  change({ baseRefName: 'production' });
  assert.equal((await merge(12)).body.reason, 'base');
  change({ state: 'CLOSED' });
  assert.equal((await merge(12)).body.reason, 'closed');
  change({});
  update({ lateStatuses: { [sha(12)]: [status('failure', 'red now')] } });
  assert.deepEqual((await merge(12)).body, { merged: false, reason: 'red', detail: 'red now' });
  assert.equal(merges().length, 0);
  update({ lateStatuses: {}, pushDuringMerge: true });
  assert.equal((await merge(12)).body.reason, 'refused');
  update({ pushDuringMerge: false, queue: true });
  assert.equal((await merge(12)).body.reason, 'unknown');
});

test('merged by somebody else with other commits: said so, not "Merged."', async (t) => {
  const page = await start(t, { ...STATES, pushDuringMerge: true, mergedAs: sha(13) });
  assert.deepEqual((await page.merge(12)).body, { merged: false, reason: 'others', detail: '' });
  update({ prs: STATES.prs });
  const { at, row, button, until } = await browse(t, page);
  button('merge', 12).onclick();
  button('yes', 12).onclick();
  await until(() => /merged, but with other commits/.test(row(12).textContent));
  assert.match(at('said').textContent, /^#12: It was merged, but with other commits/);
  assert.doesNotMatch(row(12).textContent, /Merged\.|Not merged/);
});

test('no data and no merge without the token, the right Host and the right Origin', async (t) => {
  const { ask, merge, origin, token } = await start(t);
  const wrong = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`;
  for (const given of [undefined, '', wrong, token.slice(1)]) {
    assert.equal((await ask('/data', { headers: { 'x-gx-token': given } })).code, 403);
    assert.equal((await merge(12, { 'x-gx-token': given })).code, 403);
  }
  const headers = { 'x-gx-token': undefined, cookie: `x-gx-token=${token}` };
  assert.equal((await ask('/data', { headers })).code, 403);
  const { port } = new URL(origin);
  for (const host of ['evil.example', `evil.example:${port}`, `localhost:${port}`, '127.0.0.1']) {
    for (const route of ['/', '/data'])
      assert.equal((await ask(route, { headers: { host } })).code, 403);
    assert.equal((await merge(12, { host })).code, 403);
  }
  for (const foreign of [undefined, 'null', 'http://evil.example', `https://127.0.0.1:${port}`])
    assert.equal((await merge(12, { origin: foreign })).code, 403);
  for (const method of ['GET', 'PUT', 'HEAD'])
    assert.equal((await ask('/merge', { method, headers: { origin } })).code, 405);
  assert.equal((await ask('/data', { method: 'POST', headers: { origin } })).code, 405);
  assert.equal((await ask('/other')).code, 404);
  assert.deepEqual(calls(), ['']);
});

test('a merge request that is not one is refused before GitHub is asked', async (t) => {
  const { ask, merge, origin } = await start(t);
  for (const more of [
    { slug: 'acme/other' },
    { number: '12' },
    { number: -1 },
    { head: 'main' },
    { head: undefined },
    { base: undefined },
    { base: 'x'.repeat(5000) }
  ])
    assert.equal((await merge(12, {}, more)).code, 400);
  for (const body of ['', 'null', '{'])
    assert.equal((await ask('/merge', { method: 'POST', headers: { origin }, body })).code, 400);
  assert.deepEqual(calls(), ['']);
});

test('GitHub down: the last answer stays with its time, and nothing is merged', async (t) => {
  const { ask, merge } = await start(t);
  const before = (await ask('/data')).body.repos[0];
  update({ down: true });
  const after = (await ask('/data')).body.repos[0];
  assert.match(after.error, /error connecting/);
  assert.deepEqual([after.at, after.prs], [before.at, before.prs]);
  assert.equal((await merge(12)).body.reason, 'unread');
  update({ down: false, failStatuses: true }); // only the proof cannot be read
  assert.equal((await merge(12)).body.reason, 'unread');
  assert.equal(merges().length, 0);
  assert.equal((await ask('/data')).body.repos[0].error, null);
});

test('the page lets only its own script run and does not hold the token', async (t) => {
  const { ask, token } = await start(t);
  const { body, headers } = await ask('/', { headers: { 'x-gx-token': undefined } });
  assert.ok(!body.includes(token));
  const csp = headers['content-security-policy'];
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /unsafe|\*|https?:/);
  assert.doesNotMatch(body, /innerHTML|insertAdjacentHTML|document\.write|https?:\/\//);
  assert.equal(body.match(/<script/g).length, 1);
});

// The least of a browser that the script of the page needs.
class Node {
  constructor(tag) {
    Object.assign(this, { tag, children: [], attributes: {}, dataset: {}, text: '' });
  }
  get textContent() {
    return this.text + this.children.map((c) => c.textContent ?? c).join('');
  }
  set textContent(text) {
    this.children = [];
    this.text = String(text);
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.children = nodes;
  }
  setAttribute(name, value) {
    this.attributes[name] = value;
  }
  focus() {
    this.owner.activeElement = this;
  }
  all() {
    return [this, ...this.children.flatMap((c) => (c.all ? c.all() : []))];
  }
}

async function browse(t, page, language = 'en-US') {
  const fixed = ['title', 'as-of', 'warning', 'said', 'list'].map((id) =>
    Object.assign(new Node('p'), { id })
  );
  const nodes = () => fixed.flatMap((node) => node.all());
  const document = {
    documentElement: new Node('html'),
    getElementById: (id) => nodes().find((node) => node.id === id) || null,
    addEventListener() {}
  };
  document.createElement = (tag) => Object.assign(new Node(tag), { owner: document });
  let refresh;
  const open = new Set();
  const { body } = await page.ask('/');
  document.documentElement.dataset.lang = /data-lang="(\w*)"/.exec(body)[1];
  const world = {
    document,
    navigator: { language },
    location: { hash: `#${page.token}` },
    addEventListener() {},
    setInterval: (work) => {
      refresh = work;
    },
    fetch: (route, { headers, ...rest }) => {
      const asked = fetch(page.origin + route, {
        ...rest,
        headers: { ...headers, origin: page.origin }
      });
      const done = asked.then(
        () => open.delete(done),
        () => open.delete(done)
      );
      open.add(done);
      return asked;
    }
  };
  // The page asks again after a merge. That answer must not come in the next test and be counted there.
  t.after(async () => {
    while (open.size) {
      await Promise.all(open);
      await new Promise(setImmediate);
    }
  });
  vm.runInNewContext(/<script>([\s\S]*)<\/script>/.exec(body)[1], world);
  const until = async (what) => {
    for (let i = 0; i < 400; i += 1) {
      const found = what();
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`waited for ${what}`);
  };
  const at = document.getElementById;
  const row = (number) => at(`row acme/shop#${number}`);
  const button = (kind, number) => at(`${kind} acme/shop#${number}`);
  await until(() => at('list').children.length || at('warning').textContent);
  return { document, at, row, button, until, refresh: () => refresh(), nodes };
}

test('the page: words for each state, one question, and the row says that it is merged', async (t) => {
  const page = await start(t);
  const { at, row, button, until, nodes, document } = await browse(t, page);
  assert.match(at('list').children[0].textContent, /^Can go in \(1\)#12 Change 12/);
  assert.match(row(7).textContent, /The checks failed\.2 tests failed/);
  assert.match(row(6).textContent, /on an older commit/);
  assert.match(row(5).textContent, /no check result yet/);
  assert.equal(nodes().filter((node) => node.tag === 'button').length, 1);
  button('merge', 12).onclick();
  assert.match(row(12).textContent, /Merge #12\?/);
  assert.equal(document.activeElement.id, 'no acme/shop#12');
  button('no', 12).onclick();
  assert.equal(button('yes', 12), null);
  assert.equal(merges().length, 0);
  button('merge', 12).onclick();
  button('yes', 12).onclick();
  await until(() => /Merged\.$/.test(row(12).textContent));
  assert.equal(at('said').textContent, '#12: Merged.');
  assert.equal(merges().length, 1);
});

test('the page: a question about an older commit goes away, a refusal is explained', async (t) => {
  const page = await start(t);
  const { row, button, until, refresh } = await browse(t, page);
  button('merge', 12).onclick();
  update({
    prs: [pull(12, { headRefOid: sha(13), commits: [sha(12), sha(13)] })],
    statuses: { [sha(12)]: [status('success')], [sha(13)]: [status('success')] }
  });
  refresh();
  await until(() => !button('yes', 12));
  button('merge', 12).onclick();
  update({ prs: [pull(12, { headRefOid: sha(14), commits: [sha(14)] })] });
  button('yes', 12).onclick();
  await until(() => /Not merged\. It got a newer commit/.test(row(12).textContent));
  assert.equal(merges().length, 0);
});

test('the page: without GitHub or without gx it says since when, and the buttons are off', async (t) => {
  const page = await start(t);
  const { at, button, until, refresh } = await browse(t, page);
  assert.equal(button('merge', 12).disabled, false);
  update({ down: true });
  refresh();
  await until(() => /No connection to GitHub.*from .*\d/.test(at('warning').textContent));
  assert.equal(button('merge', 12).disabled, true);
  update({ down: false });
  refresh();
  await until(() => !at('warning').textContent);
  assert.equal(button('merge', 12).disabled, false);
  page.server.closeAllConnections();
  await new Promise((resolve) => page.server.close(resolve));
  refresh();
  await until(() => /not running any more/.test(at('warning').textContent));
  assert.equal(button('merge', 12).disabled, true);
});

test('hostile titles, branches and descriptions stay text', async (t) => {
  const evil = `</script><script>alert(1)</script><img src=x onerror=alert(1)> "'\`&amp;`;
  const page = await start(t, {
    prs: [pull(12, { title: evil, headRefName: evil })],
    statuses: { [sha(12)]: [status('success', evil)] }
  });
  assert.match((await page.ask('/data')).headers['content-type'], /application\/json/);
  assert.ok(!(await page.ask('/')).body.includes('alert(1)'));
  const { row } = await browse(t, page);
  assert.equal(row(12).textContent.split(evil).length, 4);
  const known = ['li', 'h3', 'a', 'bdi', 'p', 'button'];
  assert.ok(
    row(12)
      .all()
      .every((node) => known.includes(node.tag))
  );
});

test('Hungarian by the browser or by --lang, English otherwise', async (t) => {
  const page = await start(t);
  assert.equal((await browse(t, page, 'hu-HU')).at('title').textContent, 'Mi mehet be?');
  assert.equal((await browse(t, page, 'de')).at('title').textContent, 'What can go in?');
  const english = await start(t, STATES, { lang: 'en' });
  assert.equal((await browse(t, english, 'hu')).at('title').textContent, 'What can go in?');
});

test('arguments', () => {
  const options = parseArgs([
    '--repo',
    'a/b',
    '--repo',
    'c/d.e',
    '--repo',
    'a/b',
    '--port',
    '8080'
  ]);
  assert.deepEqual([options.repos, options.port, options.open], [['a/b', 'c/d.e'], 8080, true]);
  for (const bad of [['--repo'], ['--repo', 'a'], ['--repo', 'a/..'], ['--repo', '-a/b']])
    assert.throws(() => parseArgs(bad), /--repo does not take/);
  for (const bad of ['0', '65536', 'x', '-1']) assert.throws(() => parseArgs(['--port', bad]));
  assert.throws(() => parseArgs(['--lang', 'de']), /--lang/);
  assert.throws(() => parseArgs(['--force']), /Unknown option/);
});

test('the command: repository and status name of the folder, --json, and the address', async (t) => {
  write({ ...STATES, statuses: { [sha(12)]: [{ ...status('success'), context: 'my/gate' }] } });
  const repo = path.join(dir, 'clone');
  fs.mkdirSync(repo);
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: repo }).status, 0);
  git('init', '-q');
  git('config', 'remote.origin.url', 'https://github.com/acme/shop.git');
  git('config', 'guardex.landStatus', 'my/gate');
  const run = (...args) =>
    new Promise((resolve) => {
      execFile(process.execPath, [cli, 'ready', ...args], { cwd: repo }, (error, out, err) =>
        resolve({ code: error?.code ?? 0, out, err })
      );
    });
  const { code, out } = await run('--json');
  assert.equal(code, 0);
  const [found] = JSON.parse(out).repos;
  assert.deepEqual(
    [found.slug, found.prs.find((pr) => pr.number === 12).state],
    ['acme/shop', 'ready']
  );
  assert.equal((await run('--json', '--repo', 'acme/none')).code, 1);

  const child = spawn(process.execPath, [cli, 'ready', '--no-open'], { cwd: repo });
  t.after(() => child.kill());
  const address = await new Promise((resolve, reject) => {
    let text = '';
    child.stdout.on('data', (chunk) => {
      text += chunk;
      const match = /http:\/\/127\.0\.0\.1:\d+\/#[a-f0-9]{64}/.exec(text);
      if (match) resolve(match[0]);
    });
    child.on('exit', () => reject(new Error(text)));
  });
  const [origin, token] = address.split('/#');
  const answer = await fetch(`${origin}/data`, { headers: { 'x-gx-token': token } });
  assert.equal((await answer.json()).repos[0].slug, 'acme/shop');
});

const inFolder = (name, config = {}) => {
  const cwd = path.join(dir, name);
  fs.mkdirSync(cwd);
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd }).status, 0);
  git('init', '-q');
  git('config', 'remote.origin.url', 'https://github.com/acme/shop.git');
  for (const [key, value] of Object.entries(config)) git('config', key, value);
  return cwd;
};

test('the status name of each repository: the guard, then its own folder, then the default', () => {
  write(STATES);
  const cwd = inFolder('names', { 'guardex.landStatus': 'my/gate' });
  const settings = path.join(dir, 'config/gitguardex/merge-guard.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  const names = (...repos) => {
    fs.writeFileSync(`${file}.calls`, '');
    const args = [cli, 'ready', '--json', ...repos.flatMap((repo) => ['--repo', repo])];
    const { stderr } = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
    const asked = calls().map((call) => [
      `${/owner=(\S+)/.exec(call)?.[1]}/${/ name=(\S+)/.exec(call)?.[1]}`,
      / context=(\S+)/.exec(call)?.[1]
    ]);
    return { asked: Object.fromEntries(asked), stderr };
  };
  try {
    assert.deepEqual(names('Acme/Shop', 'acme/api').asked, {
      'Acme/Shop': 'my/gate',
      'acme/api': 'gx/gate'
    });
    const repos = { 'Acme/API': { context: 'api/gate' }, 'acme/shop': { context: 'shop/gate' } };
    fs.writeFileSync(settings, JSON.stringify({ repos }));
    assert.deepEqual(names('acme/shop', 'acme/api', 'acme/web').asked, {
      'acme/shop': 'shop/gate',
      'acme/api': 'api/gate',
      'acme/web': 'gx/gate'
    });
    assert.deepEqual(names().asked, { 'acme/shop': 'shop/gate' });
    fs.writeFileSync(settings, '{');
    assert.match(names().stderr, /merge-guard\.json cannot be read/);
  } finally {
    fs.rmSync(settings);
  }
});

test('the browser gets a private file, not the address, and the file goes away', async (t) => {
  write(STATES);
  const cwd = inFolder('opening');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const seen = path.join(dir, 'opened.json');
  const opener = `#!${process.execPath}
const fs = require('fs'); const args = process.argv.slice(2); const file = args.at(-1);
const mode = (f) => fs.statSync(f).mode & 0o777;
const all = { args, mode: mode(file), folder: mode(require('path').dirname(file)), text: fs.readFileSync(file, 'utf8') };
fs.writeFileSync('${seen}.tmp', JSON.stringify(all)); fs.renameSync('${seen}.tmp', '${seen}');
process.exit(Number(process.env.OPENER_EXIT || 0));
`;
  for (const name of ['xdg-open', 'open'])
    fs.writeFileSync(path.join(bin, name), opener, { mode: 0o755 });
  const until = async (what) => {
    for (let i = 0; i < 1000; i += 1) {
      if (what()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`waited for ${what}`);
  };
  const cache = path.join(dir, 'cache');
  const open = async (env = {}) => {
    fs.rmSync(seen, { force: true });
    const child = spawn(process.execPath, [cli, 'ready'], {
      cwd,
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        XDG_CACHE_HOME: cache,
        ...env
      }
    });
    t.after(() => child.kill('SIGKILL'));
    const ended = new Promise((resolve) => child.on('close', resolve));
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    await until(() => /Nothing opened\? Use the address above\./.test(out));
    return { child, ended, address: /http:\/\/127\S+/.exec(out)[0] };
  };
  const opened = async (env) => {
    const page = await open(env);
    await until(() => fs.existsSync(seen));
    return { ...page, ...JSON.parse(fs.readFileSync(seen, 'utf8')) };
  };

  const used = await opened();
  const [origin, token] = used.address.split('/#');
  assert.ok(!used.args.join(' ').includes(token));
  assert.deepEqual([used.mode, used.folder], [0o600, 0o700]);
  // Not in the temporary folder: a Snap browser has its own.
  assert.equal(path.dirname(path.dirname(used.args.at(-1))), path.join(cache, 'gitguardex'));
  assert.ok(used.text.includes(`url=${used.address}"`));
  const folder = path.dirname(used.args.at(-1));
  await fetch(`${origin}/`);
  assert.equal(fs.existsSync(folder), true);
  await fetch(`${origin}/data`, { headers: { 'x-gx-token': token } });
  assert.equal(fs.existsSync(folder), false);
  used.child.kill();
  assert.equal(await used.ended, 143);

  const unused = await opened();
  assert.equal(fs.existsSync(unused.args.at(-1)), true);
  unused.child.kill('SIGINT');
  assert.equal(await unused.ended, 130);
  assert.equal(fs.existsSync(path.dirname(unused.args.at(-1))), false);

  const failed = await opened({ OPENER_EXIT: '3' });
  await until(() => !fs.existsSync(path.dirname(failed.args.at(-1))));
  failed.child.kill();

  // A file where the folder should be: then the temporary folder.
  const blocked = path.join(dir, 'blocked');
  fs.writeFileSync(blocked, '');
  const home = path.join(dir, 'home');
  for (const [env, folder] of [
    [{ XDG_CACHE_HOME: blocked, TMPDIR: dir }, dir],
    [{ XDG_CACHE_HOME: '', HOME: home }, path.join(home, '.cache/gitguardex')]
  ]) {
    const other = await opened(env);
    assert.equal(path.dirname(path.dirname(other.args.at(-1))), folder);
    assert.deepEqual([other.mode, other.folder], [0o600, 0o700]);
    other.child.kill();
    await other.ended;
    assert.equal(fs.existsSync(path.dirname(other.args.at(-1))), false);
  }

  const without = await open({ XDG_CACHE_HOME: blocked, TMPDIR: path.join(dir, 'gone') });
  await fetch(`${without.address.split('/#')[0]}/`);
  assert.equal(fs.existsSync(seen), false);
  without.child.kill();
});
