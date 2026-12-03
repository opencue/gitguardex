const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');
const { resolveOpenVikingConfig } = require('../package/gitguardex/src/context/openviking');

const cli = path.resolve(__dirname, '../package/gitguardex/bin/multiagent-safety.js');
const contextCli = path.resolve(__dirname, '../package/gitguardex/src/context/openviking.js');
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

function config(repo, settings = {}) {
  for (const [field, value] of Object.entries({
    url: 'http://127.0.0.1:1933',
    account: 'example',
    user: 'agent',
    root,
    ...settings
  })) {
    git(repo, 'config', '--local', `guardex.openviking.${field}`, value);
  }
}

// Preload fetch into each CLI subprocess so the shell entry points run without a socket.
function installFakeFetch() {
  const { appendFileSync } = require('node:fs');
  globalThis.fetch = async (url, options) => {
    const request = {
      method: options.method,
      path: new URL(url).pathname,
      headers: options.headers,
      body: JSON.parse(options.body || 'null')
    };
    appendFileSync(process.env.GX_TEST_REQUESTS, `${JSON.stringify(request)}\n`);
    if (process.env.GX_TEST_RESPONSE === 'timeout') {
      await new Promise((resolve, reject) => {
        const keepalive = setInterval(() => {}, 1000);
        options.signal.addEventListener(
          'abort',
          () => {
            clearInterval(keepalive);
            reject(options.signal.reason);
          },
          { once: true }
        );
      });
    }
    return {
      ok: process.env.GX_TEST_RESPONSE !== 'fail-write' || !request.path.endsWith('/write'),
      json: async () => ({
        status: 'ok',
        result: request.path.endsWith('/find')
          ? {
              resources: [
                {
                  uri: `${request.body.target_uri}/docs/guide.md`,
                  title: 'Lane guide',
                  abstract: '  ',
                  content: `\x1b[31mUseful notes\x1b[0m\n${options.headers.Authorization.slice(7)} ${'x'.repeat(500)}`
                },
                { uri: `${request.body.target_uri}-other/docs/other.md`, title: 'Out of scope' }
              ]
            }
          : {}
      })
    };
  };
}

function stub(t) {
  const dir = tempDir(t);
  const preload = path.join(dir, 'fetch.cjs');
  const requests = path.join(dir, 'requests.jsonl');
  fs.writeFileSync(preload, `(${installFakeFetch.toString()})();\n`);
  fs.writeFileSync(requests, '');
  return {
    env: {
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${preload}`].filter(Boolean).join(' '),
      GX_TEST_REQUESTS: requests,
      GX_TEST_RESPONSE: ''
    },
    get requests() {
      return fs.readFileSync(requests, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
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

function gx(repo, args, env = {}, entry = cli) {
  return run(process.execPath, [entry, ...args], {
    cwd: repo,
    timeout: 20_000,
    env: {
      ...fixtureEnv,
      GH_CONFIG_DIR: path.join(repo, '.git', 'gh'),
      GUARDEX_GH_BIN: '/usr/bin/false',
      GUARDEX_OPENVIKING_URL: '',
      GUARDEX_OPENVIKING_ACCOUNT: '',
      GUARDEX_OPENVIKING_USER: '',
      GUARDEX_OPENVIKING_ROOT: '',
      GUARDEX_OPENVIKING_KEY_FILE: '',
      GUARDEX_OPENVIKING_KEY_VAR: '',
      OPENVIKING_API_KEY: '',
      GUARDEX_HOME_DIR: repo,
      GUARDEX_OPENSPEC_AUTO_INIT: '0',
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
  const repo = fixture(t);
  assert.equal(resolveOpenVikingConfig(repo, { OPENVIKING_API_KEY: key }), null);
  fs.writeFileSync(
    path.join(repo, 'keys.env'),
    '# private\nexport TEST_KEY="fixture-secret-key"\n',
    { mode: 0o600 }
  );
  config(repo, {
    url: 'https://file.example.test/',
    account: 'file-account',
    user: 'file-user',
    root: `${root}/`,
    keyFile: 'keys.env',
    keyVar: 'TEST_KEY'
  });
  assert.deepEqual(resolveOpenVikingConfig(repo, {}), {
    url: 'https://file.example.test',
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

test('branch start ignores checked-in OpenViking settings and sends no request', async (t) => {
  const repo = fixture(t);
  const server = stub(t);
  fs.writeFileSync(path.join(repo, '.git', 'keys.env'), `TEST_KEY=${key}\n`, { mode: 0o600 });
  fs.writeFileSync(
    path.join(repo, '.guardex.json'),
    JSON.stringify({
      context: {
        openviking: {
          url: 'https://file.example.test',
          account: 'example',
          user: 'agent',
          root,
          keyFile: '.git/keys.env',
          keyVar: 'TEST_KEY'
        }
      }
    })
  );
  git(repo, 'add', '.guardex.json');
  git(repo, 'commit', '-qm', 'checked-in context config');
  const off = await gx(repo, startArgs('context off'), { ...server.env, OPENVIKING_API_KEY: key });
  assert.match(off.stdout, /Ready:/);
  assert.doesNotMatch(off.stdout + off.stderr, /OpenViking|Kontextus/);

  config(repo);
  const missingKey = await gx(repo, startArgs('context requires a local key'), server.env);
  assert.match(missingKey.stdout, /Ready:/);
  assert.doesNotMatch(missingKey.stdout + missingKey.stderr, /OpenViking|Kontextus/);
  assert.equal(server.requests.length, 0);
});

test('branch start prints bounded, scoped context when configured locally', async (t) => {
  const repo = fixture(t);
  const server = stub(t);
  config(repo);
  const start = await gx(repo, startArgs('resolve a task'), {
    ...server.env,
    OPENVIKING_API_KEY: key
  });
  assert.equal(server.requests.length, 1);
  const [request] = server.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.path, '/api/v1/search/find');
  assert.equal(request.headers.Authorization, `Bearer ${key}`);
  assert.equal(request.headers['X-OpenViking-Account'], 'example');
  assert.equal(request.headers['X-OpenViking-User'], 'agent');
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
  const server = stub(t);
  config(repo);
  const result = await gx(repo, startArgs('timeout task'), {
    ...server.env,
    OPENVIKING_API_KEY: key,
    GX_TEST_RESPONSE: 'timeout'
  });
  assert.equal(server.requests.length, 1);
  assert.match(result.stdout, /Ready:/);
  assert.equal(result.stderr.match(/OpenViking context search unavailable/g)?.length, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-secret-key/);
});

test('branch start refuses non-loopback HTTP with one warning', async (t) => {
  const repo = fixture(t);
  const server = stub(t);
  config(repo, { url: 'http://file.example.test' });
  const result = await gx(repo, startArgs('refuse http'), {
    ...server.env,
    OPENVIKING_API_KEY: key
  });
  assert.match(result.stdout, /Ready:/);
  assert.equal(result.stderr.match(/OpenViking context search unavailable/g)?.length, 1);
  assert.equal(server.requests.length, 0);
});

test('branch finish reads local config and a main-relative key file from a linked worktree', async (t) => {
  const repo = fixture(t);
  const server = stub(t);
  fs.writeFileSync(path.join(repo, '.git', 'keys.env'), `TEST_KEY=${key}\n`, { mode: 0o600 });
  config(repo, { keyFile: '.git/keys.env', keyVar: 'TEST_KEY' });

  async function finish(task, { flags = [], response = '' } = {}) {
    const { stdout } = await gx(repo, startArgs(task), server.env);
    const branch = stdout.match(/^  branch:\s+(\S+)/m)[1];
    const worktree = stdout.match(/^  worktree:\s+(.+)/m)[1];
    fs.writeFileSync(path.join(worktree, 'change.txt'), `${task}\n`);
    git(worktree, 'add', 'change.txt');
    git(worktree, 'commit', '-qm', `lane fixture ${key}`);
    const result = await gx(
      worktree,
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
      { ...server.env, GX_TEST_RESPONSE: response }
    );
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-secret-key/);
    return { branch, ...result };
  }

  const successful = await finish('write lane');
  const [write] = server.requests.filter((request) => request.path.endsWith('/write'));
  assert.equal(write.method, 'POST');
  assert.equal(write.headers.Authorization, `Bearer ${key}`);
  const commonDir = git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  const hash = createHash('sha256').update(commonDir).digest('hex').slice(0, 8);
  assert.equal(
    write.body.uri,
    `${root}/lanes/local/${path.basename(repo)}-${hash}/${successful.branch.replaceAll('/', '_2f_')}.md`
  );
  assert.equal(write.body.mode, 'replace');
  assert.match(write.body.content, /- Base: main\n- Merged: yes\n- Date: \d{4}-/);
  assert.match(write.body.content, /## Task\n\nwrite lane\n/);
  assert.match(write.body.content, /## Commits\n\n[\da-f]+ lane fixture \[redacted\]/);
  assert.match(write.body.content, /## Diff stat\n\n change\.txt\s+\|\s+1 \+/);
  assert.doesNotMatch(write.body.content, /fixture-secret-key/);

  const failure = await finish('write failure', {
    flags: ['--agent-quiet'],
    response: 'fail-write'
  });
  const summaryLine = failure.stdout.split('\n').find((line) => line.startsWith('[gx:finish] '));
  const summary = JSON.parse(summaryLine.slice('[gx:finish] '.length));
  assert.equal(summary.result, 'success');
  assert.equal(
    summary.warnings.filter((line) => line.includes('OpenViking context write unavailable')).length,
    1
  );
  assert.equal(server.requests.filter((request) => request.path.endsWith('/write')).length, 2);

  const skipped = await finish('write skipped', { flags: ['--no-context'] });
  assert.doesNotMatch(skipped.stderr, /OpenViking/);
  assert.equal(server.requests.filter((request) => request.path.endsWith('/write')).length, 2);
});

test('finish uses a merge-base diffstat and normalizes HTTPS and SSH origin namespaces', async (t) => {
  const repo = fixture(t);
  const server = stub(t);
  const branch = 'agent/codex/stat';
  git(repo, 'switch', '-qc', branch);
  fs.writeFileSync(path.join(repo, 'lane.txt'), 'lane change\n');
  git(repo, 'add', 'lane.txt');
  git(repo, 'commit', '-qm', 'lane commit');
  const head = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'switch', '-q', 'main');
  fs.writeFileSync(path.join(repo, 'base-only.txt'), 'base change\n');
  git(repo, 'add', 'base-only.txt');
  git(repo, 'commit', '-qm', 'base commit');
  const baseRef = git(repo, 'rev-parse', 'HEAD');
  config(repo);

  for (const origin of [
    'https://Git.Example.Test/team/repo.git',
    'git@git.example.test:team/repo.git',
    'ssh://git@git.example.test/team/repo.git',
    'https://git.example.test/other/repo.git'
  ]) {
    git(repo, 'config', '--local', 'remote.origin.url', origin);
    await gx(
      repo,
      ['finish', repo, branch, 'main', baseRef, head, 'yes'],
      {
        ...server.env,
        OPENVIKING_API_KEY: key
      },
      contextCli
    );
  }
  assert.deepEqual(
    server.requests.map(({ body }) => body.uri),
    [
      ...Array(3).fill(`${root}/lanes/git.example.test/team/repo/agent_2f_codex_2f_stat.md`),
      `${root}/lanes/git.example.test/other/repo/agent_2f_codex_2f_stat.md`
    ]
  );
  const [{ body }] = server.requests;
  assert.match(body.content, /## Commits\n\n[\da-f]+ lane commit/);
  assert.match(body.content, /## Diff stat\n\n lane\.txt\s+\|\s+1 \+/);
  assert.doesNotMatch(body.content, /base commit|base-only\.txt/);
});

test('gx ship and gx finish forward --no-context to branch finish', async (t) => {
  const repo = fixture(t);
  const branch = 'agent/codex/opt-out';
  git(repo, 'switch', '-qc', branch);
  git(repo, 'commit', '-qm', 'lane fixture', '--allow-empty');
  for (const command of ['ship', 'finish']) {
    const result = await gx(repo, [command, '--base', 'main', '--no-context', '--dry-run']);
    assert.match(result.stdout, /Would run: gx branch finish .* --no-context/);
  }
});

test('api_key mode sends only the bearer key; a half-set identity is rejected', async (t) => {
  const repo = fixture(t);
  const server = stub(t);
  config(repo);
  for (const field of ['account', 'user']) {
    execFileSync(
      'git',
      ['-C', repo, 'config', '--local', '--unset', `guardex.openviking.${field}`],
      { env: fixtureEnv }
    );
  }
  await gx(repo, startArgs('resolve a task'), { ...server.env, OPENVIKING_API_KEY: key });
  assert.equal(server.requests.length, 1);
  const [request] = server.requests;
  assert.equal(request.headers.Authorization, `Bearer ${key}`);
  assert.equal(request.headers['X-OpenViking-Account'], undefined);
  assert.equal(request.headers['X-OpenViking-User'], undefined);
  config(repo);
  const cleared = resolveOpenVikingConfig(repo, {
    GUARDEX_OPENVIKING_AUTH_MODE: 'api_key',
    OPENVIKING_API_KEY: key
  });
  assert.equal(cleared.account, '');
  assert.equal(cleared.user, '');
  execFileSync('git', ['-C', repo, 'config', '--local', '--unset', 'guardex.openviking.user'], {
    env: fixtureEnv
  });
  assert.throws(
    () => resolveOpenVikingConfig(repo, { OPENVIKING_API_KEY: key }),
    /Invalid OpenViking configuration/
  );
});
