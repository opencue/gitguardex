#!/usr/bin/env node
//
// Thin dispatcher for the `gx` CLI. Every subcommand handler lives in
// src/cli/commands/<verb>.js; shared scaffolding/sandbox helpers live in
// src/cli/shared/. The dispatcher only:
//   - routes argv to the right handler module
//   - applies typo/deprecation/suggestion normalization
//   - implements the no-args default flow (cockpit + status + auto-doctor)
//
// All handler bodies were extracted verbatim during the v7.0.43 refactor.

const {
  cp,
  path,
  packageJson,
  TOOL_NAME,
  SHORT_TOOL_NAME,
  DEPRECATED_COMMAND_ALIASES,
  CLI_COMMAND_HELP
} = require('../context');
const { usage, startTransientSpinner, commandHelpLines, commandCatalogJson } = require('../output');
const {
  maybeSuggestCommand,
  normalizeCommandOrThrow,
  warnDeprecatedAlias,
  extractFlag,
  commandNames
} = require('./dispatch');
const {
  isInteractiveTerminal,
  legacyDefaultStatusEnabled,
  defaultCockpitDisabled,
  parseBooleanLike
} = require('./shared/repo-env');
const { resolveRepoRoot } = require('../git');

// Subcommand modules are required lazily inside each dispatch branch so
// `node bin/multiagent-safety.js --version` (and any other cheap command)
// does not pay the cost of loading all 20+ handlers up front.

// `gx` (no args) — auto-doctor wiring. Reused only by the default flow.
function autoDoctorEnabledForCurrentSession() {
  const explicit = parseBooleanLike(process.env.GUARDEX_AUTO_DOCTOR);
  if (explicit != null) {
    return explicit;
  }
  return isInteractiveTerminal();
}

function shouldAutoRunDoctorFromStatus(statusPayload) {
  const repo = statusPayload?.repo || {};
  return Boolean(
    autoDoctorEnabledForCurrentSession() &&
      repo.inGitRepo &&
      repo.guardexEnabled !== false &&
      repo.serviceStatus === 'degraded' &&
      repo.scan &&
      Number(repo.scan.findings || 0) > 0
  );
}

function runCliSubprocessWithSpinner(args, options = {}) {
  return new Promise((resolve, reject) => {
    const spinner = options.spinnerMessage
      ? startTransientSpinner(options.spinnerMessage, {
          prefix: options.spinnerPrefix || `[${TOOL_NAME}]`
        })
      : { stop() {} };
    const child = cp.spawn(process.execPath, [path.resolve(__filename), ...args], {
      cwd: options.cwd || process.cwd(),
      env: {
        ...process.env,
        GUARDEX_AUTO_DOCTOR: '0'
      },
      stdio: ['inherit', 'pipe', 'pipe']
    });

    const stopSpinner = () => spinner.stop();
    child.stdout.on('data', (chunk) => {
      stopSpinner();
      process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stopSpinner();
      process.stderr.write(chunk);
    });
    child.on('error', (error) => {
      stopSpinner();
      reject(error);
    });
    child.on('close', (code) => {
      stopSpinner();
      resolve(typeof code === 'number' ? code : 1);
    });
  });
}

async function maybeAutoRunDoctorFromDefaultStatus(statusPayload) {
  if (!shouldAutoRunDoctorFromStatus(statusPayload)) {
    return false;
  }

  const target = statusPayload?.repo?.target || process.cwd();
  console.log(
    `[${TOOL_NAME}] Auto-repair: repo safety is degraded. Running '${SHORT_TOOL_NAME} doctor --current' now.`
  );
  process.exitCode = await runCliSubprocessWithSpinner(
    ['doctor', '--target', target, '--current'],
    {
      cwd: target,
      spinnerPrefix: `[${TOOL_NAME}] Auto-repair:`,
      spinnerMessage: 'preparing doctor workspace'
    }
  );
  return true;
}

// ---------------------------------------------------------------------------
// `--help` must never fail.
//
// Measured before this: of the 24 catalogued commands, 16 answered `--help`
// with "[gitguardex] Unknown option: --help" and exit 1. A human shrugs and
// opens the README; a caller driving the CLI reads exit 1 as "that command
// does not work" and has no other way to discover the flags.
//
// Two layers, and the split between them is what keeps this from rotting:
//
//   1. hasRenderableHelp() — fires ONLY for a command CLI_COMMAND_HELP has
//      written help for. Anything else (budget, ci-init, watch, mcp, an
//      unknown name) is left to the command itself.
//   2. printHelpForRejectedHelpFlag() — fires only AFTER a command threw,
//      converting its own "Unknown option: --help" into help. Because it
//      runs on failure, it can never shadow help a command prints
//      successfully, whether or not anybody remembered to list that command.
//
// The first cut gated layer 1 on a hand-written COMMANDS_WITH_NATIVE_HELP
// set built from the catalogue. The dispatcher handles more commands than the
// catalogue lists, so `gx budget --help` lost its own 17-line help (seven
// flags, gone) and printed a 4-line stub instead. The gate is derived from
// the table now: no list to keep in sync, and a command nobody wrote an entry
// for keeps whatever it already did.

const HELP_FLAGS = new Set(['--help', '-h']);

// Layer 1's gate: is there real help to render for this command? A
// `nativeHelp: true` entry means "the command owns its help" and renders
// nothing, so it is not renderable here either.
function hasRenderableHelp(command) {
  // Object.hasOwn, not a bare lookup: CLI_COMMAND_HELP is a plain object, so
  // `CLI_COMMAND_HELP['constructor']` is Object.prototype.constructor — truthy,
  // with no `nativeHelp` — and `gx help constructor` answered
  // "USAGE: gx constructor [options]" with exit 0. Same false positive as an
  // unknown command name, reached through the prototype.
  if (!Object.hasOwn(CLI_COMMAND_HELP, command)) return false;
  const entry = CLI_COMMAND_HELP[command];
  return Boolean(entry) && entry.nativeHelp !== true;
}

// True when a help flag is being asked of the command ITSELF rather than of
// one of its subcommands. `gx worktree --help` and
// `gx doctor --target /tmp --help` qualify; `gx worktree retry-cleanup
// --help` does not — that one belongs to the subcommand.
//
// Every command here dispatches as `const [subcommand, ...rest] = rawArgs`,
// so a subcommand can only be the FIRST token. Scanning further would
// misread a flag's value: in `--target /tmp --help`, `/tmp` looks positional
// but is not a subcommand.
function helpFlagIsTopLevel(rest) {
  if (!rest.length) return false;
  if (!String(rest[0]).startsWith('-')) return false;
  const separator = rest.indexOf('--');
  return (separator === -1 ? rest : rest.slice(0, separator)).some((arg) => HELP_FLAGS.has(arg));
}

function printCommandHelp(command) {
  console.log(commandHelpLines(command).join('\n'));
}

// Layer 2. Only rewrites a failure that is unmistakably "you asked me for
// help": a help flag in argv AND a rejection naming it, or a bare usage
// string. Any other error still fails with its own message.
//
// The exit code follows what was actually wrong:
//   - the command only choked on the help flag        -> 0, this was a help request
//   - a help flag was the first thing asked for       -> 0, same
//   - a positional before it was ALSO rejected        -> 1, the call was invalid
// So `gx mcp --help` succeeds while `gx worktree badsubcommand --help` still
// fails — printing the help either way, but never calling an invalid
// invocation a success.
function printHelpForRejectedHelpFlag(argv, error) {
  if (!argv.length) return false;
  const [rawCommand, ...rest] = argv;
  if (!rest.some((arg) => HELP_FLAGS.has(arg))) return false;
  const message = String((error && error.message) || '');
  const rejectedHelp = /Unknown [^:]*:\s*(--help|-h)\s*$/.test(message);
  const bareUsage = /^Usage:/.test(message);
  if (!rejectedHelp && !bareUsage) return false;
  let command;
  try {
    command = normalizeCommandOrThrow(rawCommand);
  } catch {
    return false;
  }
  // A deprecated alias routes to another command, so its help lives there.
  // `gx help init` has already printed the deprecation hint by now.
  const alias = DEPRECATED_COMMAND_ALIASES.get(command);
  const helpCommand = alias && alias.target ? alias.target : command;

  const invalidArguments = bareUsage && !helpFlagIsTopLevel(rest);
  if (bareUsage) {
    // The command's own usage string is more specific than the registry
    // entry, so lead with it.
    console.log(message);
    console.log('');
  }
  printCommandHelp(helpCommand);
  if (invalidArguments) {
    process.exitCode = 1;
  }
  return true;
}

// `gx help <command>` is the shape a caller reaches for first, so make it
// exactly `gx <command> --help`. Normalising argv in one place means the two
// spellings can never drift, and a command with native help still gets to
// print its own.
//
// Layer 2 must normalise with the SAME function: it runs in runFromBin, where
// process.argv is still the un-rewritten `['help', 'init']`, and it looks for
// a help flag in the arguments. Reading raw argv there made `gx help init`
// fall through to a bare "Unknown option: --help".
function normalizeHelpArgv(argv) {
  if (
    argv.length > 1 &&
    (argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') &&
    !String(argv[1]).startsWith('-')
  ) {
    return [argv[1], '--help', ...argv.slice(2)];
  }
  return argv;
}

async function main() {
  const args = normalizeHelpArgv(process.argv.slice(2));

  if (args.length === 0) {
    if (isInteractiveTerminal() && !legacyDefaultStatusEnabled() && !defaultCockpitDisabled()) {
      // Lazy-require: cockpit pulls ~32 modules; load only when actually rendering it.
      const cockpitModule = require('../cockpit');
      cockpitModule.openDefaultCockpit({
        resolveRepoRoot,
        toolName: TOOL_NAME
      });
      process.exitCode = 0;
      return;
    }
    const toolchainModule = require('../toolchain');
    toolchainModule.maybeSelfUpdateBeforeStatus();
    toolchainModule.maybeOpenSpecUpdateBeforeStatus();
    const statusPayload = require('./commands/status').status([]);
    await maybeAutoRunDoctorFromDefaultStatus(statusPayload);
    return;
  }

  const [rawCommand, ...rest] = args;
  const command = normalizeCommandOrThrow(rawCommand);

  if (command === '--help' || command === '-h' || command === 'help') {
    // One call, machine-readable: every group, command, subcommand and the
    // flags worth naming. Saves an agent 24 `--help` round-trips.
    if (rest.includes('--json')) {
      console.log(JSON.stringify(commandCatalogJson(), null, 2));
      return;
    }
    usage();
    return;
  }

  // Layer 1 (see the note above hasRenderableHelp).
  if (helpFlagIsTopLevel(rest) && hasRenderableHelp(command)) {
    printCommandHelp(command);
    return;
  }

  if (command === '--version' || command === '-v' || command === 'version') {
    require('../toolchain').maybeSelfUpdateBeforeStatus();
    console.log(packageJson.version);
    return;
  }

  // Deprecated direct aliases — route to new surface and warn once.
  if (DEPRECATED_COMMAND_ALIASES.has(command)) {
    warnDeprecatedAlias(command);
    if (command === 'init') return require('./commands/setup').setup(rest);
    if (command === 'install') return require('./commands/bootstrap').install(rest);
    if (command === 'fix') return require('./commands/bootstrap').fix(rest);
    if (command === 'scan') return require('./commands/bootstrap').scan(rest);
    if (command === 'copy-prompt') return require('./commands/prompt').copyPrompt();
    if (command === 'copy-commands') return require('./commands/prompt').copyCommands();
    if (command === 'print-agents-snippet')
      return require('./commands/prompt').printAgentsSnippet();
    if (command === 'review') return require('./commands/review').review(rest);
  }

  if (command === 'status') {
    const { found: strict, remaining } = extractFlag(rest, '--strict');
    if (strict && extractFlag(remaining, '--watch').found) {
      throw new Error('gx status --watch cannot be combined with --strict');
    }
    if (strict) return require('./commands/bootstrap').scan(remaining);
    return require('./commands/status').status(remaining);
  }

  if (command === 'setup') {
    const installOnly = extractFlag(rest, '--install-only', '--only-install');
    if (installOnly.found) return require('./commands/bootstrap').install(installOnly.remaining);
    const repairOnly = extractFlag(installOnly.remaining, '--repair', '--fix-only');
    if (repairOnly.found) return require('./commands/bootstrap').fix(repairOnly.remaining);
    return require('./commands/setup').setup(repairOnly.remaining);
  }

  if (command === 'onboard' || command === 'welcome')
    return require('./commands/onboard').onboard(rest);
  if (command === 'prompt') return require('./commands/prompt').prompt(rest);
  if (command === 'pr-review') return require('./commands/review').prReview(rest);
  if (command === 'pr') return require('./commands/pr').pr(rest);
  if (command === 'claude') return require('./commands/claude').claude(rest);
  if (command === 'codex') return require('./commands/codex').codex(rest);
  if (command === 'doctor') return require('./commands/doctor').doctor(rest);
  if (command === 'context') return require('./commands/context').agentContext(rest);
  if (command === 'usage') return require('./commands/usage').usage(rest);
  if (command === 'branch') return require('./commands/branch').branch(rest);
  if (command === 'switch') return require('./commands/worktree-navigation').switchWorktree(rest);
  if (command === 'shell-init') return require('./commands/worktree-navigation').shellInit(rest);
  if (command === 'update') return require('../toolchain').update(rest);
  if (command === 'pivot') return require('./commands/branch').pivot(rest);
  if (command === 'ship') {
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--cloud') return require('../land').land(rest);
      if (['--title', '--body-file', '--base', '--commit-message', '--branch'].includes(rest[i])) i++;
      else if (!['--autofix', '--dry-run', '--draft'].includes(rest[i])) break;
    }
    return require('./commands/branch').ship(rest);
  }
  if (command === 'jobs' || command === 'dashboard') {
    if (rest.some((flag) => !['--json', '--local'].includes(flag))) throw new Error('Use --json or --local');
    return require('../land').land(['--jobs', ...rest, ...(command === 'dashboard' ? ['--live'] : [])]);
  }
  if (command === 'land') return require('../land').land(rest);
  if (command === 'batch') return require('../land/batch').batch(rest);
  if (command === 'ready') return require('../ready').ready(rest);
  if (command === 'merge-guard') return require('../merge-guard').mergeGuard(rest);
  if (command === 'overlap') return require('../overlap').overlap(rest);
  if (command === 'locks') return require('./commands/branch').locks(rest);
  if (command === 'worktree') return require('./commands/branch').worktree(rest);
  if (command === 'hook') return require('./commands/misc').hook(rest);
  if (command === 'migrate') return require('./commands/misc').migrate(rest);
  if (command === 'install-agent-skills')
    return require('./commands/misc').installAgentSkills(rest);
  if (command === 'internal') return require('./commands/misc').internal(rest);
  if (command === 'agents') return require('./commands/agents').agents(rest);
  if (command === 'mcp') return require('./commands/mcp').mcp(rest);
  if (command === 'cockpit') return require('./commands/misc').cockpit(rest);
  if (command === 'merge') return require('./commands/finish').merge(rest);
  if (command === 'finish') return require('./commands/finish').finish(rest);
  if (command === 'report') return require('./commands/report').report(rest);
  if (command === 'protect') return require('./commands/misc').protect(rest);
  if (command === 'sync') return require('./commands/finish').sync(rest);
  if (command === 'submodule') return require('./commands/misc').submodule(rest);
  if (command === 'cleanup') return require('./commands/finish').cleanup(rest);
  if (command === 'release') return require('./commands/release').release(rest);
  if (command === 'watch') return require('./commands/watch').watch(rest);
  if (command === 'budget') return require('../budget').runBudgetCommand(rest);
  if (command === 'mem-doctor') return require('../heavy').memDoctor(rest);
  if (command === 'queue') return require('../heavy').queue(rest);
  if (command === 'run-heavy') return require('../heavy').runHeavy(rest);
  if (command === 'ci-init') return require('../ci-init').runCiInitCommand(rest);
  if (command === 'speckit') return require('../speckit').runSpeckitCommand(rest);

  const suggestion = maybeSuggestCommand(command, commandNames(main));
  if (suggestion) {
    throw new Error(`Unknown command: ${command}. Did you mean '${suggestion}'?`);
  }
  throw new Error(`Unknown command: ${command}`);
}

// "Run: gx ..." under a failed call. A hint must never change the outcome, so
// anything that goes wrong while building it is dropped.
function printSuggestedFix(error) {
  try {
    const hint = require('./suggest').suggestFix({
      argv: normalizeHelpArgv(process.argv.slice(2)),
      error,
      exitCode: process.exitCode,
      dispatcher: String(main)
    });
    if (hint) console.error(`[${TOOL_NAME}] ${hint}`);
  } catch {
    // The error above already says what failed.
  }
}

async function runFromBin() {
  try {
    await main();
    // Some commands report a bad call themselves and only set the exit code.
    if (process.exitCode) printSuggestedFix();
  } catch (error) {
    if (printHelpForRejectedHelpFlag(normalizeHelpArgv(process.argv.slice(2)), error)) {
      return;
    }
    // A rejected argument that carries a secret must not be echoed back.
    const { redact } = require('./suggest');
    const typed = process.argv.slice(2);
    const masked = redact(typed);
    const message = typed.reduce((text, arg, index) => {
      if (masked[index] === arg) return text;
      // An error may name only the value of `--token=value`.
      const value = /^-[^=\s]+=(.+)$/s.exec(arg)?.[1];
      const cleaned = text.split(arg).join(masked[index]);
      return value ? cleaned.split(value).join('***') : cleaned;
    }, String(error.message));
    console.error(`[${TOOL_NAME}] ${message}`);
    printSuggestedFix(error);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  void runFromBin();
}

module.exports = {
  main,
  runFromBin,
  normalizeHelpArgv,
  hasRenderableHelp,
  helpFlagIsTopLevel,
  printHelpForRejectedHelpFlag
};
