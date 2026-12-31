'use strict';

// Decides about one gh command: may it go on, and with which arguments? gh-guard.sh runs this file from a copy
// beside the installed guard, together with land/proof.js: nothing else of gitguardex may be needed here.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { contextOf, readProof } = require('../land/proof');

const SLUG = /^[\w.-]+\/[\w.-]+$/;
/** Not 1: that is also what node gives when it fails, and then the guard has not decided. */
const REFUSED = 10;

const settingsFile = (env = process.env) =>
  path.join(
    env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config'),
    'gitguardex',
    'merge-guard.json'
  );

/** The settings as they are written: { repos: { 'owner/name': { context, gate } } }. Throws when they are broken. */
function readSettings(file = settingsFile()) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    // A link that leads nowhere is a broken file, not a missing one.
    if (error.code === 'ENOENT' && !fs.lstatSync(file, { throwIfNoEntry: false }))
      return { repos: {} };
    throw error;
  }
  const settings = JSON.parse(text);
  const isMap = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
  if (!isMap(settings) || !isMap(settings.repos)) throw new Error('"repos" is missing');
  for (const [name, entry] of Object.entries(settings.repos)) {
    if (!SLUG.test(name)) throw new Error(`"${name}" is no owner/name`);
    if (!isMap(entry)) throw new Error(`the entry of ${name} is broken`);
    for (const key of ['context', 'gate'])
      if (entry[key] !== undefined && typeof entry[key] !== 'string')
        throw new Error(`"${key}" of ${name} is no text`);
  }
  return settings;
}

/** { find(name), named(args), none }: the chosen repositories. With broken settings every repository may be one. */
function chosenRepos(read) {
  let repos;
  try {
    repos = new Map(
      Object.entries(read().repos).map(([name, entry]) => [
        name.toLowerCase(),
        { name, context: contextOf(entry.context), gate: entry.gate }
      ])
    );
  } catch (error) {
    const broken = {
      name: null,
      broken: `The settings of the guard cannot be read (${settingsFile()}: ${error.message}).`
    };
    return { none: false, find: () => broken, named: () => broken };
  }
  return {
    none: repos.size === 0,
    find: (name) => repos.get(name),
    named: (args) =>
      [...repos].find(([name]) => args.some((arg) => arg.toLowerCase().includes(name)))?.[1]
  };
}

class Refusal extends Error {
  constructor(why, repo, pr) {
    super(why);
    this.repo = repo;
    this.pr = pr;
  }
}
const isOff = (value) => /^(0|f|F|false|FALSE|False)$/.test(value);

const MERGE_FLAGS = {
  value: {
    b: 'body',
    F: 'body-file',
    t: 'subject',
    A: 'author-email',
    R: 'repo',
    'match-head-commit': 1
  },
  bool: {
    d: 'delete-branch',
    m: 'merge',
    r: 'rebase',
    s: 'squash',
    h: 'help',
    admin: 1,
    auto: 1,
    'disable-auto': 1
  }
};
const API_FLAGS = {
  value: {
    F: 'field',
    f: 'raw-field',
    H: 'header',
    q: 'jq',
    X: 'method',
    p: 'preview',
    t: 'template',
    cache: 1,
    hostname: 1,
    input: 1
  },
  bool: { i: 'include', h: 'help', paginate: 1, silent: 1, slurp: 1, verbose: 1 }
};
const longs = (map) =>
  new Set(Object.entries(map).map(([short, long]) => (long === 1 ? short : long)));

/** Reads arguments as gh does: { words: [{text, at}], flags: [{name, value, at, glued}], unclear }. */
function readFlags(args, known) {
  const valued = longs(known.value);
  const plain = longs(known.bool);
  const out = { words: [], flags: [], unclear: null };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      for (i++; i < args.length; i++) out.words.push({ text: args[i], at: i });
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
      if (valued.has(name))
        out.flags.push(
          eq < 0
            ? { name, value: args[i + 1] ?? '', at: ++i, prefix: '' }
            : { name, value: arg.slice(eq + 1), at: i, prefix: arg.slice(0, eq + 1) }
        );
      else if (plain.has(name))
        out.flags.push({ name, value: eq < 0 ? 'true' : arg.slice(eq + 1), at: i });
      else out.unclear ??= arg.slice(0, 40);
    } else if (/^-./.test(arg)) {
      for (let j = 1; j < arg.length; j++) {
        const letter = arg[j];
        if (typeof known.value[letter] === 'string') {
          const rest = arg.slice(j + 1);
          if (rest) {
            const eq = rest[0] === '=' ? 1 : 0;
            out.flags.push({
              name: known.value[letter],
              value: rest.slice(eq),
              at: i,
              prefix: arg.slice(0, j + 1 + eq)
            });
          } else
            out.flags.push({
              name: known.value[letter],
              value: args[i + 1] ?? '',
              at: ++i,
              prefix: ''
            });
          break;
        }
        if (typeof known.bool[letter] !== 'string') {
          out.unclear ??= arg.slice(0, 40);
          break;
        }
        if (arg[j + 1] === '=') {
          out.flags.push({ name: known.bool[letter], value: arg.slice(j + 2), at: i });
          break;
        }
        out.flags.push({ name: known.bool[letter], value: 'true', at: i });
      }
    } else out.words.push({ text: arg, at: i });
  }
  return out;
}

/** OWNER/REPO in lower case, from every way to write a repository; null when it is none. */
function repoName(text) {
  const parts = text
    .trim()
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .split(/[/:]+/);
  return parts.length >= 2 && parts.at(-1) && parts.at(-2)
    ? parts.slice(-2).join('/').toLowerCase()
    : null;
}

/** The repository gh takes without -R: GH_REPO, else the remotes of the folder. `several` when a chosen one is one of several. */
function currentRepo(world) {
  if (world.env.GH_REPO) return { repo: repoName(world.env.GH_REPO) };
  const remotes = world.git(['config', '--get-regexp', '^remote\\..*\\.(url|gh-resolved)$']);
  // Not the url of the settings: git may write it in short (url.<base>.insteadOf).
  const nameOf = (remote) => repoName(world.git(['ls-remote', '--get-url', remote]));
  const names = new Set();
  for (const line of remotes.split('\n')) {
    const [, remote, key, value] = /^remote\.(.*)\.(url|gh-resolved) (.*)$/.exec(line) ?? [];
    if (!key) continue;
    if (key === 'url') names.add(nameOf(remote));
    else return { repo: value === 'base' ? nameOf(remote) : repoName(value) };
  }
  const chosen = [...names].find((name) => world.repos.find(name));
  return { repo: chosen ?? [...names][0] ?? null, several: !!chosen && names.size > 1 };
}

/** The head commit of the pull request, when its newest proof is success. */
function checked(world, repo, number) {
  if (repo.broken) throw new Refusal(repo.broken, repo);
  let sha;
  let proof;
  try {
    sha = JSON.parse(world.api([`repos/${repo.name}/pulls/${number}`])).head.sha;
    proof = readProof(world.api, { slug: repo.name, sha, context: repo.context });
  } catch (error) {
    throw new Refusal(
      `The status ${repo.context} of #${number} cannot be read (${error.message}). Without it nothing is merged.`,
      repo,
      number
    );
  }
  if (!proof)
    throw new Refusal(
      `#${number}: there is no ${repo.context} for its newest commit ${sha.slice(0, 12)}. A green one of an older commit does not count.`,
      repo,
      number
    );
  if (proof.state !== 'success')
    throw new Refusal(
      `#${number}: ${repo.context} is "${proof.state}" on ${sha.slice(0, 12)}${
        proof.description
          ? ` (${String(proof.description)
              .replace(/[^\p{L}\p{N} .,:()/_-]/gu, ' ')
              .slice(0, 140)})`
          : ''
      }.`,
      repo,
      number
    );
  return sha;
}

const insert = (args, at, ...more) => [...args.slice(0, at), ...more, ...args.slice(at)];

function guardPrMerge(args, world) {
  const { words, flags, unclear } = readFlags(args, MERGE_FLAGS);
  const on = (name) => {
    const last = flags.filter((f) => f.name === name).at(-1);
    return !!last && !isOff(last.value);
  };
  const selector = words[2]?.text;
  const url = selector && /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)/i.exec(selector);
  const flagRepo = flags.filter((f) => f.name === 'repo').at(-1)?.value;
  const here = url
    ? { repo: url[1].toLowerCase() }
    : flagRepo
      ? { repo: repoName(flagRepo) }
      : currentRepo(world);
  // An unknown option may have taken a word away, so the repository is not certain either: a chosen one when it is named anywhere.
  const repo = world.repos.find(here.repo) ?? (unclear ? world.repos.named(args) : undefined);
  if (!repo || on('help')) return args;
  if (on('disable-auto') && !on('auto') && !unclear) return args;
  if (repo.broken) throw new Refusal(repo.broken, repo);
  if (here.several)
    throw new Refusal(
      `This folder has several GitHub remotes. Name the repository: --repo ${repo.name}`,
      repo
    );
  if (unclear) throw new Refusal(`The option ${unclear} is not known to the guard.`, repo);
  if (words.length > 3) throw new Refusal('More than one pull request in one command.', repo);
  if (on('auto')) throw new Refusal('--auto would merge a later commit that nobody checked.', repo);

  let number = url?.[2] ?? /^#?(\d+)$/.exec(selector ?? '')?.[1];
  if (!number) {
    try {
      number = String(world.prOf(selector, flagRepo));
    } catch (error) {
      throw new Refusal(`The pull request cannot be found (${error.message}).`, repo);
    }
    if (!/^\d+$/.test(number)) throw new Refusal('The pull request cannot be found.', repo);
  }
  const sha = checked(world, repo, number);
  const given = flags.filter((f) => f.name === 'match-head-commit');
  if (given.some((f) => f.value.toLowerCase() !== sha))
    throw new Refusal(
      `--match-head-commit names another commit than the head ${sha.slice(0, 12)}.`,
      repo,
      number
    );
  return given.length ? args : insert(args, words[1].at + 1, '--match-head-commit', sha);
}

const GRAPHQL_MERGE =
  /\b(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch)\b/;
/** The names in a query, without its texts and comments: a comment that talks about a merge is no merge. */
const bare = (query) => query.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|#[^\n]*/g, ' ');

function guardGraphql(args, flags, world) {
  const sources = [];
  let next = args;
  const read = (flag, file, keep) => {
    const { text, buffered } = world.read(file);
    if (buffered) next = next.map((arg, i) => (i === flag.at ? flag.prefix + keep + '-' : arg)); // what could be read only once goes on through stdin
    return text;
  };
  for (const flag of flags) {
    if (flag.name === 'input') {
      const text = read(flag, flag.value, '');
      try {
        const body = JSON.parse(text);
        sources.push(
          ...[body].flat().map((one) => ({ query: String(one?.query ?? ''), all: text }))
        );
      } catch {
        sources.push({ query: text, all: text });
      }
    } else if (flag.name === 'field' || flag.name === 'raw-field') {
      const [key, ...rest] = flag.value.split('=');
      const value = rest.join('=');
      const text =
        flag.name === 'field' && value.startsWith('@')
          ? read(flag, value.slice(1), `${key}=@`)
          : value;
      sources.push({ query: key.trim() === 'query' ? text : '', all: text });
    }
  }
  if (!sources.some((source) => GRAPHQL_MERGE.test(bare(source.query)))) return next;
  const ids = [
    ...new Set(
      sources.flatMap((source) => source.all.match(/\b(?:PR_|R_|MDEx|MDEw)[\w=-]+/g) ?? [])
    )
  ];
  let owners = [];
  try {
    if (ids.length) owners = world.owners(ids);
  } catch {
    /* unclear */
  }
  if (
    ids.length &&
    owners.length === ids.length &&
    owners.every((name) => name && !world.repos.find(name.toLowerCase()))
  )
    return next;
  throw new Refusal(
    'A merge through GraphQL cannot be tied to a checked commit here. Use gh pr merge.',
    world.repos.named(args)
  );
}

function guardApi(args, world) {
  const { words, flags, unclear } = readFlags(args, API_FLAGS);
  let route = words[1]?.text ?? '';
  // A full address says itself where it goes, whatever --hostname says.
  const host =
    /^https?:\/\/([^/?#]+)/i.exec(route)?.[1] ??
    (flags.filter((f) => f.name === 'hostname').at(-1)?.value || world.env.GH_HOST);
  if (host && !/^(.*@)?(api\.|www\.)?github\.com\.?(:\d+)?$/i.test(host)) return args;
  route = route.replace(/^https?:\/\/[^/?#]+/i, '').replace(/[?#].*$/, '');
  for (let i = 0; i < 3 && route.includes('%'); i++)
    try {
      route = decodeURIComponent(route);
    } catch {
      break;
    }
  route = route
    .replace(/[?#].*$/, '')
    .replace(/\/{2,}/g, '/')
    .replace(/^\/|\/$/g, '');
  if (/^graphql$/i.test(route)) return guardGraphql(args, flags, world);

  const parts = route.split('/');
  const dots = parts.some((part) => /^\.\.?$/.test(part));
  const tail = parts.slice(/^repositories$/i.test(parts[0]) ? 2 : 3).join('/');
  const merge = /^pulls\/([^/]+)\/merge$/i.exec(tail);
  if (!merge && !/^merges$/i.test(tail) && !(dots && /merges?$/i.test(route))) return args;
  const method =
    flags
      .filter((f) => f.name === 'method')
      .at(-1)
      ?.value.toUpperCase() ??
    (flags.some((f) => ['field', 'raw-field', 'input'].includes(f.name)) ? 'POST' : 'GET');
  const override = flags.some((f) => f.name === 'header' && /method-override/i.test(f.value));
  if (method === 'GET' && !override) return args;

  let slug;
  let several = false;
  if (/^repositories$/i.test(parts[0])) {
    try {
      slug = JSON.parse(
        world.api([`repositories/${encodeURIComponent(parts[1])}`])
      ).full_name.toLowerCase();
    } catch {
      throw new Refusal('The repository of this merge cannot be read.');
    }
  } else {
    const here = /[{:]/.test(`${parts[1]}${parts[2]}`) ? currentRepo(world) : {};
    several = !!here.several;
    const [owner, name] = (here.repo || '/').split('/');
    slug =
      `${/^(\{owner\}|:owner)$/.test(parts[1]) ? owner : parts[1]}/${/^(\{repo\}|:repo)$/.test(parts[2]) ? name : parts[2]}`.toLowerCase();
  }
  const repo = world.repos.find(slug);
  if (!repo && !dots) return args;
  if (flags.some((f) => f.name === 'help' && !isOff(f.value))) return args;
  if (repo?.broken) throw new Refusal(repo.broken, repo);
  if (several)
    throw new Refusal(
      `This folder has several GitHub remotes. Write repos/${repo.name}/… in full.`,
      repo
    );
  if (dots) throw new Refusal('An address with . or .. in it is not clear.', repo);
  if (!merge)
    throw new Refusal(
      'This merges a branch without a pull request, so no checked commit can be tied to it. Use gh pr merge.',
      repo
    );
  if (
    unclear ||
    override ||
    method !== 'PUT' ||
    words.length !== 2 ||
    !/^\d+$/.test(merge[1]) ||
    flags.some((f) => f.name === 'input')
  ) {
    throw new Refusal(
      `This form of a merge is not clear. Write: gh api -X PUT repos/${repo.name}/pulls/<number>/merge -f merge_method=squash`,
      repo
    );
  }
  const sha = checked(world, repo, merge[1]);
  const fields = flags.filter(
    (f) => /^(raw-)?field$/.test(f.name) && /^\s*sha\s*(\[|=|$)/.test(f.value)
  );
  if (fields.some((f) => f.value.toLowerCase() !== `sha=${sha}`))
    throw new Refusal(
      `sha= names another commit than the head ${sha.slice(0, 12)}.`,
      repo,
      merge[1]
    );
  return fields.length ? args : insert(args, words[0].at + 1, '-f', `sha=${sha}`);
}

/** `gh m 5` with `m: pr merge` in the settings of gh. A shell alias (!…) starts gh again, and so this guard. */
function expandAlias(args, list) {
  const aliases = list
    .split('\n')
    .map((line) => /^\s*(?:"([^"]+)"|'([^']+)'|([^:"']+)):\s*(.*)$/.exec(line))
    .filter(Boolean)
    .map((m) => ({
      words: (m[1] ?? m[2] ?? m[3]).trim().split(/\s+/),
      to: m[4].trim().replace(/^(['"])(.*)\1$/, '$2')
    }))
    .sort((a, b) => b.words.length - a.words.length);
  // gh finds its command behind options too (`gh -R x m 5`) and then keeps those options.
  for (const known of [MERGE_FLAGS, API_FLAGS]) {
    const typed = readFlags(args, known).words;
    const found = aliases.find((alias) => alias.words.every((word, i) => typed[i]?.text === word));
    if (!found) continue;
    if (found.to.startsWith('!')) return args;
    const taken = found.words.map((_, i) => typed[i].at);
    return aliasWords(
      found.to,
      args.filter((_, i) => !taken.includes(i))
    );
  }
  return args;
}

function aliasWords(to, rest) {
  const used = new Set();
  const words = (to.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((word) =>
    word.replace(/"([^"]*)"|'([^']*)'/g, '$1$2').replace(/\$(\d+)/g, (all, n) => {
      used.add(n - 1);
      return rest[n - 1] ?? all;
    })
  );
  return [...words, ...rest.filter((_, i) => !used.has(i))];
}

/** The arguments the real gh gets: `given` itself when nothing changes. Throws a Refusal for a merge that may not happen. */
function guard(given, world) {
  if (world.repos.none) return given;
  const aliases = world.aliases();
  let args = given;
  // An alias may name another alias; the bound stops one that names itself.
  for (let i = 0; i < 10; i++) args = expandAlias(args, aliases);
  // Options may stand before the command (`gh --repo=x pr merge 5`), so the command is found as gh finds it.
  const asMerge = readFlags(args, MERGE_FLAGS).words.map((word) => word.text);
  let next = args;
  if (asMerge[0] === 'pr' && asMerge[1] === 'merge') next = guardPrMerge(args, world);
  else if (readFlags(args, API_FLAGS).words[0]?.text === 'api') next = guardApi(args, world);
  return next === args ? given : next;
}

/** What leads to a green status and a merge. gx land and gx batch merge by themselves: then nothing is left to do. */
function wayOut({ repo, pr }, world) {
  if (repo.gate && !/^\s*gx (land|batch)\b/.test(repo.gate))
    return [
      `Run first:  ${repo.gate}`,
      `Then:  gh pr merge ${pr ?? '<number>'} --repo ${repo.name} --squash`
    ];
  if (repo.gate) return [`Run:  ${repo.gate}`, 'It writes the status and merges by itself.'];
  const setting = (key) => world.git(['config', '--get', `guardex.${key}`]).trim();
  // The settings of this folder count only for its own repository.
  const own = currentRepo(world).repo === repo.name.toLowerCase();
  if (own && setting('landStatus'))
    return [
      'Run in the worktree of its branch:  gx land',
      'It writes the status and merges by itself.'
    ];
  return [
    `After its review give it the label ${(own && setting('batchLabel')) || 'gx-ready'}, then run in a clone of ${repo.name}:  gx batch --only ${pr ?? '<number>'}`,
    'It writes the status and merges by itself.'
  ];
}

function refusalText(refusal, world) {
  const { message, repo, pr } = refusal;
  const name = repo?.name;
  const lines = [`NOT MERGED. ${message}`];
  if (repo?.broken)
    lines.push(
      'Until that file is repaired nothing that may be a merge goes on.  gx merge-guard status'
    );
  else if (name)
    lines.push(
      `Nothing is merged into ${name} without a green ${repo.context} on exactly the commit that is merged.`,
      ...wayOut(refusal, world)
    );
  else
    lines.push(
      'In the chosen repositories nothing is merged without a green status. Run the gate command:  gx merge-guard status'
    );
  lines.push('The owner can always merge on github.com. Going around this guard is not allowed.');
  return lines.map((line) => `[gh-guard] ${line}`).join('\n');
}

/**
 * For gh-guard.sh. Ends with 0: go on, with the arguments in <folder>/args (each ended by NUL) and the input in
 * <folder>/stdin when they are there; REFUSED: no. Every other end: not decided. Without a folder nothing can be changed.
 */
function guardMain([real, folder, ...args]) {
  const run = (bin, list) =>
    spawnSync(bin, list, {
      argv0: bin === real ? 'gh' : undefined,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
      env: { ...process.env, GH_FORCE_TTY: '', CLICOLOR_FORCE: '', GH_PROMPT_DISABLED: '1' }
    });
  const answer = (list) => {
    const done = run(real, list);
    if (done.status === 0) return done.stdout;
    throw new Error(
      (done.stderr || done.error?.message || 'no answer').trim().split('\n')[0].slice(0, 200)
    );
  };
  const api = (list) => answer(['api', '--hostname', 'github.com', ...list]);
  let stdin = null;
  const world = {
    env: process.env,
    repos: chosenRepos(readSettings),
    api,
    aliases: () => run(real, ['alias', 'list']).stdout ?? '',
    git: (list) => run('git', list).stdout ?? '',
    prOf: (selector, repo) =>
      answer([
        'pr',
        'view',
        ...(repo ? ['--repo', repo] : []),
        '--json',
        'number',
        '--jq',
        '.number',
        ...(selector ? ['--', selector] : [])
      ]).trim(),
    owners: (ids) =>
      JSON.parse(
        api([
          'graphql',
          '-f',
          'query=query($ids:[ID!]!){nodes(ids:$ids){...on PullRequest{repository{nameWithOwner}}...on Repository{nameWithOwner}}}',
          ...ids.flatMap((id) => ['-f', `ids[]=${id}`])
        ])
      ).data.nodes.map((node) => node?.repository?.nameWithOwner ?? node?.nameWithOwner),
    read(file) {
      if (file !== '-') {
        const found = fs.statSync(file, { throwIfNoEntry: false });
        if (!found) return { text: '' }; // gh itself says that it is missing
        if (found.isFile()) return { text: fs.readFileSync(file, 'utf8') };
      }
      if (stdin !== null) throw new Refusal('Two inputs that can be read only once.');
      stdin = fs.readFileSync(file === '-' ? 0 : file);
      return { text: stdin.toString('utf8'), buffered: true };
    }
  };
  try {
    const next = guard(args, world);
    if (next === args && stdin === null) return;
    if (!folder) throw new Error('there is no temporary folder');
    if (stdin !== null) fs.writeFileSync(path.join(folder, 'stdin'), stdin);
    fs.writeFileSync(path.join(folder, 'args'), next.map((arg) => `${arg}\0`).join(''));
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.error(refusalText(error, world));
    process.exitCode = REFUSED;
  }
}

module.exports = { Refusal, SLUG, chosenRepos, guard, readSettings, refusalText, settingsFile };

if (require.main === module) guardMain(process.argv.slice(2));
