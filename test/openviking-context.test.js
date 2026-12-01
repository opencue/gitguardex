const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');
const { resolveOpenVikingConfig } = require('../src/context/openviking');

const cli = path.resolve(__dirname, '../bin/multiagent-safety.js');
const run = promisify(execFile);
const key = 'fixture-secret-key';
const root = 'viking://resources/example-dev';
const fixtureEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GH_TOKEN: '',
  GITHUB_TOKEN: '',
  GH_ENTERPRISE_TOKEN: '',
  GITHUB_ENTERPRISE_TOKEN: ''
};

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-openviking-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: fixtureEnv }).trim();
}

function config(repo, settings) {
  fs.writeFileSync(
    path.join(repo, '.guardex.json'),
    JSON.stringify({ context: { openviking: settings } })
  );
}

async function stub(t) {
  const requests = [];
  let respond = (request, response) => {
    response.end(
      JSON.stringify({
        status: 'ok',
        result: request.path.endsWith('/find')
          ? {
              resources: [
                {
                  uri: `${root}/docs/guide.md`,
                  title: 'Lane guide',
                  abstract: '  ',
                  content: `\x1b[31mUseful notes\x1b[0m\n${key} ${'x'.repeat(500)}`
                },
                { uri: `${root}-other/docs/other.md`, title: 'Out of scope' }
              ]
            }
          : {}
      })
    );
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = {
      method: req.method,
      path: req.url,
      headers: req.headers,
      body: JSON.parse(Buffer.concat(chunks).toString() || 'null')
    };
    requests.push(request);
    respond(request, res);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    respondWith(callback) {
      respond = callback;
    }
  };
}

function fixture(t) {
  const repo = tempDir(t);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Fixture');
  git(repo, 'config', 'user.email', 'fixture@example.com');
  git(repo, 'config', 'core.hooksPath', '/dev/null');
  git(repo, 'commit', '-qm', 'base fixture', '--allow-empty');
  return repo;
}

function gx(repo, args, env = {}) {
  return run(process.execPath, [cli, ...args], {
    cwd: repo,
    env: {
      ...fixtureEnv,
      GH_CONFIG_DIR: path.join(repo, '.git', 'gh'),
      GUARDEX_GH_BIN: '/usr/bin/false',
      GUARDEX_OPENVIKING_URL: '',
      GUARDEX_OPENVIKING_ACCOUNT: '',
      GUARDEX_OPENVIKING_USER: '',
      GUARDEX_OPENVIKING_ROOT: '',
      OPENVIKING_API_KEY: '',
      GUARDEX_HOME_DIR: repo,
      GUARDEX_OPENSPEC_AUTO_INIT: '0',
      NO_PROXY: '127.0.0.1',
      no_proxy: '127.0.0.1',
      ...env
    }
  });
}

const startArgs = (task) => [
  'branch',
  'start',
  '--base',
  'main',
  '--provision-mode',
  'minimal',
  '--no-transfer',
  task,
  'codex'
];

test('OpenViking config resolves per-field environment overrides, key files, and off', (t) => {
  const repo = tempDir(t);
  assert.equal(resolveOpenVikingConfig(repo, { OPENVIKING_API_KEY: key }), null);
  fs.writeFileSync(
    path.join(repo, 'keys.env'),
    '# private\nexport TEST_KEY="fixture-secret-key"\n',
    { mode: 0o600 }
  );
  config(repo, {
    url: 'http://file.example.test/',
    account: 'file-account',
    user: 'file-user',
    root: `${root}/`,
    keyFile: 'keys.env',
    keyVar: 'TEST_KEY'
  });
  assert.deepEqual(resolveOpenVikingConfig(repo, {}), {
    url: 'http://file.example.test',
    account: 'file-account',
    user: 'file-user',
    root,
    key
  });
  assert.deepEqual(
    resolveOpenVikingConfig(repo, {
      GUARDEX_OPENVIKING_URL: 'https://env.example.test',
      GUARDEX_OPENVIKING_ACCOUNT: 'env-account',
      GUARDEX_OPENVIKING_USER: 'env-user',
      GUARDEX_OPENVIKING_ROOT: 'viking://resources/env',
      OPENVIKING_API_KEY: 'override-key'
    }),
    {
      url: 'https://env.example.test',
      account: 'env-account',
      user: 'env-user',
      root: 'viking://resources/env',
      key: 'override-key'
    }
  );
});

test('branch start is silent when off and prints bounded, scoped context when configured', async (t) => {
  const repo = fixture(t);
  const server = await stub(t);
  const off = await gx(repo, startArgs('context off'), { OPENVIKING_API_KEY: key });
  assert.doesNotMatch(off.stdout + off.stderr, /OpenViking|Kontextus/);
  assert.equal(server.requests.length, 0);

  config(repo, { url: server.url, account: 'example', user: 'agent', root });
  const start = await gx(repo, startArgs('resolve a task'), { OPENVIKING_API_KEY: key });
  assert.equal(server.requests.length, 1);
  const [request] = server.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.path, '/api/v1/search/find');
  assert.equal(request.headers.authorization, `Bearer ${key}`);
  assert.equal(request.headers['x-openviking-account'], 'example');
  assert.equal(request.headers['x-openviking-user'], 'agent');
  assert.deepEqual(request.body, {
    query: 'resolve a task',
    target_uri: root,
    limit: 5,
    read_content: true
  });
  assert.match(
    start.stdout,
    /Kontextus \/ Context\n  - Lane guide — viking:\/\/resources\/example-dev\/docs\/guide\.md/
  );
  const excerpt = start.stdout.split('\n').find((line) => line.includes('Useful notes'));
  assert.equal(excerpt.trim().length, 400);
  assert.doesNotMatch(start.stdout + start.stderr, /fixture-secret-key|Out of scope|\x1b\[31m/);
});

test('branch start times out while the server stalls and retains the successful exit', async (t) => {
  const repo = fixture(t);
  const server = await stub(t);
  server.respondWith(() => {});
  config(repo, { url: server.url, account: 'example', user: 'agent', root });
  const result = await gx(repo, startArgs('timeout task'), { OPENVIKING_API_KEY: key });
  assert.equal(server.requests.length, 1);
  assert.match(result.stdout, /Ready:/);
  assert.equal(result.stderr.match(/OpenViking context search unavailable/g)?.length, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-secret-key/);
});

test('branch finish writes the pre-merge history, preserves its exit status on failure, and honors --no-context', async (t) => {
  const repo = fixture(t);
  const server = await stub(t);
  config(repo, { url: server.url, account: 'example', user: 'agent', root });
  const auth = { OPENVIKING_API_KEY: key };

  async function finish(task, ...flags) {
    const { stdout } = await gx(repo, startArgs(task), auth);
    const branch = stdout.match(/^  branch:\s+(\S+)/m)[1];
    const worktree = stdout.match(/^  worktree:\s+(.+)/m)[1];
    fs.writeFileSync(path.join(worktree, 'change.txt'), `${task}\n`);
    git(worktree, 'add', 'change.txt');
    git(worktree, 'commit', '-qm', `lane fixture ${key}`);
    const result = await gx(
      repo,
      [
        'branch',
        'finish',
        '--branch',
        branch,
        '--base',
        'main',
        '--no-push',
        '--no-cleanup',
        '--wait-for-merge',
        ...flags
      ],
      auth
    );
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-secret-key/);
    return { branch, ...result };
  }

  const successful = await finish('write lane');
  const [write] = server.requests.filter((request) => request.path.endsWith('/write'));
  assert.equal(write.method, 'POST');
  assert.equal(
    write.body.uri,
    `${root}/lanes/${path.basename(repo)}/${successful.branch.replaceAll('/', '_2f_')}.md`
  );
  assert.equal(write.body.mode, 'replace');
  assert.match(write.body.content, /- Base: main\n- Merged: yes\n- Date: \d{4}-/);
  assert.match(write.body.content, /## Task\n\nwrite lane\n/);
  assert.match(write.body.content, /## Commits\n\n[\da-f]+ lane fixture \[redacted\]/);
  assert.match(write.body.content, /## Diff stat\n\n change\.txt\s+\|\s+1 \+/);
  assert.doesNotMatch(write.body.content, /fixture-secret-key/);

  server.respondWith((request, response) => {
    if (request.path.endsWith('/write')) {
      response.writeHead(500);
      response.end(key);
    } else {
      response.end('{"status":"ok","result":{}}');
    }
  });
  const failure = await finish('write failure', '--agent-quiet');
  assert.match(failure.stderr, /OpenViking context write unavailable/);
  assert.match(failure.stdout, /\[gx:finish\]/);
  assert.equal(server.requests.filter((request) => request.path.endsWith('/write')).length, 2);

  const skipped = await finish('write skipped', '--no-context');
  assert.doesNotMatch(skipped.stderr, /OpenViking/);
  assert.equal(server.requests.filter((request) => request.path.endsWith('/write')).length, 2);
});
