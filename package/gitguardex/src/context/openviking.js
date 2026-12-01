const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { isIPv4 } = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { stripVTControlCharacters } = require('node:util');
const { parseDotenvAssignmentValue } = require('../cli/shared/repo-env');

const TIMEOUT_MS = 3000;
const LIMIT = 5;

function readKeyFile(repoRoot, keyFile, keyVar) {
  if (!keyFile || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyVar || '')) return '';
  let file = keyFile;
  if (file.startsWith('~/')) {
    file = path.join(os.homedir(), file.slice(2));
  } else if (!path.isAbsolute(file)) {
    const [main] = git(repoRoot, ['worktree', 'list', '--porcelain', '-z']).split('\0', 1);
    if (!main.startsWith('worktree ') || !path.isAbsolute(main.slice(9))) {
      throw new Error('Cannot resolve relative OpenViking key file');
    }
    file = path.resolve(main.slice(9), file);
  }
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${keyVar}\\s*=\\s*(.*)$`);
  const assignment = fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .find((line) => pattern.test(line));
  return parseDotenvAssignmentValue(assignment?.match(pattern)?.[1]);
}

function resolveOpenVikingConfig(repoRoot, env = process.env) {
  // --local reads the common config in every worktree. Ignore includes from other files.
  const setting = (field, envField) =>
    env[`GUARDEX_OPENVIKING_${envField}`] ||
    git(repoRoot, ['config', '--local', '--no-includes', '--get', `guardex.openviking.${field}`]);
  // authMode=api_key drops the trusted-mode identity pair without editing the
  // local config that every worktree shares.
  const apiKeyMode = setting('authMode', 'AUTH_MODE') === 'api_key';
  const endpoint = setting('url', 'URL');
  if (!endpoint) return null;
  const url = new URL(endpoint);
  const { hostname } = url;
  const loopback =
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    (isIPv4(hostname) && hostname.startsWith('127.'));
  const account = apiKeyMode ? '' : setting('account', 'ACCOUNT');
  const user = apiKeyMode ? '' : setting('user', 'USER');
  const root = setting('root', 'ROOT').replace(/\/+$/, '');
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    // trusted mode: account + user identity headers; api_key mode: neither (tenant key alone).
    Boolean(account) !== Boolean(user) ||
    !/^viking:\/\/resources(?:\/[^/?#\s]+)*$/.test(root) ||
    root.split('/').some((part) => part === '.' || part === '..')
  ) {
    throw new Error('Invalid OpenViking configuration');
  }
  const key =
    env.OPENVIKING_API_KEY ||
    readKeyFile(repoRoot, setting('keyFile', 'KEY_FILE'), setting('keyVar', 'KEY_VAR'));
  return key ? { url: url.href.replace(/\/+$/, ''), account, user, root, key } : null;
}

async function request(config, endpoint, body) {
  const response = await fetch(`${config.url}${endpoint}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: `Bearer ${config.key}`,
      ...(config.account
        ? { 'X-OpenViking-Account': config.account, 'X-OpenViking-User': config.user }
        : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (!response.ok) throw new Error('OpenViking request failed');
  const payload = await response.json();
  if (payload.status !== 'ok') throw new Error('Invalid OpenViking response');
  return payload.result;
}

function redact(value, key) {
  return key ? value.replaceAll(key, '[redacted]') : value;
}

function singleLine(value) {
  return typeof value === 'string'
    ? stripVTControlCharacters(value)
        .replace(/[\x00-\x1f\x7f-\x9f\s]+/g, ' ')
        .trim()
    : '';
}

function warn(operation) {
  const message = `[gitguardex] OpenViking ${operation} unavailable; continuing.`;
  console.error(
    process.stderr.isTTY && !process.env.NO_COLOR ? `\x1b[2m${message}\x1b[0m` : message
  );
}

function git(repoRoot, args) {
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', timeout: TIMEOUT_MS });
  return result.status === 0 ? result.stdout.trimEnd() : '';
}

async function printStartContext(repoRoot, branch, task) {
  try {
    const config = resolveOpenVikingConfig(repoRoot);
    if (!config) return;
    git(repoRoot, [
      'config',
      '--local',
      `branch.${branch}.guardexTaskDescription`,
      redact(task, config.key)
    ]);
    const result = await request(config, '/api/v1/search/find', {
      query: redact(task, config.key),
      target_uri: config.root,
      limit: LIMIT,
      read_content: true
    });
    const hits = [...(result.resources || []), ...(result.memories || []), ...(result.skills || [])]
      .filter((hit) => typeof hit?.uri === 'string' && hit.uri.startsWith(`${config.root}/`))
      .slice(0, LIMIT);
    if (!hits.length) return;
    console.log('\nKontextus / Context');
    for (const hit of hits) {
      const clean = (value) => singleLine(redact(singleLine(value), config.key)).slice(0, 400);
      console.log(`  - ${clean(hit.title) || clean(hit.uri.split('/').pop())} — ${clean(hit.uri)}`);
      const excerpt = clean(hit.abstract) || clean(hit.content);
      if (excerpt) console.log(`    ${excerpt}`);
    }
  } catch {
    warn('context search');
  }
}

function uriSegment(value) {
  // Escape separators and the escape character so different branch names keep distinct URIs.
  return value.replace(
    /[^A-Za-z0-9.-]/gu,
    (character) => `_${character.codePointAt(0).toString(16)}_`
  );
}

function repositoryNamespace(repoRoot) {
  const remote = git(repoRoot, ['remote', 'get-url', 'origin']);
  const scp = remote.match(/^((?:[^@/:\\]+@)?(?:\[[\da-f:]+\]|[^@/:\\]+)):([^\\]+)$/i);
  let url;
  try {
    url = new URL(!remote.includes('://') && scp ? `ssh://${scp[1]}/${scp[2]}` : remote);
  } catch {
    // Missing or local filesystem origin.
  }
  if (url?.hostname) {
    const owners = url.pathname.split('/').filter(Boolean);
    const repo = owners.pop()?.replace(/\.git$/, '');
    if (owners.length && repo && repo !== '.' && repo !== '..') {
      return [url.hostname.toLowerCase(), owners.join('/'), repo].map(uriSegment).join('/');
    }
  }
  const commonDir = git(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!commonDir) throw new Error('Cannot resolve OpenViking repository identity');
  const name = path.basename(commonDir.endsWith('/.git') ? path.dirname(commonDir) : commonDir);
  const hash = createHash('sha256').update(commonDir).digest('hex').slice(0, 8);
  return `local/${uriSegment(name)}-${hash}`;
}

async function writeFinishContext(repoRoot, { branch, base, baseRef, head, merged, prUrl }) {
  try {
    const config = resolveOpenVikingConfig(repoRoot);
    if (!config) return null;
    const { listAgentSessions } = require('../agents/sessions');
    const session = listAgentSessions(repoRoot).find((entry) => entry.branch === branch);
    const task =
      session?.task ||
      git(repoRoot, ['config', '--get', `branch.${branch}.guardexTaskDescription`]) ||
      branch;
    const range = `${baseRef}..${head}`;
    const mergeBase = git(repoRoot, ['merge-base', baseRef, head]);
    if (!mergeBase) throw new Error('Cannot resolve OpenViking lane merge base');
    const uri = `${config.root}/lanes/${repositoryNamespace(repoRoot)}/${uriSegment(branch)}.md`;
    const prNumber = prUrl?.match(/\/pull\/(\d+)\/?$/)?.[1];
    const notes = prUrl ? require('../agents/message').readPrHandoffSummaries(repoRoot, prUrl) : [];
    const content = [
      `# Lane ${branch}`,
      '',
      `- Branch: ${branch}`,
      `- Base: ${base}`,
      ...(prUrl ? [`- PR: ${prNumber ? `#${prNumber} ` : ''}${prUrl}`] : []),
      `- Merged: ${merged ? 'yes' : 'no'}`,
      `- Date: ${new Date().toISOString()}`,
      '',
      '## Task',
      '',
      task,
      '',
      '## Commits',
      '',
      git(repoRoot, ['log', '--oneline', '--max-count=30', range, '--']),
      '',
      '## Diff stat',
      '',
      git(repoRoot, ['diff', '--stat', `${mergeBase}..${head}`, '--']),
      ...(notes.length ? ['', '## Handoff notes', '', notes.join('\n\n')] : []),
      ''
    ].join('\n');
    await request(config, '/api/v1/content/write', {
      uri,
      content: redact(content, config.key),
      mode: 'replace'
    });
    return uri;
  } catch {
    warn('context write');
    return null;
  }
}

function printContextStatus(repoRoot) {
  let state;
  try {
    const config = resolveOpenVikingConfig(repoRoot);
    state = config ? 'configured' : 'off';
  } catch {
    state = 'unreachable (invalid configuration or key file)';
  }
  console.log(`[gitguardex] OpenViking context: ${state}`);
}

if (require.main === module) {
  const [operation, repoRoot, branch, value, baseRef, head, merged, prUrl] = process.argv.slice(2);
  if (operation === 'start') {
    void printStartContext(repoRoot, branch, value);
  } else if (operation === 'finish') {
    void writeFinishContext(repoRoot, {
      branch,
      base: value,
      baseRef,
      head,
      merged: merged === 'yes',
      prUrl
    });
  }
}

module.exports = {
  resolveOpenVikingConfig,
  printStartContext,
  writeFinishContext,
  printContextStatus
};
