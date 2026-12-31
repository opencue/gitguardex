'use strict';

// gx merge-guard: puts gh-guard.sh in the place of the `gh` in PATH and keeps the settings that decide.js reads.
//   <dir>/gh                        the guard
//   <dir>/gh-real                   the real gh (with --dir on a folder without a gh: a link to it)
//   <dir>/.gx-merge-guard/<stamp>/  decide.js and proof.js. The stamp is version and content, and gh names it: so an
//                                   update becomes active in one step, with the rename of gh
//   <dir>/.gx-merge-guard/added     install put a gh where none was, so remove takes it away again

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { contextOf } = require('../land/proof');
const { SLUG, readSettings, settingsFile } = require('./decide');

const USAGE = `Usage: gx merge-guard <command>
  install [--dir <folder earlier in PATH>] [--replace]
  check | remove [--dir <folder>]
  status [--json]
  add <owner/name> [--status <name>] [--gate <command>]
  drop <owner/name>
gx land and gx batch write the status, or a script of the repository; without one of them every merge is refused.`;
const HOME = '.gx-merge-guard';

const say = (text) => console.log(`gh-guard: ${text}`);

function attempt(action) {
  try {
    return action();
  } catch {
    return undefined;
  }
}

const isProgram = (file) =>
  !!attempt(() => {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  });
const exists = (file) => !!fs.lstatSync(file, { throwIfNoEntry: false });
const sameDir = (a, b) => attempt(() => fs.realpathSync(a) === fs.realpathSync(b)) ?? false;

const pathDirs = () =>
  (process.env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((dir) => path.resolve(dir));
const firstGh = () => pathDirs().find((dir) => isProgram(path.join(dir, 'gh')));

/** What stands there: { kind: 'ours', stamp } | { kind: 'foreign' } | { kind: 'real' } | { kind: 'none' }. */
function look(file) {
  if (!isProgram(file)) return { kind: 'none' };
  const buffer = Buffer.alloc(4096);
  const fd = fs.openSync(file, 'r');
  const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
  fs.closeSync(fd);
  const lines = buffer.toString('latin1', 0, size).split('\n').slice(0, 5);
  const stamp = /^# gx-merge-guard: (\S+)$/.exec(lines[1] ?? '')?.[1];
  if (stamp) return { kind: 'ours', stamp };
  return { kind: lines.some((line) => line.includes('gh-guard:')) ? 'foreign' : 'real' };
}

const sameBytes = (a, b) => attempt(() => fs.readFileSync(a).equals(fs.readFileSync(b))) ?? false;

/** An update brings a binary. Whatever else stands there may be a wrapper that needs gh-real. */
function isBinary(file) {
  const start = fs.readFileSync(file).subarray(0, 4096);
  return start.includes(0) && start.toString('latin1', 0, 2) !== '#!';
}

/** Throws when gh-real may be the only copy of a program: then nothing may take its place or delete it. */
function assertSpare(gh, real, home) {
  if (!exists(real)) return;
  if (!exists(home))
    throw new Error(
      `${real} was not put there by this guard. Nothing changed. Look at what it is and whether ${gh} calls it; under another name it is not in the way.`
    );
  if (isProgram(gh) && !isBinary(gh) && !sameBytes(gh, real))
    throw new Error(
      `${gh} was replaced by a script after the install, and ${real} may be the only real gh. Nothing changed. Look at ${gh}: if it calls gh-real, keep both; if not, move the one you do not need out of ${path.dirname(gh)}.`
    );
}

/** The gh-real of an added guard is only a link; a program there belongs to somebody. */
function assertLink(real) {
  if (exists(real) && !fs.lstatSync(real).isSymbolicLink())
    throw new Error(
      `${real} is a program of its own, not the link this guard made. Nothing changed. Look at what it is and move it elsewhere.`
    );
}

/** The guard of this package: its stamp, the text of gh, and the files of the helper. */
function edition() {
  const read = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8');
  const shell = read('gh-guard.sh');
  const files = {
    'merge-guard/decide.js': read('decide.js'),
    'land/proof.js': read('../land/proof.js')
  };
  const hash = crypto
    .createHash('sha256')
    .update(JSON.stringify([shell, files]))
    .digest('hex');
  const { version } = require('../../package.json');
  const stamp = `${version}-${hash.slice(0, 12)}`;
  return { stamp, shell: shell.replaceAll('@STAMP@', stamp), files };
}

/** Makes `file` in one step: whoever looks sees the old one or the new one. */
function place(file, make) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    make(tmp);
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
const placeText = (file, text, mode = 0o644) =>
  place(file, (tmp) => {
    fs.writeFileSync(tmp, text);
    fs.chmodSync(tmp, mode);
  });

/** One at a time: an install between the steps of a remove would lose the real gh. */
function locked(file, action) {
  const take = () => fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
  try {
    take();
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const pid = Number(attempt(() => fs.readFileSync(file, 'utf8')));
    let gone = false;
    try {
      if (pid) process.kill(pid, 0);
    } catch (problem) {
      gone = problem.code === 'ESRCH';
    }
    if (!gone) throw new Error(`another gx merge-guard is at work (${file}). Nothing changed.`);
    fs.rmSync(file, { force: true });
    take();
  }
  try {
    return action();
  } finally {
    fs.rmSync(file, { force: true });
  }
}

function changing(dir, action) {
  try {
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    throw new Error(
      `you cannot write to ${dir}, where gh lies. Nothing changed. Choose a folder of your own that comes earlier in PATH:  gx merge-guard install --dir <folder>`
    );
  }
  return locked(path.join(dir, `${HOME}.lock`), action);
}

/** Where a new guard takes its real gh from. A second guard never goes on top of another. */
function realBehind(gh, replace) {
  const { kind } = look(gh);
  if (kind === 'real') return gh;
  if (kind === 'ours')
    throw new Error(`the guard already stands at ${gh}. Remove it first. Nothing changed.`);
  if (!replace)
    throw new Error(
      `another guard already stands at ${gh}. Nothing changed. --replace puts this one in its place and keeps its real gh.`
    );
  const real = path.join(path.dirname(gh), 'gh-real');
  if (look(real).kind !== 'real')
    throw new Error(`the real gh of the guard at ${gh} is not at ${real}. Nothing changed.`);
  return real;
}

function install({ dir: wanted, replace }) {
  const first = firstGh();
  if (!first) throw new Error('there is no gh in PATH. Nothing changed.');
  const dir = wanted ? path.resolve(wanted) : first;
  const gh = path.join(dir, 'gh');
  const real = path.join(dir, 'gh-real');
  const home = path.join(dir, HOME);
  if (wanted) {
    const dirs = pathDirs();
    const at = dirs.findIndex((one) => sameDir(one, dir));
    if (at < 0 || at > dirs.indexOf(first))
      throw new Error(`${dir} does not come before ${first} in PATH. Nothing changed.`);
  }
  changing(dir, () => {
    const now = look(gh);
    if (now.kind === 'none' && exists(gh)) throw new Error(`${gh} is no program. Nothing changed.`);
    const { stamp, shell, files } = edition();
    let source = null;
    if (now.kind === 'ours') {
      if (look(real).kind !== 'real')
        throw new Error(`the real gh (${real}) is missing. Put it back there first.`);
    } else source = realBehind(now.kind === 'none' ? path.join(first, 'gh') : gh, replace);
    if (now.kind === 'real') assertSpare(gh, real, home);
    if (now.kind === 'none') {
      assertSpare(gh, real, home);
      assertLink(real);
    }

    fs.mkdirSync(home, { recursive: true });
    // A package.json further up may say that .js files are modules.
    placeText(path.join(home, 'package.json'), '{ "type": "commonjs" }\n');
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(home, stamp, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      placeText(file, text);
    }
    place(path.join(home, 'node'), (tmp) => fs.symlinkSync(process.execPath, tmp));
    if (now.kind === 'none') placeText(path.join(home, 'added'), '');
    else if (now.kind !== 'ours') fs.rmSync(path.join(home, 'added'), { force: true });
    if (source && source !== real) {
      if (now.kind === 'real' && exists(real))
        say('gh has been updated since: the new one is kept as gh-real.');
      place(real, (tmp) => {
        if (now.kind === 'none') fs.symlinkSync(source, tmp);
        else if (fs.lstatSync(source).isSymbolicLink())
          fs.symlinkSync(fs.readlinkSync(source), tmp);
        else {
          fs.copyFileSync(source, tmp);
          fs.chmodSync(tmp, fs.statSync(source).mode);
        }
      });
    }
    // Last, and as one step: there is a working gh at every moment.
    placeText(gh, shell, 0o755);
    for (const old of fs.readdirSync(home, { withFileTypes: true }))
      if (old.isDirectory() && old.name !== stamp)
        fs.rmSync(path.join(home, old.name), { recursive: true, force: true });
  });
  say(`installed: ${gh} is guarded, the real one is ${real}.`);
  if (!Object.keys(attempt(readSettings)?.repos ?? { unread: 1 }).length)
    say('no repository is chosen yet:  gx merge-guard add <owner/name>');
}

/** The folder of our guard, or of what an update of gh has left of it. */
const guardDir = (wanted) =>
  (wanted ? [path.resolve(wanted)] : pathDirs()).find(
    (dir) => look(path.join(dir, 'gh')).kind === 'ours' || exists(path.join(dir, HOME))
  );

/** { active, message, path?, stamp? } */
function inspect(wanted) {
  const no = (message, more) => ({ active: false, message, ...more });
  const first = firstGh();
  const dir = guardDir(wanted);
  if (!dir) {
    const foreign = first && look(path.join(first, 'gh')).kind === 'foreign';
    return no(
      foreign ? `NOT active: another guard stands at ${first}/gh.` : 'NOT active: not installed.'
    );
  }
  const gh = path.join(dir, 'gh');
  const now = look(gh);
  if (now.kind === 'foreign') return no(`NOT active: another guard has replaced it at ${gh}.`);
  if (now.kind !== 'ours')
    return no('NOT active: an update of gh has replaced it. Run gx merge-guard install again.');
  const more = { path: gh, stamp: now.stamp };
  const { stamp, files } = edition();
  const home = path.join(dir, HOME);
  const whole = Object.entries(files).every(([name, text]) => {
    const found = attempt(() => fs.readFileSync(path.join(home, now.stamp, name), 'utf8'));
    return now.stamp === stamp ? found === text : found !== undefined;
  });
  if (!whole || look(path.join(dir, 'gh-real')).kind !== 'real')
    return no('NOT complete: gh-real or the helper is missing. Run gx merge-guard install.', more);
  if (
    !isProgram(path.join(home, 'node')) &&
    !pathDirs().some((d) => isProgram(path.join(d, 'node')))
  )
    return no('NOT complete: node is missing. Run gx merge-guard install.', more);
  if (!first || !sameDir(first, dir))
    return no(`NOT active here: PATH finds ${first ? `${first}/gh` : 'no gh'} before ${gh}.`, more);
  try {
    readSettings();
  } catch (error) {
    return no(
      `NOT in order: ${settingsFile()} cannot be read (${error.message}). Until it is repaired every merge is refused.`,
      more
    );
  }
  const version = spawnSync(path.join(dir, 'gh-real'), ['--version'], {
    argv0: 'gh',
    encoding: 'utf8'
  });
  const old =
    now.stamp === stamp
      ? ''
      : `\ngh-guard: it is another version (${now.stamp}) than the one of this package (${stamp}). gx merge-guard install brings it up to date.`;
  const before = String(version.stdout || 'gh').split('\n')[0];
  return {
    active: true,
    message: `active at ${gh}, before ${before}${old}`,
    current: !old,
    ...more
  };
}

function remove({ dir: wanted }) {
  const dir = guardDir(wanted);
  if (!dir) return say('not installed: nothing to remove.');
  const gh = path.join(dir, 'gh');
  const real = path.join(dir, 'gh-real');
  const home = path.join(dir, HOME);
  changing(dir, () => {
    const { kind } = look(gh);
    const added = exists(path.join(home, 'added'));
    if (kind === 'foreign')
      throw new Error(`another guard has replaced this one at ${gh}. Nothing changed.`);
    if (kind === 'none' && exists(gh)) throw new Error(`${gh} is no program. Nothing changed.`);
    if (added) assertLink(real);
    if (kind === 'real') assertSpare(gh, real, home);
    if (added && kind !== 'real') {
      // PATH finds the real one in its own folder again.
      fs.rmSync(gh, { force: true });
      fs.rmSync(real, { force: true });
    } else if (kind === 'real') {
      // An update has already put a newer gh there, so the one kept is the older one.
      fs.rmSync(real, { force: true });
    } else {
      if (look(real).kind !== 'real')
        throw new Error(`the real gh (${real}) is missing. Nothing changed.`);
      fs.renameSync(real, gh);
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  say('removed: gh is the real one again.');
}

function changeSettings(change) {
  const file = settingsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  locked(`${file}.lock`, () => {
    let settings;
    try {
      settings = readSettings();
    } catch (error) {
      throw new Error(
        `${file} cannot be read (${error.message}). Repair it first. Nothing changed.`
      );
    }
    change(settings.repos);
    // Through a link: the file may lie in a folder of settings that is kept elsewhere.
    const target = exists(file) ? fs.realpathSync(file) : file;
    placeText(target, `${JSON.stringify(settings, null, 2)}\n`);
  });
}

const nameIn = (repos, slug) =>
  Object.keys(repos).find((name) => name.toLowerCase() === slug.toLowerCase());

function add({ slug, status, gate }) {
  changeSettings((repos) => {
    const name = nameIn(repos, slug) ?? slug;
    const entry = { ...repos[name] };
    entry.context = contextOf(status ?? entry.context);
    if (gate !== undefined) entry.gate = gate;
    repos[name] = entry;
    say(`${name}: a merge needs a green ${entry.context} on its newest commit.`);
    say(
      'gx land and gx batch write that status, or a script of the repository; without one of them every merge is refused.'
    );
  });
  if (!inspect().active) say('the guard itself is not active yet:  gx merge-guard install');
}

function drop({ slug }) {
  changeSettings((repos) => {
    const name = nameIn(repos, slug);
    if (!name) throw new Error(`${slug} is not chosen. Nothing changed.`);
    delete repos[name];
    say(`${name} is no longer guarded.`);
  });
}

function status({ json }) {
  const guard = inspect();
  let repos = {};
  let error = null;
  try {
    repos = readSettings().repos;
  } catch (problem) {
    error = problem.message;
  }
  if (json)
    return console.log(JSON.stringify({ guard, settings: settingsFile(), error, repos }, null, 2));
  say(guard.message);
  if (error) return say(`${settingsFile()}: ${error}`);
  for (const [name, entry] of Object.entries(repos))
    say(`${name}  ${contextOf(entry.context)}${entry.gate ? `  (${entry.gate})` : ''}`);
  if (!Object.keys(repos).length) say('no repository is chosen.');
}

function check({ dir }) {
  const { active, message } = inspect(dir);
  say(message);
  if (!active) process.exitCode = 1;
}

const COMMANDS = {
  install: { run: install, flags: { '--dir': 'dir', '--replace': true } },
  check: { run: check, flags: { '--dir': 'dir' } },
  remove: { run: remove, flags: { '--dir': 'dir' } },
  status: { run: status, flags: { '--json': true } },
  add: { run: add, slug: true, flags: { '--status': 'status', '--gate': 'gate' } },
  drop: { run: drop, slug: true, flags: {} }
};

function parseArgs([name, ...rest]) {
  const command = Object.hasOwn(COMMANDS, name ?? '') ? COMMANDS[name] : null;
  if (!command) throw new Error(USAGE);
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    const flag = Object.hasOwn(command.flags, arg) ? command.flags[arg] : null;
    if (flag === true) options[arg.slice(2)] = true;
    else if (flag) {
      const value = rest[++i];
      if (!value?.trim() || value.startsWith('--'))
        throw new Error(`${arg} needs a value\n${USAGE}`);
      options[flag] = value;
    } else if (command.slug && !options.slug && SLUG.test(arg)) options.slug = arg;
    else throw new Error(`gx merge-guard ${name}: ${arg} is not understood\n${USAGE}`);
  }
  if (command.slug && !options.slug) throw new Error(`<owner/name> is missing\n${USAGE}`);
  return { run: command.run, options };
}

function mergeGuard(args) {
  if (['help', '--help', '-h'].includes(args[0])) return console.log(USAGE);
  const { run, options } = parseArgs(args);
  if (process.platform === 'win32') throw new Error('gx merge-guard needs bash: not on Windows.');
  run(options);
}

module.exports = { mergeGuard, parseArgs };
