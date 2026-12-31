const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  Refusal,
  chosenRepos,
  guard,
  readSettings,
  refusalText
} = require('../package/gitguardex/src/merge-guard/decide');
const { parseArgs } = require('../package/gitguardex/src/merge-guard');

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const PIN = ['--match-head-commit', HEAD];
const MERGE = 'mutation($id:ID!){mergePullRequest(input:{pullRequestId:$id}){clientMutationId}}';
const SETTINGS = {
  repos: {
    'Acme/Shop': { context: 'acme/gate', gate: 'make gate' },
    'acme/tools': {}
  }
};
// The proofs of each pull request, newest first: 5 green, 6 red after green, 7 none, 8 waits, 9 another name.
const PROOFS = {
  5: [{ context: 'acme/gate', state: 'success' }],
  6: [
    { context: 'acme/gate', state: 'failure', description: 'two tests' },
    { context: 'acme/gate', state: 'success' }
  ],
  7: [],
  8: [{ context: 'acme/gate', state: 'pending' }],
  9: [{ context: 'other', state: 'success' }]
};
const ALIASES = [
  'm: pr merge',
  'mm: m --squash',
  "sq: 'pr merge $1 --squash'",
  'pr land: pr merge',
  'a: api',
  'loop: loop',
  "sh: '!gh pr merge 5'"
].join('\n');

function world({
  origin = 'https://github.com/acme/shop.git',
  remotes,
  env = {},
  settings,
  files = {}
} = {}) {
  const urls = remotes ?? { origin };
  let asked = 5;
  return {
    env,
    repos: chosenRepos(settings ?? (() => SETTINGS)),
    aliases: () => ALIASES,
    git: (args) =>
      args[0] === 'ls-remote'
        ? urls[args[2]]
        : Object.entries(urls)
            .map(([name, url]) => `remote.${name}.url ${url}\n`)
            .join(''),
    api([route]) {
      if (route === 'repositories/1') return '{"full_name":"Acme/Shop"}';
      if (route === 'repositories/2') return '{"full_name":"else/where"}';
      const number = /^repos\/(?:Acme\/Shop|acme\/tools)\/pulls\/(\d+)$/.exec(route)?.[1];
      if (number) {
        asked = number;
        return JSON.stringify({ head: { sha: HEAD } });
      }
      if (route.includes(`/commits/${HEAD}/statuses`) && PROOFS[asked])
        return JSON.stringify(PROOFS[asked]);
      throw new Error('HTTP 502');
    },
    prOf(selector) {
      if (selector === 'gone') throw new Error('no pull requests found');
      return '5';
    },
    owners: (ids) => ids.map((id) => (id === 'PR_foreign' ? 'else/where' : 'acme/shop')),
    read: (file) => ({ text: files[file] ?? '', buffered: file === '-' })
  };
}

const SHOP = ['--repo', 'acme/shop'];
const put = (route, ...more) => ['api', '-X', 'PUT', route, ...more];
const SAME = 'same';
// [name, arguments, what the real gh gets (SAME: exactly these) or the words of the refusal, the world]
const TABLE = [
  // Allowed, and pinned.
  ['number', ['pr', 'merge', '5'], ['pr', 'merge', ...PIN, '5']],
  ['#number', ['pr', 'merge', '#5', '-s'], ['pr', 'merge', ...PIN, '#5', '-s']],
  ['branch', ['pr', 'merge', 'topic'], ['pr', 'merge', ...PIN, 'topic']],
  ['no selector', ['pr', 'merge'], ['pr', 'merge', ...PIN]],
  ['after --', ['pr', 'merge', '--', '5'], ['pr', 'merge', ...PIN, '--', '5']],
  [
    'address',
    ['pr', 'merge', 'https://github.com/Acme/Shop/pull/5'],
    ['pr', 'merge', ...PIN, 'https://github.com/Acme/Shop/pull/5'],
    { origin: 'https://github.com/else/where' }
  ],
  [
    '--repo first',
    ['--repo=acme/shop', 'pr', 'merge', '5'],
    ['--repo=acme/shop', 'pr', 'merge', ...PIN, '5']
  ],
  ['already pinned', ['pr', 'merge', '5', ...PIN], SAME],
  [
    '--auto=false',
    ['pr', 'merge', '5', '--auto=false'],
    ['pr', 'merge', ...PIN, '5', '--auto=false']
  ],
  [
    'text with merge flags',
    ['pr', 'merge', '5', '-sb', '--auto'],
    ['pr', 'merge', ...PIN, '5', '-sb', '--auto']
  ],
  ['alias', ['m', '5'], ['pr', 'merge', ...PIN, '5']],
  ['nested alias', ['mm', '5'], ['pr', 'merge', ...PIN, '--squash', '5']],
  ['alias with $1', ['sq', '5'], ['pr', 'merge', ...PIN, '5', '--squash']],
  [
    'REST',
    put('repos/acme/shop/pulls/5/merge'),
    ['api', '-f', `sha=${HEAD}`, '-X', 'PUT', 'repos/acme/shop/pulls/5/merge']
  ],
  ['REST with sha', put('repos/acme/shop/pulls/5/merge', '-f', `sha=${HEAD}`), SAME],
  [
    'REST placeholders',
    put('repos/{owner}/{repo}/pulls/5/merge'),
    ['api', '-f', `sha=${HEAD}`, '-X', 'PUT', 'repos/{owner}/{repo}/pulls/5/merge']
  ],
  // Refused.
  ['red', ['pr', 'merge', '6'], /acme\/gate is "failure".*two tests/],
  ['no proof', ['pr', 'merge', '7'], /no acme\/gate for its newest commit/],
  ['pending', ['pr', 'merge', '8'], /"pending"/],
  ['proof of another name', ['pr', 'merge', '9'], /no acme\/gate/],
  ['the default name', ['pr', 'merge', '5', '-R', 'acme/tools'], /no gx\/gate/],
  ['GitHub does not answer', ['pr', 'merge', '99'], /cannot be read \(HTTP 502\)/],
  ['--auto', ['pr', 'merge', '5', '--auto'], /--auto/],
  ['--auto in a short group', ['pr', 'merge', '5', '-sd', '--auto=true'], /--auto/],
  ['--admin on red', ['pr', 'merge', '6', '--admin'], /failure/],
  ['another commit pinned', ['pr', 'merge', '5', '--match-head-commit', OTHER], /another commit/],
  ['pinned twice', ['pr', 'merge', '5', ...PIN, `--match-head-commit=${OTHER}`], /another commit/],
  ['branch without a pull request', ['pr', 'merge', 'gone'], /cannot be found/],
  ['alias on red', ['m', '6'], /failure/],
  ['nested alias on red', ['mm', '6'], /failure/],
  ['alias behind an option', ['-R', 'acme/shop', 'm', '6'], /failure/],
  ['alias in a group', ['pr', 'land', '6'], /failure/],
  ['alias of api', ['a', '-X', 'PUT', 'repos/acme/shop/pulls/6/merge'], /failure/],
  ['alias of api behind an option', ['-X', 'PUT', 'a', 'repos/acme/shop/pulls/6/merge'], /failure/],
  ['REST on red', put('/repos/ACME/shop/pulls/6/merge'), /failure/],
  [
    'REST with another sha',
    put('repos/acme/shop/pulls/5/merge', '-f', `sha=${OTHER}`),
    /another commit/
  ],
  ['REST in percent signs', put('repos/acme/shop/pulls/6/m%65rge'), /failure/],
  ['REST by number of the repository', put('repositories/1/pulls/6/merge'), /failure/],
  ['REST full address', put('https://api.github.com/repos/acme/shop/pulls/6/merge'), /failure/],
  [
    'REST full address behind another host',
    put('https://x@api.github.com/repos/acme/shop/pulls/6/merge', '--hostname', 'ghe.example'),
    /failure/
  ],
  ['REST with a body', put('repos/acme/shop/pulls/5/merge', '--input', '-'), /not clear/],
  ['REST with another method', ['api', 'repos/acme/shop/pulls/5/merge', '-f', 'a=b'], /not clear/],
  [
    'method override',
    ['api', 'repos/acme/shop/pulls/5/merge', '-H', 'X-HTTP-Method-Override: PUT'],
    /not clear/
  ],
  ['branch merge', ['api', 'repos/acme/shop/merges', '-f', 'head=topic'], /without a pull request/],
  ['GraphQL', ['api', 'graphql', '-f', `query=${MERGE}`, '-F', 'id=PR_ours'], /GraphQL/],
  [
    'GraphQL auto-merge',
    ['api', 'graphql', '-f', 'query=mutation{enablePullRequestAutoMerge(input:{})}'],
    /GraphQL/
  ],
  [
    'GraphQL from a file',
    ['api', 'graphql', '-F', 'query=@q', '-F', 'id=PR_ours'],
    /GraphQL/,
    { files: { q: MERGE } }
  ],
  [
    'GraphQL from stdin',
    ['api', 'graphql', '--input', '-'],
    /GraphQL/,
    { files: { '-': JSON.stringify({ query: MERGE }) } }
  ],
  // Unclear.
  ['unknown option', ['pr', 'merge', '5', '--new'], /--new is not known/],
  [
    'unknown option, foreign folder',
    ['pr', 'merge', '--new', ...SHOP, '5'],
    /--new/,
    { origin: 'https://github.com/else/where' }
  ],
  ['two pull requests', ['pr', 'merge', '5', '6'], /More than one/],
  [
    'several remotes',
    ['pr', 'merge', '5'],
    /several GitHub remotes/,
    { remotes: { origin: 'git@github.com:me/shop.git', up: 'git@github.com:acme/shop.git' } }
  ],
  ['REST with dots', put('repos/else/where/../../acme/shop/pulls/5/merge'), /not clear/],
  // A foreign repository.
  [
    'foreign folder',
    ['pr', 'merge', '6', '--auto'],
    SAME,
    { origin: 'git@github.com:else/where.git' }
  ],
  ['foreign --repo', ['pr', 'merge', '6', '-R', 'else/where'], SAME],
  ['foreign GH_REPO', ['pr', 'merge', '6'], SAME, { env: { GH_REPO: 'else/where' } }],
  ['foreign alias stays as typed', ['m', '6', '-R', 'else/where'], SAME],
  ['foreign REST', put('repos/else/where/pulls/6/merge'), SAME],
  ['foreign REST by number', put('repositories/2/pulls/6/merge'), SAME],
  ['foreign host', put('repos/acme/shop/pulls/6/merge', '--hostname', 'ghe.example'), SAME],
  [
    'foreign host in GH_HOST',
    put('repos/acme/shop/pulls/6/merge'),
    SAME,
    { env: { GH_HOST: 'ghe.example' } }
  ],
  ['foreign GraphQL', ['api', 'graphql', '-f', `query=${MERGE}`, '-f', 'id=PR_foreign'], SAME],
  [
    'no repository chosen',
    ['pr', 'merge', '6', '--auto'],
    SAME,
    { settings: () => ({ repos: {} }) }
  ],
  // No merge.
  ['help', ['pr', 'merge', '--help'], SAME],
  ['--disable-auto', ['pr', 'merge', '6', '--disable-auto'], SAME],
  ['is it merged?', ['api', 'repos/acme/shop/pulls/6/merge'], SAME],
  ['title', ['pr', 'create', '--title', 'merge'], SAME],
  ['search', ['pr', 'list', '--search', 'is:merged'], SAME],
  ['query', ['api', 'graphql', '-f', 'query={viewer{login}} # mergePullRequest'], SAME],
  ['query from stdin', ['api', 'graphql', '-F', 'query=@/dev/fd/9'], SAME],
  ['shell alias starts gh again', ['sh'], SAME],
  ['alias of itself', ['loop'], SAME],
  ['nothing', [], SAME]
];

for (const [name, args, expected, about] of TABLE) {
  test(`merge-guard: ${name}: gh ${args.join(' ').slice(0, 90)}`, () => {
    if (expected instanceof RegExp) {
      assert.throws(
        () => guard(args, world(about)),
        (error) => error instanceof Refusal && expected.test(error.message)
      );
    } else {
      const next = guard(args, world(about));
      if (expected === SAME) assert.equal(next, args);
      else assert.deepEqual(next, expected);
    }
  });
}

test('git may write the address in short: the real one counts', () => {
  const about = world();
  about.git = (args) =>
    args[0] === 'ls-remote' ? 'https://github.com/acme/shop' : 'remote.origin.url x:shop\n';
  assert.throws(() => guard(['pr', 'merge', '6'], about), /failure/);
});

test('input that can be read only once goes on through stdin', () => {
  const about = world();
  about.read = () => ({ text: '{viewer{login}}', buffered: true });
  assert.deepEqual(guard(['api', 'graphql', '-F', 'query=@/dev/fd/9'], about), [
    ...['api', 'graphql', '-F'],
    'query=@-'
  ]);
});

test('broken settings refuse what may be a merge and nothing else', () => {
  const about = {
    settings: () => {
      throw new Error('broken');
    }
  };
  for (const args of [
    ['pr', 'merge', '5', '-R', 'else/where'],
    ['m', '5'],
    put('repos/else/where/pulls/5/merge'),
    ['api', 'graphql', '-f', `query=${MERGE}`, '-f', 'id=PR_foreign']
  ])
    assert.throws(() => guard(args, world(about)), Refusal, args.join(' '));
  for (const args of [
    ['pr', 'list'],
    ['pr', 'create', '--title', 'merge'],
    ['pr', 'merge', '5', '--disable-auto'],
    ['api', 'repos/acme/shop/pulls/5/merge'],
    ['api', 'graphql', '-f', 'query={viewer{login}}']
  ])
    assert.equal(guard(args, world(about)), args);
});

test('settings: missing is empty, everything half is broken', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-merge-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'merge-guard.json');
  assert.deepEqual(readSettings(file), { repos: {} });
  for (const text of [
    '',
    '{',
    '[]',
    'null',
    '{}',
    '{"repos":[]}',
    '{"repos":{"a":{}}}',
    '{"repos":{"a/b":1}}',
    '{"repos":{"a/b":{"context":1}}}'
  ]) {
    fs.writeFileSync(file, text);
    assert.throws(() => readSettings(file), undefined, text);
  }
  fs.rmSync(file);
  fs.symlinkSync(path.join(dir, 'gone'), file);
  assert.throws(() => readSettings(file));
});

test('a refusal says what is missing, the gate, who can merge, and that there is no way around', () => {
  let text;
  try {
    guard(['pr', 'merge', '7'], world());
  } catch (error) {
    text = refusalText(error);
  }
  for (const part of [
    /no acme\/gate/,
    /make gate/,
    /owner can always merge on github\.com/,
    /not allowed/
  ])
    assert.match(text, part);
});

test('the default refusal names a way that works, and no merge after a command that merges by itself', () => {
  const refused = (config, args = ['pr', 'merge', '7'], gate) => {
    const it = world({ settings: () => ({ repos: { 'acme/shop': { gate } } }) });
    const git = it.git;
    it.git = (list) => (/^guardex\./.test(list[2]) ? (config[list[2]] ?? '') : git(list));
    try {
      guard(args, it);
    } catch (error) {
      return refusalText(error, it);
    }
  };
  const byLabel = refused({});
  assert.match(byLabel, /label gx-ready, .*gx batch --only 7$/m);
  assert.match(refused({ 'guardex.batchLabel': 'good\n' }), /label good, /);
  const byLand = refused({ 'guardex.landStatus': 'gx/gate\n' });
  assert.match(byLand, /gx land$/m);
  assert.doesNotMatch(byLand, /gx batch/);
  // The settings of this folder say nothing about another repository.
  const elsewhere = world({ origin: 'https://github.com/else/where.git' });
  elsewhere.repos = chosenRepos(() => ({ repos: { 'acme/shop': {} } }));
  const git = elsewhere.git;
  elsewhere.git = (list) => (/^guardex\./.test(list[2]) ? 'x\n' : git(list));
  assert.throws(
    () => guard(['pr', 'merge', '7', '-R', 'acme/shop', '--auto'], elsewhere),
    (error) => /label gx-ready, .*--only <number>/.test(refusalText(error, elsewhere))
  );
  for (const text of [byLabel, byLand, refused({}, undefined, 'gx batch')])
    assert.doesNotMatch(text, /gh pr merge/);
  assert.match(refused({}, undefined, 'make gate'), /make gate\n.*Then: {2}gh pr merge 7 /);
});

test('arguments of gx merge-guard', () => {
  assert.deepEqual(parseArgs(['add', 'a/b', '--status', 's', '--gate', 'make -j 2']).options, {
    ...{ slug: 'a/b', status: 's' },
    gate: 'make -j 2'
  });
  for (const args of [
    [],
    ['toString'],
    ['add'],
    ['add', 'a'],
    ['add', 'a/b', 'c/d'],
    ['add', 'a/b', '--gate'],
    ['install', '--force'],
    ['check', '--dir', '--json']
  ])
    assert.throws(() => parseArgs(args), /Usage/, args.join(' '));
});
