const {
  path,
  DEFAULT_SHADOW_CLEANUP_IDLE_MINUTES,
  TARGETED_FORCEABLE_MANAGED_PATHS,
  envFlagIsTruthy,
} = require('../context');
const { DEFAULT_NESTED_REPO_MAX_DEPTH } = require('../git');
const { applyGateFlagAt, enableSmartReview } = require('./shared/gate-flags');

function requireValue(rawArgs, index, flagName) {
  const value = rawArgs[index + 1];
  if (!value || value.startsWith('-')) {
    throw new Error(`${flagName} requires a value`);
  }
  return value;
}

function normalizeManagedForcePath(rawPath) {
  if (typeof rawPath !== 'string') {
    return null;
  }
  const normalized = path.posix.normalize(rawPath.replace(/\\/g, '/'));
  if (!normalized || normalized === '.' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    return null;
  }
  return normalized.startsWith('./') ? normalized.slice(2) : normalized;
}

function collectForceManagedPaths(rawArgs, startIndex) {
  const forceManagedPaths = [];
  let nextIndex = startIndex;

  while (nextIndex + 1 < rawArgs.length) {
    const candidate = rawArgs[nextIndex + 1];
    if (!candidate || candidate.startsWith('-')) {
      break;
    }
    const normalized = normalizeManagedForcePath(candidate);
    if (!normalized || !TARGETED_FORCEABLE_MANAGED_PATHS.has(normalized)) {
      throw new Error(`Unknown managed path after --force: ${candidate}`);
    }
    forceManagedPaths.push(normalized);
    nextIndex += 1;
  }

  return { forceManagedPaths, nextIndex };
}

function parseCommonArgs(rawArgs, defaults) {
  const options = { ...defaults };
  const supportsForce = Object.prototype.hasOwnProperty.call(options, 'force');
  if (supportsForce && !Array.isArray(options.forceManagedPaths)) {
    options.forceManagedPaths = [];
  }

  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg === '--target' || arg === '-t') {
      options.target = requireValue(rawArgs, index, '--target');
      index += 1;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--skip-agents') {
      options.skipAgents = true;
      continue;
    }
    if (arg === '--skip-package-json') {
      options.skipPackageJson = true;
      continue;
    }
    if (arg === '--force') {
      if (!supportsForce) {
        throw new Error(`Unknown option: ${arg}`);
      }
      options.force = true;
      const parsed = collectForceManagedPaths(rawArgs, index);
      if (parsed.forceManagedPaths.length > 0) {
        options.forceManagedPaths = Array.from(
          new Set([...(options.forceManagedPaths || []), ...parsed.forceManagedPaths]),
        );
      }
      index = parsed.nextIndex;
      continue;
    }
    if (arg === '--keep-stale-locks') {
      options.dropStaleLocks = false;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--yes-global-install') {
      options.yesGlobalInstall = true;
      continue;
    }
    if (arg === '--no-global-install') {
      options.noGlobalInstall = true;
      continue;
    }
    if (arg === '--no-gitignore') {
      options.skipGitignore = true;
      continue;
    }
    if (arg === '--allow-protected-base-write') {
      options.allowProtectedBaseWrite = true;
      continue;
    }
    if (arg === '--contract' || arg === '--full') {
      options.contract = true;
      continue;
    }
    if (arg === '--minimal' || arg === '--no-contract') {
      options.contract = false;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(options, 'waitForMerge') && arg === '--wait-for-merge') {
      options.waitForMerge = true;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(options, 'waitForMerge') && arg === '--no-wait-for-merge') {
      options.waitForMerge = false;
      continue;
    }

    throw new Error(`Unknown option: ${arg}`);
  }

  if (!options.target) {
    throw new Error('--target requires a path value');
  }

  return options;
}

function parseRepoTraversalArgs(rawArgs, defaults) {
  const traversalDefaults = {
    ...defaults,
    recursive: true,
    nestedMaxDepth: DEFAULT_NESTED_REPO_MAX_DEPTH,
    nestedSkipDirs: [],
    includeSubmodules: false,
  };
  const forwardedArgs = [];

  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg === '--no-recursive' || arg === '--no-nested' || arg === '--single-repo' || arg === '--current') {
      traversalDefaults.recursive = false;
      continue;
    }
    if (arg === '--recursive' || arg === '--nested') {
      traversalDefaults.recursive = true;
      continue;
    }
    if (arg === '--max-depth') {
      const raw = requireValue(rawArgs, index, '--max-depth');
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error('--max-depth requires a positive integer');
      }
      traversalDefaults.nestedMaxDepth = parsed;
      index += 1;
      continue;
    }
    if (arg === '--skip-nested') {
      const raw = requireValue(rawArgs, index, '--skip-nested');
      traversalDefaults.nestedSkipDirs.push(raw);
      index += 1;
      continue;
    }
    if (arg === '--include-submodules') {
      traversalDefaults.includeSubmodules = true;
      continue;
    }
    forwardedArgs.push(arg);
  }

  return parseCommonArgs(forwardedArgs, traversalDefaults);
}

function parseSetupArgs(rawArgs, defaults) {
  const setupDefaults = {
    ...defaults,
    parentWorkspaceView: false,
    speckit: true,
    speckitForce: false,
  };
  const forwardedArgs = [];

  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg === '--parent-workspace-view' || arg === '--vscode-worktree-view') {
      setupDefaults.parentWorkspaceView = true;
      continue;
    }
    if (arg === '--no-parent-workspace-view' || arg === '--no-vscode-worktree-view') {
      setupDefaults.parentWorkspaceView = false;
      continue;
    }
    if (arg === '--no-speckit' || arg === '--skip-speckit') {
      setupDefaults.speckit = false;
      continue;
    }
    if (arg === '--speckit') {
      setupDefaults.speckit = true;
      continue;
    }
    if (arg === '--speckit-force' || arg === '--reinstall-speckit') {
      setupDefaults.speckit = true;
      setupDefaults.speckitForce = true;
      continue;
    }
    forwardedArgs.push(arg);
  }

  return parseRepoTraversalArgs(forwardedArgs, setupDefaults);
}

function parseDoctorArgs(rawArgs) {
  const doctorDefaults = {
    target: process.cwd(),
    force: false,
    dropStaleLocks: true,
    skipAgents: false,
    skipPackageJson: false,
    skipGitignore: false,
    dryRun: false,
    json: false,
    allowProtectedBaseWrite: false,
    waitForMerge: true,
    verboseAutoFinish: false,
  };
  const forwardedArgs = [];

  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg === '--verbose-auto-finish') {
      doctorDefaults.verboseAutoFinish = true;
      continue;
    }
    if (arg === '--compact-auto-finish') {
      doctorDefaults.verboseAutoFinish = false;
      continue;
    }
    forwardedArgs.push(arg);
  }

  return parseRepoTraversalArgs(forwardedArgs, doctorDefaults);
}

function parseTargetFlag(rawArgs, defaultTarget = process.cwd()) {
  const remaining = [];
  let target = defaultTarget;

  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg === '--target') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--target requires a path value');
      }
      target = next;
      index += 1;
      continue;
    }
    remaining.push(arg);
  }

  return { target, args: remaining };
}

function parseReviewArgs(rawArgs) {
  const parsed = parseTargetFlag(rawArgs, process.cwd());
  const passthroughArgs = [...parsed.args];
  if (passthroughArgs[0] === 'start') {
    passthroughArgs.shift();
  }
  return {
    target: parsed.target,
    passthroughArgs,
  };
}

function parsePrReviewArgs(rawArgs) {
  const parsed = parseTargetFlag(rawArgs, process.cwd());
  const options = {
    target: parsed.target,
    pr: '',
    post: false,
    artifact: '',
    timeoutMs: 10 * 60 * 1000,
    // Apply the findings as commits on the current agent branch instead of only
    // reporting them. Off by default: this writes to the working tree.
    fix: false,
  };

  for (let index = 0; index < parsed.args.length; index += 1) {
    const arg = parsed.args[index];
    if (arg === '--pr-lens' || arg === '--no-pr-lens') {
      options.prLens = arg === '--pr-lens';
      continue;
    }
    if (arg === '--pr-lens-publish') {
      options.prLensPublish = requireValue(parsed.args, index, arg);
      index += 1;
      continue;
    }
    if (arg === '--provider') {
      const next = requireValue(parsed.args, index, '--provider');
      if (!['codex', 'claude'].includes(next)) {
        throw new Error(`Invalid --provider value: ${next} (expected codex|claude)`);
      }
      options.provider = next;
      index += 1;
      continue;
    }
    if (arg === '--pr') {
      options.pr = requireValue(parsed.args, index, '--pr');
      index += 1;
      continue;
    }
    if (arg === '--post') {
      options.post = true;
      continue;
    }
    if (arg === '--no-post') {
      options.post = false;
      continue;
    }
    if (arg === '--abide' || arg === '--no-abide') {
      options.abide = arg === '--abide';
      continue;
    }
    if (arg === '--agent-quiet') {
      options.agentQuiet = true;
      continue;
    }
    if (arg === '--fix') {
      options.fix = true;
      continue;
    }
    if (arg === '--no-fix') {
      options.fix = false;
      continue;
    }
    if (arg === '--artifact' || arg === '--output') {
      options.artifact = requireValue(parsed.args, index, arg);
      index += 1;
      continue;
    }
    if (arg === '--timeout-ms') {
      const raw = requireValue(parsed.args, index, '--timeout-ms');
      const parsedTimeout = Number.parseInt(raw, 10);
      if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) {
        throw new Error('--timeout-ms requires a positive integer');
      }
      options.timeoutMs = parsedTimeout;
      index += 1;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  if (!options.pr) {
    throw new Error('--pr requires a pull request number');
  }
  if (!/^\d+$/.test(String(options.pr))) {
    throw new Error(`--pr must be a pull request number (received: ${options.pr})`);
  }

  return options;
}

function parseAgentsArgs(rawArgs) {
  const parsed = parseTargetFlag(rawArgs, process.cwd());
  const [subcommandRaw = '', ...rest] = parsed.args;
  const subcommand = subcommandRaw || 'status';
  const options = {
    target: parsed.target,
    subcommand,
    task: '',
    agent: '',
    base: '',
    claims: [],
    count: 1,
    agentSelectionSpecs: [],
    panel: false,
    terminal: process.env.GUARDEX_AGENT_TERMINAL || 'kitty',
    dryRun: false,
    reviewIntervalSeconds: 30,
    cleanupIntervalSeconds: 60,
    cleanupOnly: false,
    idleMinutes: DEFAULT_SHADOW_CLEANUP_IDLE_MINUTES,
    staleAgeMinutes: 24 * 60,
    pid: null,
    branch: '',
    json: false,
    sessionId: '',
    finishArgs: [],
    metadata: {},
    activity: '',
    worktree: '',
    backend: '',
    waiting: false,
    done: false,
    print: false,
    message: '',
    sourceSessionId: '',
    ackMessageId: '',
  };
  let terminalProvided = false;

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (subcommand === 'finish') {
      if (arg === '--json') {
        options.json = true;
        continue;
      }
      if (arg === '--session') {
        const next = rest[index + 1];
        if (!next) {
          throw new Error('--session requires an agent session id');
        }
        options.sessionId = next;
        index += 1;
        continue;
      }
      if (arg === '--branch') {
        const next = rest[index + 1];
        if (!next) {
          throw new Error('--branch requires an agent branch name');
        }
        options.branch = next;
        index += 1;
        continue;
      }
      options.finishArgs.push(arg);
      if (
        ['--base', '--commit-message', '--mode'].includes(arg) &&
        rest[index + 1] &&
        !rest[index + 1].startsWith('-')
      ) {
        options.finishArgs.push(rest[index + 1]);
        index += 1;
      }
      continue;
    }
    if (arg === '--branch') {
      const next = rest[index + 1];
      if (!next) {
        throw new Error('--branch requires an agent branch name');
      }
      options.branch = next;
      index += 1;
      continue;
    }
    if (arg === '--session') {
      const next = rest[index + 1];
      if (!next) {
        throw new Error('--session requires an agent session id');
      }
      options.sessionId = next;
      index += 1;
      continue;
    }
    if (arg === '--from-session') {
      const next = rest[index + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--from-session requires an agent session id');
      }
      options.sourceSessionId = next;
      index += 1;
      continue;
    }
    if (arg === '--message' || arg === '--text') {
      const next = rest[index + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--message requires text');
      }
      options.message = next;
      index += 1;
      continue;
    }
    if (arg === '--merge-ready') {
      options.mergeReady = true;
      continue;
    }
    if (arg === '--pr' || arg === '--pr-summary') {
      const value = requireValue(rest, index, arg);
      if (arg === '--pr') {
        if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
          throw new Error('--pr requires a positive PR number');
        }
        options.pr = value;
      } else {
        options.prSummary = value;
      }
      index += 1;
      continue;
    }
    if (arg === '--ack') {
      const next = rest[index + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--ack requires a queued message id');
      }
      options.ackMessageId = next;
      index += 1;
      continue;
    }
    if (arg === '--receipt' || arg === '--retry-pr-summary') {
      const id = requireValue(rest, index, arg);
      if (!/^[a-zA-Z0-9_-]{8,128}$/.test(id)) throw new Error(`${arg} requires a handoff id`);
      options[arg === '--receipt' ? 'receiptId' : 'retryPrSummaryId'] = id;
      index += 1;
      continue;
    }
    if (arg === '--activity' || arg === '--status') {
      const next = rest[index + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--activity requires a state (working, waiting, done, idle)');
      }
      options.activity = next;
      index += 1;
      continue;
    }
    if (arg === '--dedupe-surface') {
      options.dedupeSurface = true;
      continue;
    }
    if (arg === '--worktree') {
      const next = rest[index + 1];
      if (!next) {
        throw new Error('--worktree requires a path');
      }
      options.worktree = next;
      index += 1;
      continue;
    }
    if (arg === '--backend') {
      const next = rest[index + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--backend requires auto, kitty, or tmux');
      }
      options.backend = next;
      index += 1;
      continue;
    }
    if (arg === '--waiting') {
      options.waiting = true;
      continue;
    }
    if (arg === '--done') {
      options.done = true;
      continue;
    }
    if (arg === '--print') {
      options.print = true;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--review-interval') {
      const next = rest[index + 1];
      if (!next) {
        throw new Error('--review-interval requires an integer seconds value');
      }
      const parsedValue = Number.parseInt(next, 10);
      if (!Number.isInteger(parsedValue) || parsedValue < 5) {
        throw new Error('--review-interval must be an integer >= 5 seconds');
      }
      options.reviewIntervalSeconds = parsedValue;
      index += 1;
      continue;
    }
    if (arg === '--cleanup-only') {
      options.cleanupOnly = true;
      continue;
    }
    if (arg === '--cleanup-interval') {
      const next = rest[index + 1];
      if (!next) {
        throw new Error('--cleanup-interval requires an integer seconds value');
      }
      const parsedValue = Number.parseInt(next, 10);
      if (!Number.isInteger(parsedValue) || parsedValue < 5) {
        throw new Error('--cleanup-interval must be an integer >= 5 seconds');
      }
      options.cleanupIntervalSeconds = parsedValue;
      index += 1;
      continue;
    }
    if (arg === '--idle-minutes') {
      const next = rest[index + 1];
      if (!next) {
        throw new Error('--idle-minutes requires an integer minutes value');
      }
      const parsedValue = Number.parseInt(next, 10);
      if (!Number.isInteger(parsedValue) || parsedValue < 1) {
        throw new Error('--idle-minutes must be an integer >= 1');
      }
      options.idleMinutes = parsedValue;
      index += 1;
      continue;
    }
    if (arg === '--older-than-minutes') {
      const next = rest[index + 1];
      if (!next) {
        throw new Error('--older-than-minutes requires an integer minutes value');
      }
      const parsedValue = Number.parseInt(next, 10);
      if (!Number.isInteger(parsedValue) || parsedValue < 1) {
        throw new Error('--older-than-minutes must be an integer >= 1');
      }
      options.staleAgeMinutes = parsedValue;
      index += 1;
      continue;
    }
    if (arg === '--pid') {
      const next = rest[index + 1];
      if (!next) {
        throw new Error('--pid requires a positive integer value');
      }
      const parsedValue = Number.parseInt(next, 10);
      if (!Number.isInteger(parsedValue) || parsedValue <= 0) {
        throw new Error('--pid must be a positive integer');
      }
      options.pid = parsedValue;
      index += 1;
      continue;
    }
    if (arg === '--agent') {
      const next = rest[index + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--agent requires an agent id');
      }
      options.agent = next;
      index += 1;
      continue;
    }
    if (arg === '--agents') {
      const next = rest[index + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--agents requires a comma-separated agent list');
      }
      options.agentSelectionSpecs.push(next);
      index += 1;
      continue;
    }
    if (arg === '--count') {
      const next = rest[index + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--count requires a positive integer');
      }
      const parsedValue = Number.parseInt(next, 10);
      if (!Number.isInteger(parsedValue) || parsedValue < 1) {
        throw new Error('--count requires a positive integer');
      }
      options.count = parsedValue;
      index += 1;
      continue;
    }
    if (arg === '--codex-count' || arg === '--codex-accounts') {
      const next = rest[index + 1];
      if (!next || next.startsWith('-')) {
        throw new Error(`${arg} requires a positive integer`);
      }
      const parsedValue = Number.parseInt(next, 10);
      if (!Number.isInteger(parsedValue) || parsedValue < 1) {
        throw new Error(`${arg} requires a positive integer`);
      }
      options.agent = 'codex';
      options.count = parsedValue;
      index += 1;
      continue;
    }
    if (arg === '--panel') {
      options.panel = true;
      continue;
    }
    if (arg === '--terminal') {
      const next = rest[index + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--terminal requires kitty or none');
      }
      options.terminal = next;
      terminalProvided = true;
      index += 1;
      continue;
    }
    if (arg === '--base') {
      const next = rest[index + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--base requires a branch name');
      }
      options.base = next;
      index += 1;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--claim') {
      const next = rest[index + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--claim requires a file path');
      }
      options.claims.push(next);
      index += 1;
      continue;
    }
    if (arg === '--meta') {
      const next = rest[index + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--meta requires a key=value pair');
      }
      const splitIndex = next.indexOf('=');
      const key = splitIndex >= 0 ? next.slice(0, splitIndex).trim() : '';
      if (!key) {
        throw new Error('--meta requires a non-empty key=value pair');
      }
      options.metadata[key] = splitIndex >= 0 ? next.slice(splitIndex + 1) : '';
      index += 1;
      continue;
    }
    if (!arg.startsWith('-') && options.subcommand === 'start' && !options.task) {
      options.task = arg;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  if (!['start', 'stop', 'status', 'files', 'diff', 'locks', 'finish', 'cleanup-sessions', 'set-status', 'jump', 'send', 'inbox'].includes(options.subcommand)) {
    throw new Error(`Unknown agents subcommand: ${options.subcommand}`);
  }
  if (options.pid !== null && options.subcommand !== 'stop') {
    throw new Error('--pid is only supported with `gx agents stop`');
  }
  if (
    (options.task || options.agent || options.base || options.claims.length > 0 || Object.keys(options.metadata).length > 0 || terminalProvided) &&
    options.subcommand !== 'start'
  ) {
    throw new Error('--task, --agent, --agents, --count, --base, --claim, --meta, --terminal, and --panel are only supported with `gx agents start`');
  }
  if (
    (options.agentSelectionSpecs.length > 0 || options.count !== 1 || options.panel) &&
    options.subcommand !== 'start'
  ) {
    throw new Error('--agents, --count, and --panel are only supported with `gx agents start`');
  }
  if (options.dryRun && !['start', 'cleanup-sessions'].includes(options.subcommand)) {
    throw new Error('--dry-run is only supported with `gx agents start|cleanup-sessions`');
  }
  if (options.subcommand === 'start' && options.dryRun && !options.task && !(options.panel && !options.json)) {
    throw new Error('gx agents start --dry-run requires a task');
  }
  if (
    options.subcommand === 'start' &&
    !options.task &&
    !options.panel &&
    (options.agentSelectionSpecs.length > 0 || options.count !== 1)
  ) {
    throw new Error('gx agents start --agents|--count requires a task');
  }
  if (options.claims.length > 0 && !options.task && !options.panel) {
    throw new Error('gx agents start --claim requires a task');
  }
  if (['files', 'diff', 'locks'].includes(options.subcommand) && !options.branch) {
    throw new Error('--branch requires an agent branch name');
  }
  if (options.subcommand === 'finish') {
    if (!options.sessionId && !options.branch) {
      throw new Error('agents finish requires --session <id> or --branch <agent/...>');
    }
    if (options.sessionId && options.branch) {
      throw new Error('agents finish accepts only one of --session or --branch');
    }
  }
  if (options.branch && !['files', 'diff', 'locks', 'finish', 'set-status', 'jump', 'send'].includes(options.subcommand)) {
    throw new Error('--branch is only supported with `gx agents files|diff|locks|finish|set-status|jump|send`');
  }
  if ((options.activity || options.worktree) && !['set-status'].includes(options.subcommand)) {
    throw new Error('--activity and --worktree are only supported with `gx agents set-status`');
  }
  if ((options.waiting || options.done || options.print) && !['jump'].includes(options.subcommand)) {
    throw new Error('--waiting, --done, and --print are only supported with `gx agents jump`');
  }
  if (options.subcommand === 'set-status' && !options.activity) {
    throw new Error('gx agents set-status requires --activity <working|waiting|done|idle>');
  }
  if (options.dedupeSurface && options.subcommand !== 'set-status') {
    throw new Error('--dedupe-surface is only supported with `gx agents set-status`');
  }
  if (
    options.json &&
    !['status', 'files', 'diff', 'locks', 'cleanup-sessions', 'finish', 'send', 'inbox'].includes(options.subcommand) &&
    !(options.subcommand === 'start' && options.dryRun)
  ) {
    throw new Error('--json is only supported with `gx agents start --dry-run|status|files|diff|locks|finish|cleanup-sessions|send|inbox`');
  }
  if (options.subcommand === 'start' && options.json && !options.dryRun) {
    throw new Error('gx agents start --json requires --dry-run');
  }
  if (options.staleAgeMinutes !== 24 * 60 && options.subcommand !== 'cleanup-sessions') {
    throw new Error('--older-than-minutes is only supported with `gx agents cleanup-sessions`');
  }
  if ((options.message || options.sourceSessionId) && options.subcommand !== 'send') {
    throw new Error('--message and --from-session are only supported with `gx agents send`');
  }
  if ((options.pr || options.prSummary) && options.subcommand !== 'send') {
    throw new Error('--pr and --pr-summary are only supported with `gx agents send`');
  }
  if (options.prSummary && !options.pr) {
    throw new Error('--pr-summary requires --pr <number>');
  }
  if (options.mergeReady && (options.subcommand !== 'send' || !options.pr)) {
    throw new Error('--merge-ready requires gx agents send --pr <number>');
  }
  if (options.ackMessageId && options.subcommand !== 'inbox') {
    throw new Error('--ack is only supported with `gx agents inbox`');
  }
  if (options.receiptId && options.subcommand !== 'inbox') {
    throw new Error('--receipt is only supported with `gx agents inbox`');
  }
  if (options.receiptId && options.ackMessageId) {
    throw new Error('--receipt cannot be combined with --ack');
  }
  if (options.retryPrSummaryId) {
    if (options.subcommand !== 'send') {
      throw new Error('--retry-pr-summary is only supported with `gx agents send`');
    }
    if (options.message || options.pr || options.sessionId || options.branch || options.sourceSessionId) {
      throw new Error('--retry-pr-summary cannot be combined with a new send');
    }
    return options;
  }
  if (options.subcommand === 'send') {
    if (!options.message) {
      throw new Error('gx agents send requires --message <text>');
    }
    if (!options.sessionId && !options.branch) {
      throw new Error('gx agents send requires --session or --branch');
    }
    if (options.sessionId && options.branch) {
      throw new Error('gx agents send accepts only one of --session or --branch');
    }
  }

  return options;
}

function parseReportArgs(rawArgs) {
  const options = {
    target: process.cwd(),
    subcommand: '',
    repo: '',
    scorecardJson: '',
    outputDir: '',
    date: '',
    taskSize: '',
    tokens: '',
    execCount: '',
    writeStdinCount: '',
    completionBeforeTail: '',
    expectedBound: '',
    fragmentation: '',
    finishPath: '',
    postProof: '',
    dryRun: false,
    json: false,
  };

  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg === '--target') {
      const next = rawArgs[index + 1];
      if (!next) throw new Error('--target requires a path value');
      options.target = next;
      index += 1;
      continue;
    }
    if (arg === '--repo') {
      const next = rawArgs[index + 1];
      if (!next) throw new Error('--repo requires a value like github.com/owner/repo');
      options.repo = next;
      index += 1;
      continue;
    }
    if (arg === '--scorecard-json') {
      const next = rawArgs[index + 1];
      if (!next) throw new Error('--scorecard-json requires a path value');
      options.scorecardJson = next;
      index += 1;
      continue;
    }
    if (arg === '--output-dir') {
      const next = rawArgs[index + 1];
      if (!next) throw new Error('--output-dir requires a path value');
      options.outputDir = next;
      index += 1;
      continue;
    }
    if (arg === '--date') {
      const next = rawArgs[index + 1];
      if (!next) throw new Error('--date requires a YYYY-MM-DD value');
      options.date = next;
      index += 1;
      continue;
    }
    if (arg === '--task-size') {
      const next = rawArgs[index + 1];
      if (!next) throw new Error('--task-size requires a value');
      options.taskSize = next;
      index += 1;
      continue;
    }
    if (arg === '--tokens') {
      const next = rawArgs[index + 1];
      if (!next) throw new Error('--tokens requires a value');
      options.tokens = next;
      index += 1;
      continue;
    }
    if (arg === '--exec-count') {
      const next = rawArgs[index + 1];
      if (!next) throw new Error('--exec-count requires a value');
      options.execCount = next;
      index += 1;
      continue;
    }
    if (arg === '--write-stdin-count') {
      const next = rawArgs[index + 1];
      if (!next) throw new Error('--write-stdin-count requires a value');
      options.writeStdinCount = next;
      index += 1;
      continue;
    }
    if (arg === '--completion-before-tail') {
      const next = rawArgs[index + 1];
      if (!next) throw new Error('--completion-before-tail requires yes or no');
      options.completionBeforeTail = next;
      index += 1;
      continue;
    }
    if (arg === '--expected-bound') {
      const next = rawArgs[index + 1];
      if (!next) throw new Error('--expected-bound requires a value');
      options.expectedBound = next;
      index += 1;
      continue;
    }
    if (arg === '--fragmentation') {
      const next = rawArgs[index + 1];
      if (!next) throw new Error('--fragmentation requires a value');
      options.fragmentation = next;
      index += 1;
      continue;
    }
    if (arg === '--finish-path') {
      const next = rawArgs[index + 1];
      if (!next) throw new Error('--finish-path requires a value');
      options.finishPath = next;
      index += 1;
      continue;
    }
    if (arg === '--post-proof') {
      const next = rawArgs[index + 1];
      if (!next) throw new Error('--post-proof requires a value');
      options.postProof = next;
      index += 1;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (!options.subcommand) {
      options.subcommand = arg;
      continue;
    }
    throw new Error(`Unexpected argument: ${arg}`);
  }

  return options;
}

function parseSyncArgs(rawArgs) {
  const options = {
    target: process.cwd(),
    check: false,
    base: '',
    strategy: '',
    ffOnly: false,
    dryRun: false,
    json: false,
    allAgentBranches: false,
    allowNonAgent: false,
    allowDirty: false,
  };

  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg === '--target') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--target requires a path value');
      }
      options.target = next;
      index += 1;
      continue;
    }
    if (arg === '--base') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--base requires a branch value');
      }
      options.base = next;
      index += 1;
      continue;
    }
    if (arg === '--strategy') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--strategy requires a value (rebase|merge)');
      }
      options.strategy = next;
      index += 1;
      continue;
    }
    if (arg === '--check') {
      options.check = true;
      continue;
    }
    if (arg === '--ff-only') {
      options.ffOnly = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--all-agent-branches') {
      options.allAgentBranches = true;
      continue;
    }
    if (arg === '--allow-non-agent') {
      options.allowNonAgent = true;
      continue;
    }
    if (arg === '--allow-dirty') {
      options.allowDirty = true;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  return options;
}

const CLEANUP_WATCH_MAX_FAILURES_DEFAULT = 10;

function parseCleanupArgs(rawArgs) {
  const envMaxFailures = Number.parseInt(process.env.GUARDEX_CLEANUP_WATCH_MAX_FAILURES, 10);
  const options = {
    target: process.cwd(),
    base: '',
    branch: '',
    dryRun: false,
    forceDirty: false,
    keepRemote: false,
    keepCleanWorktrees: true,
    includeCleanLinkedWorktrees: false,
    includeMergedLinkedWorktrees: false,
    // Squash/rebase merges leave the branch tip off the base's history, so
    // ancestry alone reports a merged PR's branch as unmerged and cleanup
    // never reclaims it. Consult merged PRs by default; `gh` missing or failing
    // disables the lookup (fail-closed: nothing is treated as merged).
    includePrMerged: true,
    idleMinutes: 0,
    watch: false,
    intervalSeconds: 60,
    once: false,
    maxBranches: 0,
    // Machine-wide mode: find every repo with linked worktrees under the roots.
    discover: false,
    roots: [],
    maxDepth: 6,
    apply: false,
    // How many consecutive prune failures trigger a non-zero exit in watch mode.
    // Overridable via --max-failures or GUARDEX_CLEANUP_WATCH_MAX_FAILURES env var.
    maxFailures:
      Number.isInteger(envMaxFailures) && envMaxFailures >= 1
        ? envMaxFailures
        : CLEANUP_WATCH_MAX_FAILURES_DEFAULT,
  };

  const seen = new Set();
  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg.startsWith('--')) seen.add(arg);
    if (arg === '--discover') {
      options.discover = true;
      continue;
    }
    if (arg === '--apply') {
      options.apply = true;
      continue;
    }
    if (arg === '--root') {
      const next = rawArgs[index + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('--root requires a directory value');
      }
      options.roots.push(next);
      index += 1;
      continue;
    }
    if (arg === '--max-depth') {
      const next = rawArgs[index + 1];
      const parsed = Number.parseInt(next || '', 10);
      if (!Number.isInteger(parsed) || parsed < 0 || String(parsed) !== next) {
        throw new Error('--max-depth must be an integer >= 0');
      }
      options.maxDepth = parsed;
      index += 1;
      continue;
    }
    if (arg === '--target') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--target requires a path value');
      }
      options.target = next;
      index += 1;
      continue;
    }
    if (arg === '--base') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--base requires a branch value');
      }
      options.base = next;
      index += 1;
      continue;
    }
    if (arg === '--branch') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--branch requires an agent branch value');
      }
      options.branch = next;
      index += 1;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--force-dirty') {
      options.forceDirty = true;
      continue;
    }
    if (arg === '--keep-remote') {
      options.keepRemote = true;
      continue;
    }
    if (arg === '--keep-clean-worktrees') {
      options.keepCleanWorktrees = true;
      continue;
    }
    if (arg === '--prune-clean-worktrees') {
      options.keepCleanWorktrees = false;
      continue;
    }
    if (arg === '--include-clean-linked-worktrees') {
      options.includeCleanLinkedWorktrees = true;
      continue;
    }
    if (arg === '--include-merged-linked-worktrees') {
      options.includeMergedLinkedWorktrees = true;
      continue;
    }
    if (arg === '--include-pr-merged') {
      options.includePrMerged = true;
      continue;
    }
    if (arg === '--no-include-pr-merged') {
      options.includePrMerged = false;
      continue;
    }
    if (arg === '--idle-minutes') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--idle-minutes requires an integer value');
      }
      const parsed = Number.parseInt(next, 10);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error('--idle-minutes must be an integer >= 0');
      }
      options.idleMinutes = parsed;
      index += 1;
      continue;
    }
    if (arg === '--watch') {
      options.watch = true;
      continue;
    }
    if (arg === '--interval') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--interval requires an integer seconds value');
      }
      const parsed = Number.parseInt(next, 10);
      if (!Number.isInteger(parsed) || parsed < 5) {
        throw new Error('--interval must be an integer >= 5 seconds');
      }
      options.intervalSeconds = parsed;
      index += 1;
      continue;
    }
    if (arg === '--once') {
      options.once = true;
      continue;
    }
    if (arg === '--max-branches') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--max-branches requires an integer value');
      }
      const parsed = Number.parseInt(next, 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error('--max-branches must be an integer >= 1');
      }
      options.maxBranches = parsed;
      index += 1;
      continue;
    }
    if (arg === '--max-failures') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--max-failures requires an integer value');
      }
      const parsed = Number.parseInt(next, 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error('--max-failures must be an integer >= 1');
      }
      options.maxFailures = parsed;
      index += 1;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  if (options.discover) {
    for (const flag of ['--target', '--branch', '--watch', '--once', '--interval', '--force-dirty']) {
      if (seen.has(flag)) {
        throw new Error(`${flag} cannot be used with --discover`);
      }
    }
    if (options.apply && options.dryRun) {
      throw new Error('--apply and --dry-run cannot be used together');
    }
    if (!seen.has('--idle-minutes')) {
      options.idleMinutes = DEFAULT_SHADOW_CLEANUP_IDLE_MINUTES;
    }
  } else {
    for (const flag of ['--apply', '--root', '--max-depth']) {
      if (seen.has(flag)) {
        throw new Error(`${flag} requires --discover`);
      }
    }
  }

  if (options.watch && options.idleMinutes === 0) {
    options.idleMinutes = DEFAULT_SHADOW_CLEANUP_IDLE_MINUTES;
  }

  return options;
}

function parseMergeArgs(rawArgs) {
  const options = {
    target: process.cwd(),
    base: '',
    into: '',
    branches: [],
    task: '',
    agent: '',
  };

  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg === '--target') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--target requires a path value');
      }
      options.target = next;
      index += 1;
      continue;
    }
    if (arg === '--base') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--base requires a branch value');
      }
      options.base = next;
      index += 1;
      continue;
    }
    if (arg === '--into') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--into requires an agent/* branch value');
      }
      options.into = next;
      index += 1;
      continue;
    }
    if (arg === '--branch') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--branch requires an agent/* branch value');
      }
      options.branches.push(next);
      index += 1;
      continue;
    }
    if (arg === '--task') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--task requires a task value');
      }
      options.task = next;
      index += 1;
      continue;
    }
    if (arg === '--agent') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--agent requires an agent value');
      }
      options.agent = next;
      index += 1;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  if (options.branches.length === 0) {
    throw new Error('merge requires at least one --branch <agent/*> input');
  }

  return options;
}

// The shell attempts a squash even with --no-wait-for-merge. Use its persistent
// draft hold unless the caller chose a merge path, not merely a PR transport.
function shouldHoldPr(args, gateReview) {
  const wait = args.lastIndexOf('--wait-for-merge') > args.lastIndexOf('--no-wait-for-merge');
  return args.includes('--via-pr') && !gateReview && !wait &&
    !args.some((arg) => ['--fast', '--auto-promote', '--no-auto-promote'].includes(arg));
}

function parseFinishArgs(rawArgs, defaults = {}) {
  // `GUARDEX_AUTO_SHIP=1` (opt-in) makes a bare `gx finish` / `gx branch finish`
  // behave like `gx ship`: open a PR from the worktree, wait for merge, clean up,
  // and enforce the merge gate (green CI + GitHub-mergeable) before merging to base.
  // via-pr / wait-for-merge / cleanup are already the defaults, so the only delta
  // is flipping the gate-review default on. Explicit flags (e.g. --no-gate-review)
  // still override below.
  const autoShip = envFlagIsTruthy(process.env.GUARDEX_AUTO_SHIP);
  const fastMode = rawArgs.includes('--fast');
  const options = {
    target: process.cwd(),
    base: '',
    branch: '',
    all: false,
    dryRun: false,
    waitForMerge: defaults.waitForMerge ?? true,
    cleanup: defaults.cleanup ?? true,
    keepRemote: false,
    noAutoCommit: false,
    noContext: false,
    parentGitlinkCommit: defaults.parentGitlinkCommit ?? true,
    advanceSubmodules: false,
    failFast: false,
    commitMessage: '',
    mergeMode: fastMode ? 'pr' : (defaults.mergeMode || 'pr'),
    fastMode,
    agentQuiet: false,
    skipPreflight: fastMode,
    // Precedence: explicit flag (set in the loop below) > defaults (caller) >
    // GUARDEX_AUTO_SHIP env > hardcoded off. Note `defaults.gateReview === false`
    // (not undefined) also wins over the env toggle, since `??` only falls
    // through on null/undefined.
    gateReview: fastMode ? false : (defaults.gateReview ?? autoShip),
    reviewProvider: defaults.reviewProvider,
    // Empty = the provider's own default model.
    reviewModel: defaults.reviewModel || '',
    reviewTimeoutMs: defaults.reviewTimeoutMs,
    // Keep the PR draft until the review passes so GitHub cannot merge it while
    // the verdict is pending. `--no-gate-serial-ci` explicitly opts into overlap.
    gateSerialCi: defaults.gateSerialCi ?? true,
    allowNoChecks: false,
    // Gate on "no NEW failing checks vs the base branch" instead of absolute
    // green, so a repo whose base is already red can still ship unattended.
    gateBaseline: false,
    // Let the gate repair its own blocking findings instead of only reporting
    // them. Off by default: this writes commits to the branch.
    gateAutofix: false,
    gateAutofixRounds: 3,
    gateAbide: defaults.gateAbide ?? true,
    // After a bulk `--all` finish, sweep merged-but-stranded worktree dirs whose
    // branch was merged out-of-band and never reaped (the post-merge "retained"
    // gap). Only fires for `--all`; opt out with --no-sweep-orphans.
    sweepOrphans: defaults.sweepOrphans ?? true,
  };

  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg === '--target') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--target requires a path value');
      }
      options.target = next;
      index += 1;
      continue;
    }
    if (arg === '--base') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--base requires a branch value');
      }
      options.base = next;
      index += 1;
      continue;
    }
    if (arg === '--branch') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--branch requires an agent/* branch value');
      }
      options.branch = next;
      index += 1;
      continue;
    }
    if (arg === '--commit-message') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--commit-message requires a value');
      }
      options.commitMessage = next;
      index += 1;
      continue;
    }
    if (arg === '--all') {
      options.all = true;
      continue;
    }
    if (arg === '--no-sweep-orphans') {
      options.sweepOrphans = false;
      continue;
    }
    if (arg === '--sweep-orphans') {
      options.sweepOrphans = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--fast') {
      continue;
    }
    if (arg === '--agent-quiet') {
      options.agentQuiet = true;
      continue;
    }
    if (arg === '--wait-for-merge') {
      options.waitForMerge = true;
      continue;
    }
    if (arg === '--no-wait-for-merge') {
      options.waitForMerge = false;
      continue;
    }
    if (arg === '--via-pr') {
      options.mergeMode = 'pr';
      continue;
    }
    if (arg === '--direct-only') {
      options.mergeMode = 'direct';
      continue;
    }
    if (arg === '--mode') {
      const next = rawArgs[index + 1];
      if (!next) {
        throw new Error('--mode requires a value');
      }
      if (!['auto', 'direct', 'pr'].includes(next)) {
        throw new Error(`Invalid --mode value: ${next} (expected auto|direct|pr)`);
      }
      options.mergeMode = next;
      index += 1;
      continue;
    }
    if (arg === '--cleanup') {
      options.cleanup = true;
      continue;
    }
    if (arg === '--no-cleanup') {
      options.cleanup = false;
      continue;
    }
    if (arg === '--keep-remote') {
      options.keepRemote = true;
      continue;
    }
    if (arg === '--no-auto-commit') {
      options.noAutoCommit = true;
      continue;
    }
    if (arg === '--no-context') {
      options.noContext = true;
      continue;
    }
    if (arg === '--parent-gitlink-commit') {
      options.parentGitlinkCommit = true;
      continue;
    }
    if (arg === '--no-parent-gitlink-commit') {
      options.parentGitlinkCommit = false;
      continue;
    }
    if (arg === '--fail-fast') {
      options.failFast = true;
      continue;
    }
    if (arg === '--advance-submodules') {
      options.advanceSubmodules = true;
      continue;
    }
    if (arg === '--no-advance-submodules') {
      options.advanceSubmodules = false;
      continue;
    }
    if (arg === '--skip-preflight') {
      options.skipPreflight = true;
      continue;
    }
    const consumed = applyGateFlagAt(rawArgs, index, options);
    if (consumed > 0) {
      index += consumed - 1;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  if (fastMode) {
    const incompatibleFlag = rawArgs.find((arg) => [
      '--gate-review',
      '--gate-autofix',
      '--gate-autofix-rounds',
      '--direct-only',
    ].includes(arg));
    const modeIndex = rawArgs.indexOf('--mode');
    const modeValue = modeIndex >= 0 ? rawArgs[modeIndex + 1] : '';
    const incompatibleMode = modeIndex >= 0 && modeValue !== 'pr'
      ? `--mode ${modeValue || '<missing>'}`
      : '';
    const conflict = incompatibleFlag || incompatibleMode;
    if (conflict) {
      throw new Error(`--fast cannot be combined with ${conflict}`);
    }

    // Fast mode is an explicit per-run profile: PR/squash path, no local
    // preflight, and no AI review/autofix. GitHub branch protection and its
    // required checks remain authoritative at merge time.
    options.mergeMode = 'pr';
    options.skipPreflight = true;
    options.gateReview = false;
    options.gateAutofix = false;
  }

  enableSmartReview(rawArgs, options);
  if (shouldHoldPr(rawArgs, options.gateReview)) options.holdPr = true;
  if (options.branch && !options.branch.startsWith('agent/')) {
    throw new Error(`--branch must reference an agent/* branch (received: ${options.branch})`);
  }

  return options;
}

module.exports = {
  requireValue,
  normalizeManagedForcePath,
  parseCommonArgs,
  parseSetupArgs,
  parseDoctorArgs,
  parseTargetFlag,
  parseReviewArgs,
  parsePrReviewArgs,
  parseAgentsArgs,
  parseReportArgs,
  parseSyncArgs,
  parseCleanupArgs,
  parseMergeArgs,
  parseFinishArgs,
  shouldHoldPr,
};
