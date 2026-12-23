// "Did you mean ...? Run: gx ..." for a call that failed. One place, called by
// runFromBin; it only prints, it never runs anything.
//
// No list of commands or flags lives here. Candidates are read from what already
// parses them: the dispatcher source, the handler it routes to, the functions on
// the error's stack, CLI_COMMAND_HELP, and the shell/python asset that failed.

const fs = require('node:fs');
const path = require('node:path');
const { PACKAGE_SCRIPT_ASSETS, CLI_COMMAND_HELP, SHORT_TOOL_NAME } = require('../context');
const { closest, commandNames } = require('./dispatch');

const SECRET_NAME =
  /token|secret|passw|api[-_]?key|authorization|credential|cookie|^-*(key|auth)$/i;
const SECRET_VALUE =
  /^(gh[pousr]_|github_pat_|sk-|xox[a-z]-|AKIA|Bearer\s)|authorization:|:\/\/(?!git@)[^/\s@]+@/i;

function quote(value) {
  if (/^[\w@%+=:,./*-]+$/.test(value) && !value.includes('*')) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function redact(args) {
  return args.map((arg, index) => {
    const pair = /^([^=\s]+)=(.*)$/s.exec(arg);
    if (pair && SECRET_NAME.test(pair[1])) return `${pair[1]}=***`;
    const previous = String(args[index - 1] || '');
    const isValue =
      /^-[^=]*$/.test(previous) && SECRET_NAME.test(previous) && arg !== '' && !arg.startsWith('-');
    if (isValue || SECRET_VALUE.test(pair ? pair[2] : arg) || SECRET_VALUE.test(arg)) return '***';
    return arg;
  });
}

function commandLine(args) {
  return [SHORT_TOOL_NAME, ...redact(args).map(quote)].join(' ');
}

function matches(text, pattern) {
  return Array.from(String(text).matchAll(pattern), (match) => match[1]);
}

function readIfPresent(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

// The top-level block around every package frame of the stack (the parsers that
// were running when the error was thrown).
function stackSources(error) {
  const sources = [];
  const srcRoot = path.resolve(__dirname, '..') + path.sep;
  for (const frame of String(error?.stack || '').split('\n')) {
    const found = /\(?((?:\/|[A-Za-z]:)[^():]*\.js):(\d+):\d+\)?$/.exec(
      frame.trim().replace(/^at /, '')
    );
    if (!found || !found[1].startsWith(srcRoot) || found[1] === path.join(__dirname, 'main.js'))
      continue;
    const lines = readIfPresent(found[1]).split('\n');
    const boundary = /^(async )?function |^const \w+ = |^module\.exports/;
    let start = Number(found[2]) - 1;
    while (start > 0 && !boundary.test(lines[start])) start -= 1;
    let end = Number(found[2]);
    while (end < lines.length && !boundary.test(lines[end])) end += 1;
    sources.push(lines.slice(start, end).join('\n'));
  }
  return sources;
}

function handlerSource(dispatcher, command) {
  const route = new RegExp(`command === '${command}'\\)[^;]*?require\\('([^']+)'\\)\\.(\\w+)\\(`);
  const found = route.exec(dispatcher);
  if (!found) return '';
  try {
    return String(require(found[1])[found[2]]);
  } catch {
    return '';
  }
}

function candidatesFor(command, error, dispatcher) {
  const message = String(error?.message || '');
  const sources = [handlerSource(dispatcher, command), ...stackSources(error)];
  const failedAsset = /^(\w+) command failed/.exec(message)?.[1];
  const assetKey = command === 'locks' ? 'lockTool' : failedAsset;
  const asset = Object.hasOwn(PACKAGE_SCRIPT_ASSETS, assetKey || '')
    ? readIfPresent(PACKAGE_SCRIPT_ASSETS[assetKey])
    : '';
  if (assetKey === 'branchFinish') {
    // gx consumes these itself, so the script does not list them.
    sources.push(String(require('./shared/gate-flags').applyGateFlagAt));
    sources.push(String(require('./commands/branch').splitGateReviewFlags));
  }
  const code = sources.join('\n');
  const help = Object.hasOwn(CLI_COMMAND_HELP, command)
    ? CLI_COMMAND_HELP[command].flags || []
    : [];
  const flags = new Set([
    ...matches(code, /['"](--[a-z][\w-]*)=?['"]/g),
    ...help.map(([flag]) => flag.split(/[ =]/)[0]),
    ...matches(asset, /add_argument\(\s*'(--[\w-]+)'/g),
    ...matches(asset, /^\s*((?:-[\w-]+(?:=\*)?\|)*--[\w-]+(?:=\*)?(?:\|-[\w-]+(?:=\*)?)*)\)/gm)
      .flatMap((label) => label.split('|'))
      .map((label) => label.replace(/=\*$/, ''))
  ]);
  const listed = /<([\w-]+(?:\|[\w-]+)+)>/.exec(message)?.[1];
  const subcommands = new Set([
    ...matches(code, /(?:\bsub|[sS]ubcommand) [!=]== '([a-z][\w-]*)'/g),
    // `['a', 'b'].includes(options.subcommand)`
    ...matches(code, /\[([^[\]]+)\]\.includes\((?:options\.)?sub(?:command)?\)/g).flatMap((list) =>
      matches(list, /'([a-z][\w-]*)'/g)
    ),
    ...(listed ? listed.split('|') : []),
    ...matches(asset, /add_parser\(\s*'([\w-]+)'/g)
  ]);
  return { flags: [...flags], subcommands: [...subcommands] };
}

// Outside a repository: name the direct subfolder(s) that are one.
function repositoryHint(argv, cwd) {
  let targetAt = argv.findIndex((arg) => arg.startsWith('--target='));
  const prefix = targetAt >= 0 ? '--target=' : '';
  if (!prefix) targetAt = argv.findIndex((arg) => arg === '--target' || arg === '-t') + 1 || -1;
  const base = argv[targetAt]?.slice(prefix.length) || '.';
  let entries;
  try {
    entries = fs.readdirSync(path.resolve(cwd, base), { withFileTypes: true });
  } catch {
    return null;
  }
  const repos = entries
    .filter(
      (entry) => entry.isDirectory() && fs.existsSync(path.resolve(cwd, base, entry.name, '.git'))
    )
    .map((entry) => (base === '.' ? entry.name : path.join(base, entry.name)))
    .sort();
  if (repos.length === 0) return null;
  if (repos.length > 1) {
    const more = repos.length > 5 ? ', ...' : '';
    return `Git repositories here: ${repos.slice(0, 5).map(quote).join(', ')}${more}. Run gx from inside one.`;
  }
  const [repo] = repos;
  if (targetAt >= 0) {
    const fixed = argv.slice();
    fixed[targetAt] = `${prefix}${repo}`;
    return `The only git repository there is ${quote(repo)}. Run: ${commandLine(fixed)}`;
  }
  const folder = repo.startsWith('-') ? `./${repo}` : repo;
  return `The only git repository here is ${quote(repo)}. Run: cd ${quote(folder)} && ${commandLine(argv)}`;
}

/**
 * One line to print under a failed call, or null when nothing is certain enough.
 *
 * @param {{ argv: string[], error?: Error, exitCode?: number, dispatcher: string, cwd?: string }} call
 */
function suggestFix({ argv, error, exitCode, dispatcher, cwd = process.cwd() }) {
  if (!argv.length) return null;
  const message = String(error?.message || '');
  if (/not inside a git repository|needs a git repository/.test(message)) {
    return repositoryHint(argv, cwd);
  }

  const fixed = argv.slice();
  const changed = [];
  const replace = (index, value, shown = value) => {
    fixed[index] = value;
    changed.push(`'${shown}'`);
  };

  const commands = commandNames(dispatcher);
  let command = argv[0];
  if (!commands.includes(command)) {
    const suggestion = message.startsWith('Unknown command:') && closest(command, commands);
    if (!suggestion) return null;
    command = suggestion;
    replace(0, suggestion);
  }

  const { flags, subcommands } = candidatesFor(command, error, dispatcher);
  const typed = argv[1];
  const aboutSubcommand =
    !error ||
    /subcommand|^Usage: .*<[\w-]+\||^lockTool command failed|^Unknown hook/i.test(message);
  if (
    aboutSubcommand &&
    typed &&
    !typed.startsWith('-') &&
    subcommands.length &&
    !subcommands.includes(typed)
  ) {
    const suggestion = closest(typed, subcommands);
    if (suggestion) replace(1, suggestion);
    else if (/^Unknown .*subcommand/.test(message))
      return `Valid subcommands: ${subcommands.filter((name) => name !== 'help').join(', ')}.`;
  }

  const aboutFlag =
    /Unknown [^:]*(option|argument)[^:]*:/.test(message) ||
    /^\w+ command failed/.test(message) ||
    exitCode === 2 ||
    exitCode === 64;
  if (aboutFlag) {
    const end = argv.indexOf('--');
    for (let index = 1; index < (end < 0 ? argv.length : end); index += 1) {
      const [, name, value = ''] = /^(--[^=]+)(=.*)?$/s.exec(argv[index]) || [];
      if (!name || flags.includes(name)) continue;
      const suggestion = closest(name, flags);
      if (suggestion) replace(index, `${suggestion}${value}`, suggestion);
    }
  }

  if (!changed.length) return null;
  const question = message.includes('Did you mean')
    ? ''
    : `Did you mean ${changed.join(' and ')}? `;
  return `${question}Run: ${commandLine(fixed)}`;
}

module.exports = { suggestFix, redact };
