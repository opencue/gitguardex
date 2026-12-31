'use strict';

// Seed: works for one fixed repository. The commit that finishes this file makes the repository and the status name settings.
const REPO = 'owner/repo'
const CONTEXT = 'gx/gate'
const SHA = /^[0-9a-f]{40}$/
function gateOf(sha) {
  for (let page = 1; page <= 10; page++) {
    const list = api(`repos/${REPO}/commits/${sha}/statuses?per_page=100&page=${page}`)
    const found = list.find((status) => status.context === CONTEXT)
    if (found) return found
    if (list.length < 100) return null
  }
  throw new Error('too many statuses')
}

// ── Guard ─────────────────────────────────────────────────────────────────────

class Refusal extends Error { constructor(why, pr) { super(why); this.pr = pr } }
const isOff = (value) => /^(0|f|F|false|FALSE|False)$/.test(value)

const MERGE_FLAGS = {
  value: { b: 'body', F: 'body-file', t: 'subject', A: 'author-email', R: 'repo', 'match-head-commit': 1 },
  bool: { d: 'delete-branch', m: 'merge', r: 'rebase', s: 'squash', h: 'help', admin: 1, auto: 1, 'disable-auto': 1 },
}
const API_FLAGS = {
  value: { F: 'field', f: 'raw-field', H: 'header', q: 'jq', X: 'method', p: 'preview', t: 'template', cache: 1, hostname: 1, input: 1 },
  bool: { i: 'include', h: 'help', paginate: 1, silent: 1, slurp: 1, verbose: 1 },
}
const longs = (map) => new Set(Object.entries(map).map(([short, long]) => (long === 1 ? short : long)))

/** Reads arguments as gh does: { words: [{text, at}], flags: [{name, value, at, glued}], unclear }. */
function readFlags(args, known) {
  const valued = longs(known.value), plain = longs(known.bool)
  const out = { words: [], flags: [], unclear: null }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') { for (i++; i < args.length; i++) out.words.push({ text: args[i], at: i }); break }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const name = eq < 0 ? arg.slice(2) : arg.slice(2, eq)
      if (valued.has(name)) out.flags.push(eq < 0 ? { name, value: args[i + 1] ?? '', at: ++i, prefix: '' } : { name, value: arg.slice(eq + 1), at: i, prefix: arg.slice(0, eq + 1) })
      else if (plain.has(name)) out.flags.push({ name, value: eq < 0 ? 'true' : arg.slice(eq + 1), at: i })
      else out.unclear ??= arg.slice(0, 40)
    } else if (/^-./.test(arg)) {
      for (let j = 1; j < arg.length; j++) {
        const letter = arg[j]
        if (typeof known.value[letter] === 'string') {
          const rest = arg.slice(j + 1)
          if (rest) { const eq = rest[0] === '=' ? 1 : 0; out.flags.push({ name: known.value[letter], value: rest.slice(eq), at: i, prefix: arg.slice(0, j + 1 + eq) }) }
          else out.flags.push({ name: known.value[letter], value: args[i + 1] ?? '', at: ++i, prefix: '' })
          break
        }
        if (typeof known.bool[letter] !== 'string') { out.unclear ??= arg.slice(0, 40); break }
        if (arg[j + 1] === '=') { out.flags.push({ name: known.bool[letter], value: arg.slice(j + 2), at: i }); break }
        out.flags.push({ name: known.bool[letter], value: 'true', at: i })
      }
    } else out.words.push({ text: arg, at: i })
  }
  return out
}

/** OWNER/REPO in lower case, from every way to write a repository; null when it is none. */
function repoName(text) {
  const parts = text.trim().replace(/[?#].*$/, '').replace(/\/+$/, '').replace(/\.git$/i, '').split(/[/:]+/)
  return parts.length >= 2 && parts.at(-1) && parts.at(-2) ? parts.slice(-2).join('/').toLowerCase() : null
}

/** The repository gh takes without -R: GH_REPO, else the remotes of the folder. 'unclear' when ours is one of several. */
function currentRepo(world) {
  if (world.env.GH_REPO) return repoName(world.env.GH_REPO)
  const remotes = world.git(['config', '--get-regexp', '^remote\\..*\\.(url|gh-resolved)$'])
  const names = new Set()
  for (const line of remotes.split('\n')) {
    const [, remote, key, value] = /^remote\.(.*)\.(url|gh-resolved) (.*)$/.exec(line) ?? []
    if (!key) continue
    if (key === 'url') names.add(repoName(value))
    else if (value !== 'base') return repoName(value)
    else return repoName(world.git(['config', '--get', `remote.${remote}.url`]))
  }
  if (!names.has(REPO)) return [...names][0] ?? null
  return names.size === 1 ? REPO : 'unclear'
}

function checked(world, number) {
  let pr, gate
  try { pr = world.api(`repos/${REPO}/pulls/${number}`); gate = world.gate(pr.head.sha) }
  catch (error) { throw new Refusal(`The gate status of #${number} cannot be read (${error.message}). Without it nothing is merged.`) }
  const sha = pr.head.sha
  if (!SHA.test(sha ?? '')) throw new Refusal('GitHub gave no head commit.')
  if (!gate) throw new Refusal(`#${number}: there is no gate result for its newest commit ${sha.slice(0, 12)}. A green gate of an older commit does not count.`, number)
  if (gate.state !== 'success') throw new Refusal(`#${number}: ${CONTEXT} is "${gate.state}" on ${sha.slice(0, 12)}${gate.description ? ` (${String(gate.description).replace(/[^\p{L}\p{N} .,:()/_-]/gu, ' ').slice(0, 140)})` : ''}.`, number)
  return sha
}

function guardPrMerge(args, world) {
  const { words, flags, unclear } = readFlags(args, MERGE_FLAGS)
  const on = (name) => { const last = flags.filter((f) => f.name === name).at(-1); return !!last && !isOff(last.value) }
  const selector = words[2]?.text
  const url = selector && /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)/i.exec(selector)
  const flagRepo = flags.filter((f) => f.name === 'repo').at(-1)?.value
  const repo = url ? url[1].toLowerCase() : flagRepo ? repoName(flagRepo) : currentRepo(world)
  // An unknown option may have taken a word away, so the repository is not certain either: ours when it is named anywhere.
  if (repo !== REPO && repo !== 'unclear' && !(unclear && args.some((arg) => arg.toLowerCase().includes(REPO)))) return args
  if (on('help')) return args
  if (repo === 'unclear') throw new Refusal(`This folder has several GitHub remotes. Name the repository: --repo ${REPO}`)
  if (unclear) throw new Refusal(`The option ${unclear} is not known to the guard.`)
  if (words.length > 3) throw new Refusal('More than one pull request in one command.')
  if (on('disable-auto') && !on('auto')) return args
  if (on('auto')) throw new Refusal('--auto would merge a later commit that nobody checked.')

  let number = url?.[2] ?? /^#?(\d+)$/.exec(selector ?? '')?.[1]
  if (!number) {
    try { number = String(world.prOf(selector, flagRepo)) } catch (error) { throw new Refusal(`The pull request cannot be found (${error.message}).`) }
    if (!/^\d+$/.test(number)) throw new Refusal('The pull request cannot be found.')
  }
  const sha = checked(world, number)
  const given = flags.filter((f) => f.name === 'match-head-commit')
  if (given.some((f) => f.value.toLowerCase() !== sha)) throw new Refusal(`--match-head-commit names another commit than the head ${sha.slice(0, 12)}.`, number)
  return given.length ? args : args.toSpliced(words[1].at + 1, 0, '--match-head-commit', sha)
}

const GRAPHQL_MERGE = /\b(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch)\b/
/** The names in a query, without its texts and comments: a comment that talks about a merge is no merge. */
const bare = (query) => query.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|#[^\n]*/g, ' ')

function guardGraphql(args, flags, world) {
  const sources = []
  let next = args
  const read = (flag, path, keep) => {
    const { text, buffered } = world.read(path)
    if (buffered) next = next.with(flag.at, flag.prefix + keep + '-') // what could be read only once goes on through stdin
    return text
  }
  for (const flag of flags) {
    if (flag.name === 'input') {
      const text = read(flag, flag.value, '')
      try { const body = JSON.parse(text); sources.push(...[body].flat().map((one) => ({ query: String(one?.query ?? ''), all: text }))) } catch { sources.push({ query: text, all: text }) }
    } else if (flag.name === 'field' || flag.name === 'raw-field') {
      const [key, ...rest] = flag.value.split('='); const value = rest.join('=')
      const text = flag.name === 'field' && value.startsWith('@') ? read(flag, value.slice(1), `${key}=@`) : value
      sources.push({ query: key.trim() === 'query' ? text : '', all: text })
    }
  }
  if (!sources.some((source) => GRAPHQL_MERGE.test(bare(source.query)))) return next
  const ids = [...new Set(sources.flatMap((source) => source.all.match(/\b(?:PR_|R_|MDEx|MDEw)[\w=-]+/g) ?? []))]
  let owners = []
  try {
    if (ids.length) owners = world.owners(ids)
  } catch { /* unclear */ }
  if (ids.length && owners.length === ids.length && owners.every((name) => name && name.toLowerCase() !== REPO)) return next
  throw new Refusal('A merge through GraphQL cannot be tied to a checked commit here. Use gh pr merge.')
}

function guardApi(args, world) {
  const { words, flags, unclear } = readFlags(args, API_FLAGS)
  let path = words[1]?.text ?? ''
  const absolute = /^https?:\/\/([^/]+)/i.exec(path)
  const hosts = [flags.filter((f) => f.name === 'hostname').at(-1)?.value, absolute?.[1]].filter(Boolean)
  if (hosts.some((host) => !/^(api\.|www\.)?github\.com(:443)?$/i.test(host))) return args
  path = path.replace(/^https?:\/\/[^/]+/i, '').replace(/[?#].*$/, '')
  for (let i = 0; i < 3 && path.includes('%'); i++) try { path = decodeURIComponent(path) } catch { break }
  path = path.replace(/[?#].*$/, '').replace(/\/{2,}/g, '/').replace(/^\/|\/$/g, '')
  if (/^graphql$/i.test(path)) return guardGraphql(args, flags, world)

  const parts = path.split('/')
  const tail = parts.slice(/^repositories$/i.test(parts[0]) ? 2 : 3).join('/')
  const merge = /^pulls\/([^/]+)\/merge$/i.exec(tail)
  if (!merge && !/^merges$/i.test(tail) && !(parts.includes('..') && /merges?$/i.test(path))) return args
  const method = flags.filter((f) => f.name === 'method').at(-1)?.value.toUpperCase()
    ?? (flags.some((f) => ['field', 'raw-field', 'input'].includes(f.name)) ? 'POST' : 'GET')
  const override = flags.some((f) => f.name === 'header' && /method-override/i.test(f.value))
  if (method === 'GET' && !override) return args

  let repo
  if (/^repositories$/i.test(parts[0])) {
    try { repo = world.api(`repositories/${encodeURIComponent(parts[1])}`).full_name.toLowerCase() } catch { throw new Refusal('The repository of this merge cannot be read.') }
  } else {
    const here = /[{:]/.test(parts[1] + parts[2]) ? currentRepo(world) : ''
    if (here === 'unclear') repo = REPO
    else {
      const [owner, name] = (here || '/').split('/')
      repo = `${/^(\{owner\}|:owner)$/.test(parts[1]) ? owner : parts[1]}/${/^(\{repo\}|:repo)$/.test(parts[2]) ? name : parts[2]}`.toLowerCase()
    }
  }
  if (repo !== REPO && !parts.includes('..')) return args
  if (flags.some((f) => f.name === 'help' && !isOff(f.value))) return args
  if (!merge) throw new Refusal('This merges a branch without a pull request, so no checked commit can be tied to it. Use gh pr merge.')
  if (unclear || override || method !== 'PUT' || words.length !== 2 || !/^\d+$/.test(merge[1]) || flags.some((f) => f.name === 'input')) {
    throw new Refusal(`This form of a merge is not clear. Write: gh api -X PUT repos/${REPO}/pulls/<number>/merge -f merge_method=squash`)
  }
  const sha = checked(world, merge[1])
  const fields = flags.filter((f) => /^(raw-)?field$/.test(f.name) && /^\s*sha\s*(\[|=|$)/.test(f.value))
  if (fields.some((f) => f.value.toLowerCase() !== `sha=${sha}`)) throw new Refusal(`sha= names another commit than the head ${sha.slice(0, 12)}.`, merge[1])
  return fields.length ? args : args.toSpliced(words[0].at + 1, 0, '-f', `sha=${sha}`)
}

/** `gh m 5` with `m: pr merge` in the settings of gh. A shell alias (!…) starts gh again, and so this guard. */
function expandAlias(args, list) {
  const aliases = list.split('\n').map((line) => /^\s*(?:"([^"]+)"|'([^']+)'|([^:"']+)):\s*(.*)$/.exec(line)).filter(Boolean)
    .map((m) => ({ words: (m[1] ?? m[2] ?? m[3]).trim().split(/\s+/), to: m[4].trim().replace(/^(['"])(.*)\1$/, '$2') })).sort((a, b) => b.words.length - a.words.length)
  const found = aliases.find((alias) => alias.words.every((word, i) => args[i] === word))
  if (!found || found.to.startsWith('!')) return args
  const rest = args.slice(found.words.length), used = new Set()
  const words = (found.to.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((word) => word.replace(/"([^"]*)"|'([^']*)'/g, '$1$2')
    .replace(/\$(\d+)/g, (all, n) => { used.add(n - 1); return rest[n - 1] ?? all }))
  return [...words, ...rest.filter((_, i) => !used.has(i))]
}

/** The arguments the real gh gets. Throws a Refusal for a merge that may not happen. */
function guard(given, world) {
  const aliases = world.aliases()
  let args = given
  // An alias may name another alias; the bound stops one that names itself.
  for (let i = 0; i < 10; i++) args = expandAlias(args, aliases)
  // Options may stand before the command (`gh --repo=x pr merge 5`), so the command is found as gh finds it.
  const asMerge = readFlags(args, MERGE_FLAGS).words.map((word) => word.text)
  if (asMerge[0] === 'pr' && asMerge[1] === 'merge') return guardPrMerge(args, world)
  if (readFlags(args, API_FLAGS).words[0]?.text === 'api') return guardApi(args, world)
  return given
}

/** For gh-guard.sh: writes the arguments (each ended by NUL) and, when stdin had to be read, its content. 0 go on, 1 refused. */
function guardMain([real, folder, ...args]) {
  ghBin = real
  let stdin = null
  const world = {
    env: process.env, api, gate: gateOf,
    aliases: () => run(real, ['alias', 'list']).stdout ?? '',
    git: (a) => run('git', a).stdout ?? '',
    prOf(selector, repo) {
      const done = run(real, ['pr', 'view', ...(repo ? ['--repo', repo] : []), '--json', 'number', '--jq', '.number', ...(selector ? ['--', selector] : [])])
      if (done.status !== 0) throw new Error((done.stderr || 'no answer').trim().split('\n')[0].slice(0, 200))
      return done.stdout.trim()
    },
    owners: (ids) => api('graphql', ['-f', 'query=query($ids:[ID!]!){nodes(ids:$ids){...on PullRequest{repository{nameWithOwner}}...on Repository{nameWithOwner}}}', ...ids.flatMap((id) => ['-f', `ids[]=${id}`])])
      .data.nodes.map((node) => node?.repository?.nameWithOwner ?? node?.nameWithOwner),
    read(path) {
      if (path !== '-') {
        let file; try { file = statSync(path) } catch { return { text: '' } } // gh itself says that it is missing
        if (file.isFile()) return { text: readFileSync(path, 'utf8') }
      }
      if (stdin !== null) throw new Refusal('Two inputs that can be read only once.')
      stdin = readFileSync(path === '-' ? 0 : path)
      return { text: stdin.toString('utf8'), buffered: true }
    },
  }
  try {
    const next = guard(args, world)
    writeFileSync(join(folder, 'args'), next.map((arg) => `${arg}\0`).join(''))
    if (stdin !== null) writeFileSync(join(folder, 'stdin'), stdin)
  } catch (error) {
    if (!(error instanceof Refusal)) throw error
    console.error(`[gh-guard] NOT MERGED. ${error.message}
[gh-guard] Nothing reaches main of ${REPO} without a green gate on exactly the commit that is merged.
[gh-guard] Run on the branch, with origin/main merged and pushed:  ${GATE}
[gh-guard] Then:  gh pr merge ${error.pr ?? '<number>'} --repo ${REPO} --squash
[gh-guard] The owner can always merge on github.com. Do not go around this guard: docs/merge-guard.md`)
    if (error.pr) try { describe(error.pr) } catch (problem) { console.error(`[gh-guard] The text of the pull request could not be updated: ${problem.message}`) }
    process.exitCode = 1
  }
}
