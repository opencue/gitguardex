'use strict';

// `gx ready`: a local page of the open pull requests for a person who merges by hand. Only one with a
// green proof on its newest commit has a button there, and the click reads everything again before it
// merges exactly the commit that the page showed. No setting switches that off.

const { execFile, spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { GH_BIN } = require('../context');
const { repoSlug } = require('../land');
const { github } = require('../land/github');
const { contextOf, readProof } = require('../land/proof');
const { readSettings, settingsFile } = require('../merge-guard/decide');
const { page } = require('./page');

const USAGE =
  'Usage: gx ready [--repo owner/name]... [--port N] [--no-open] [--json] [--lang en|hu]';
const SLUG = /^[A-Za-z0-9][\w-]*\/(?!\.{1,2}$)[\w.-]+$/;
const TIMEOUT_MS = 30_000;
const FRESH_MS = 20_000; // Several open tabs share one answer of GitHub.
const MAX_BODY = 4096;

// The last commits are there to say "it was green, but on an older commit".
const FIELDS = `number title body state isDraft mergeable headRefName headRefOid baseRefName
  commits(last: 10) { nodes { commit { oid status { context(name: $context) { state description } } } } }`;
const LIST = `query($owner: String!, $name: String!, $context: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, after: $after, orderBy: {field: CREATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor } nodes { ${FIELDS} } } } }`;
const ONE = `query($owner: String!, $name: String!, $context: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${FIELDS} } } }`;

function parseArgs(argv) {
  const options = { repos: [], port: 0, open: true, json: false, lang: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--no-open') options.open = false;
    else if (arg === '--json') options.json = true;
    else if (['--repo', '--port', '--lang'].includes(arg)) {
      const value = argv[++i];
      if (arg === '--repo' && SLUG.test(value)) options.repos.push(value);
      else if (arg === '--port' && /^\d{1,5}$/.test(value) && value > 0 && value < 65536)
        options.port = Number(value);
      else if (arg === '--lang' && ['en', 'hu'].includes(value)) options.lang = value;
      else throw new Error(`${arg} does not take ${value ?? 'nothing'}\n${USAGE}`);
    } else throw new Error(`Unknown option: ${arg}\n${USAGE}`);
  }
  options.repos = [...new Set(options.repos)];
  return options;
}

const gitConfig = (key) =>
  String(spawnSync('git', ['config', '--get', key], { encoding: 'utf8' }).stdout || '').trim();

/** Not blocking: the page still gets an answer while GitHub is slow. */
function graphql(query, slug, context, more = []) {
  const [owner, name] = slug.split('/');
  const fields = [`query=${query}`, `owner=${owner}`, `name=${name}`, `context=${context}`];
  const args = ['api', 'graphql', ...fields.flatMap((field) => ['-f', field]), ...more];
  const limits = { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 };
  return new Promise((resolve, reject) => {
    execFile(GH_BIN, args, limits, (error, stdout, stderr) => {
      if (error) return reject(new Error(String(stderr).trim() || 'gh gave no answer'));
      try {
        resolve(JSON.parse(stdout).data.repository);
      } catch {
        reject(new Error('gh gave an answer that cannot be read'));
      }
    });
  });
}

function api(args, input) {
  const result = spawnSync(GH_BIN, ['api', ...args], {
    encoding: 'utf8',
    input,
    timeout: TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024
  });
  if (result.status !== 0) throw new Error(String(result.stderr || 'gh gave no answer').trim());
  return result.stdout;
}

/** The proof of the newest commit, as the list has it. */
function listedProof(pr) {
  const newest = pr.commits.nodes.find(({ commit }) => commit.oid === pr.headRefOid);
  return newest?.commit.status?.context || null;
}

/** One word for what a pull request is waiting for; `ready` is the only one that can go in. */
function stateOf(pr, proof) {
  if (/guardex:merge-hold/.test(pr.body || '')) return 'hold';
  if (pr.isDraft) return 'draft';
  if (pr.mergeable === 'CONFLICTING') return 'conflict';
  const result = String(proof?.state || '').toLowerCase();
  if (result === 'failure' || result === 'error') return 'red';
  if (result === 'success') return pr.mergeable === 'MERGEABLE' ? 'ready' : 'computing';
  if (result) return 'running';
  const wasGreen = pr.commits.nodes.some(
    ({ commit }) => commit.oid !== pr.headRefOid && commit.status?.context?.state === 'SUCCESS'
  );
  return wasGreen ? 'older' : 'none';
}

async function listPullRequests(slug, context) {
  const found = [];
  for (let after = []; ; ) {
    const { nodes, pageInfo } = (await graphql(LIST, slug, context, after)).pullRequests;
    found.push(...nodes);
    if (!pageInfo.hasNextPage) break;
    after = ['-f', `after=${pageInfo.endCursor}`];
  }
  return found.map((pr) => {
    const proof = listedProof(pr);
    return {
      number: pr.number,
      title: pr.title,
      branch: pr.headRefName,
      base: pr.baseRefName,
      head: pr.headRefOid,
      url: `https://github.com/${slug}/pull/${pr.number}`,
      state: stateOf(pr, proof),
      description: proof?.description || ''
    };
  });
}

/** The name of the status by repository: as the guard has it, else the one of this folder for its own. */
function contextFinder(own) {
  let repos;
  try {
    ({ repos } = readSettings());
  } catch (error) {
    throw new Error(`${settingsFile()} cannot be read (${error.message}). Repair it first.`);
  }
  const chosen = new Map(
    Object.entries(repos).map(([name, entry]) => [name.toLowerCase(), entry.context])
  );
  return (slug) => {
    const name = slug.toLowerCase();
    if (chosen.has(name)) return contextOf(chosen.get(name));
    return contextOf(name === own.toLowerCase() ? gitConfig('guardex.landStatus') : '');
  };
}

/** The last good answer of each repository stays, with its time, while GitHub cannot be reached. */
function source(repos, contextFor, fresh) {
  const state = repos.map((slug) => ({ slug, at: null, error: null, prs: [] }));
  let asked = Number.NEGATIVE_INFINITY;
  let running = null;
  async function refresh(repo) {
    const at = new Date().toISOString();
    try {
      Object.assign(repo, {
        prs: await listPullRequests(repo.slug, contextFor(repo.slug)),
        at,
        error: null
      });
    } catch (error) {
      repo.error = String(error.message).slice(0, 300);
    }
  }
  return {
    async read() {
      if (!running && Date.now() - asked >= fresh) {
        asked = Date.now();
        running = Promise.all(state.map(refresh)).finally(() => {
          running = null;
        });
      }
      await running;
      return { repos: state };
    },
    forget() {
      asked = Number.NEGATIVE_INFINITY;
    }
  };
}

/** Reads the pull request and its proof again. Merges only the commit and into the branch the page showed. */
async function mergeShown({ slug, number, head, base }, context) {
  const no = (reason, detail = '') => ({ merged: false, reason, detail });
  let hub;
  try {
    const more = ['-F', `number=${number}`];
    const { pullRequest: pr } = await graphql(ONE, slug, context, more);
    if (pr.state !== 'OPEN') return no(pr.state === 'MERGED' ? 'already' : 'closed');
    if (pr.headRefOid !== head) return no('moved');
    if (pr.baseRefName !== base) return no('base');
    const proof = readProof(api, { slug, sha: head, context });
    const state = stateOf(pr, proof);
    if (state !== 'ready') return no(state, proof?.description || '');
    hub = github(process.cwd(), slug);
  } catch (error) {
    return no('unread', String(error.message).slice(0, 300));
  }
  // From here on it may be merged whatever gh says, so the pull request itself is asked.
  const result = hub.merge(number, head);
  try {
    const now = hub.view(number);
    if (now.state === 'MERGED') return now.headRefOid === head ? { merged: true } : no('others');
  } catch {
    return no('unknown');
  }
  // Taken but not merged: a merge queue.
  return no(result.ok ? 'unknown' : 'refused', result.err.slice(0, 300));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      if (text.length <= MAX_BODY) text += chunk;
    });
    req.on('end', () => resolve(text.length > MAX_BODY ? '' : text));
    req.on('error', reject);
  });
}

function parseMerge(text, repos) {
  try {
    const { slug, number, head, base } = JSON.parse(text);
    const valid =
      repos.includes(slug) &&
      Number.isSafeInteger(number) &&
      number > 0 &&
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) &&
      typeof base === 'string';
    return valid ? { slug, number, head, base } : null;
  } catch {
    return null;
  }
}

/** Starts the page on this computer only. Gives the server and the address with the token of this run. */
function serve({ repos, contextFor, lang = '', port = 0, fresh = FRESH_MS, onOpen = () => {} }) {
  const token = crypto.randomBytes(32).toString('hex');
  const github = source(repos, contextFor, fresh);
  const { html, csp } = page(lang);
  let origin;

  function send(res, status, body, type = 'application/json') {
    res.writeHead(status, {
      'Content-Type': `${type}; charset=utf-8`,
      'Content-Security-Policy': csp,
      'Cache-Control': 'no-store',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  }
  const knows = (given) => {
    const [a, b] = [Buffer.from(String(given || '')), Buffer.from(token)];
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  async function answer(req, res) {
    // A foreign name that points to 127.0.0.1 is a page that wants in (DNS rebinding).
    if (req.headers.host !== new URL(origin).host) return send(res, 403, { error: 'host' });
    const method = { '/': 'GET', '/data': 'GET', '/merge': 'POST' }[req.url];
    if (!method) return send(res, 404, { error: 'not found' });
    if (req.method !== method) return send(res, 405, { error: 'method' });
    if (req.url === '/') return send(res, 200, html, 'text/html');
    if (method === 'POST' && req.headers.origin !== origin)
      return send(res, 403, { error: 'origin' });
    if (!knows(req.headers['x-gx-token'])) return send(res, 403, { error: 'token' });
    onOpen();
    if (req.url === '/data') return send(res, 200, await github.read());
    const wanted = parseMerge(await readBody(req), repos);
    if (!wanted) return send(res, 400, { error: 'body' });
    const result = await mergeShown(wanted, contextFor(wanted.slug));
    github.forget();
    send(res, result.merged ? 200 : 409, result);
  }

  const server = http.createServer((req, res) => {
    answer(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else send(res, 500, { error: 'failed' });
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      origin = new URL(`http://127.0.0.1:${server.address().port}`).origin;
      // Behind the #: a browser never sends that part to anybody.
      resolve({ server, origin, token, address: `${origin}/#${token}` });
    });
  });
}

/**
 * Other users of this computer see the arguments of a program, so the browser gets a file that leads to the
 * address, not the address. Gives what removes the file; without a file the address stands in the terminal.
 */
function openBrowser(address) {
  let folder;
  const clear = () => {
    try {
      if (folder) fs.rmSync(folder, { recursive: true, force: true });
      folder = null;
    } catch {
      // The token in it ends with this process.
    }
  };
  const file = () => path.join(folder, 'open.html');
  const html = `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=${address}"><title>gx ready</title>\n`;
  // A Snap or Flatpak browser has a temporary folder of its own and does not see the one of this computer.
  const cache = process.env.XDG_CACHE_HOME;
  for (const base of [
    path.join(
      path.isAbsolute(cache || '') ? cache : path.join(os.homedir(), '.cache'),
      'gitguardex'
    ),
    os.tmpdir()
  ]) {
    try {
      if (base !== os.tmpdir()) fs.mkdirSync(base, { recursive: true, mode: 0o700 });
      folder = fs.mkdtempSync(path.join(base, 'gx-ready-')); // 0700
      fs.writeFileSync(file(), html, { mode: 0o600, flag: 'wx' });
      break;
    } catch {
      clear();
    }
  }
  if (!folder) return clear;
  process.on('exit', clear);
  for (const [signal, code] of Object.entries({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }))
    process.on(signal, () => process.exit(code));
  const [command, ...args] = {
    darwin: ['open'],
    win32: ['rundll32', 'url.dll,FileProtocolHandler']
  }[process.platform] || ['xdg-open'];
  const child = spawn(command, [...args, file()], { detached: true, stdio: 'ignore' });
  child.on('error', clear);
  child.on('exit', (code) => code && clear());
  child.unref();
  return clear;
}

async function ready(argv) {
  const options = parseArgs(argv);
  const own = repoSlug(gitConfig('remote.origin.url')) || '';
  const repos = options.repos.length ? options.repos : [own].filter(Boolean);
  if (!repos.length) throw new Error(`origin of this folder is not a GitHub repository.\n${USAGE}`);
  const contextFor = contextFinder(own);
  if (options.json) {
    const data = await source(repos, contextFor, 0).read();
    console.log(JSON.stringify(data, null, 2));
    if (data.repos.some((repo) => repo.error)) process.exitCode = 1;
    return;
  }
  let clear = () => {};
  const { address } = await serve({ ...options, repos, contextFor, onOpen: () => clear() });
  console.log(`[gx ready] ${repos.join(', ')}: ${address}`);
  console.log('[gx ready] This address can merge: keep it to yourself. Ctrl+C ends it.');
  if (options.open) {
    clear = openBrowser(address);
    console.log('[gx ready] Nothing opened? Use the address above.');
  }
}

module.exports = { parseArgs, ready, serve, stateOf };
