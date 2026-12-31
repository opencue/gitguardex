const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const workspaceRoot = path.resolve(PACKAGE_ROOT, '../..');
const CHECKOUT_ROOT =
  path.join(workspaceRoot, 'package', 'gitguardex') === PACKAGE_ROOT &&
  fs.existsSync(path.join(workspaceRoot, '.git'))
    ? workspaceRoot
    : PACKAGE_ROOT;
const CLI_ENTRY_PATH = path.join(PACKAGE_ROOT, 'bin', 'multiagent-safety.js');
const packageJsonPath = path.join(PACKAGE_ROOT, 'package.json');
const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

const TOOL_NAME = 'gitguardex';
const SHORT_TOOL_NAME = 'gx';
if (!process.env.GUARDEX_CLI_ENTRY) {
  process.env.GUARDEX_CLI_ENTRY = CLI_ENTRY_PATH;
}
if (!process.env.GUARDEX_NODE_BIN) {
  process.env.GUARDEX_NODE_BIN = process.execPath;
}
const LEGACY_NAMES = ['guardex', 'multiagent-safety'];
const GLOBAL_INSTALL_COMMAND = `npm i -g ${packageJson.name}`;
const OPENSPEC_PACKAGE = '@fission-ai/openspec';
const CODEGRAPH_PACKAGE = '@colbymchenry/codegraph';
const OPENSRC_PACKAGE = 'opensrc';
const OMC_PACKAGE = 'oh-my-claude-sisyphus';
const OMC_REPO_URL = 'https://github.com/Yeachan-Heo/oh-my-claudecode';
// Colony was published under @imdeadpool/colony-cli historically; the new
// canonical npm name is `colonyq`. The companion-install prompt that
// gx status / gx setup show now reads `npm i -g colonyq`. Post-install
// setup the user runs themselves (gitguardex only owns the `npm i -g` step):
//   colony install --ide codex
//   npx skills add recodeee/colony/skills/colony-mcp
//   colony health
const COLONY_PACKAGE = 'colonyq';
const NPX_BIN = process.env.GUARDEX_NPX_BIN || 'npx';
const GUARDEX_HOME_DIR = path.resolve(process.env.GUARDEX_HOME_DIR || os.homedir());
const GLOBAL_TOOLCHAIN_SERVICES = [
  { name: 'oh-my-codex', packageName: 'oh-my-codex' },
  {
    name: 'oh-my-claudecode',
    packageName: OMC_PACKAGE,
    dependencyUrl: OMC_REPO_URL,
  },
  { name: OPENSPEC_PACKAGE, packageName: OPENSPEC_PACKAGE },
  { name: 'codegraph', packageName: CODEGRAPH_PACKAGE },
  { name: 'opensrc', packageName: OPENSRC_PACKAGE },
  { name: 'colony', packageName: COLONY_PACKAGE },
  {
    name: '@imdeadpool/codex-account-switcher',
    packageName: '@imdeadpool/codex-account-switcher',
  },
];
const GLOBAL_TOOLCHAIN_PACKAGES = [
  ...GLOBAL_TOOLCHAIN_SERVICES.map((service) => service.packageName),
];
const OPTIONAL_LOCAL_COMPANION_TOOLS = [
  {
    name: 'cavekit',
    candidatePaths: [
      '.cavekit/plugin.json',
      '.codex/local-marketplaces/cavekit/.agents/plugins/marketplace.json',
    ],
    installCommand: `${NPX_BIN} skills add JuliusBrussee/cavekit`,
    installArgs: ['skills', 'add', 'JuliusBrussee/cavekit'],
  },
  {
    name: 'caveman',
    candidatePaths: [
      '.config/caveman/config.json',
      '.cavekit/skills/caveman/SKILL.md',
    ],
    installCommand: `${NPX_BIN} skills add JuliusBrussee/caveman`,
    installArgs: ['skills', 'add', 'JuliusBrussee/caveman'],
  },
];
function commandAvailable(command) {
  const result = cp.spawnSync(command, ['--version'], { stdio: 'ignore' });
  return result.status === 0;
}

function resolveGithubCliBin(env = process.env) {
  const explicit = String(env.GUARDEX_GH_BIN || '').trim();
  if (explicit) {
    return explicit;
  }
  return commandAvailable('ghx') ? 'ghx' : 'gh';
}

const RTK_BIN = process.env.GUARDEX_RTK_BIN || 'rtk';
// GH_BIN and REQUIRED_SYSTEM_TOOLS are exported as lazy getters (see module.exports)
// so that commandAvailable('ghx') is not called at require time on every gx invocation.
let _ghBin;
let _requiredSystemTools;
const MAINTAINER_RELEASE_REPO = path.resolve(
  process.env.GUARDEX_RELEASE_REPO || CHECKOUT_ROOT,
);
const NPM_BIN = process.env.GUARDEX_NPM_BIN || 'npm';
const OPENSPEC_BIN = process.env.GUARDEX_OPENSPEC_BIN || 'openspec';
const CODEGRAPH_BIN = process.env.GUARDEX_CODEGRAPH_BIN || 'codegraph';
const SCORECARD_BIN = process.env.GUARDEX_SCORECARD_BIN || 'scorecard';
const GIT_PROTECTED_BRANCHES_KEY = 'multiagent.protectedBranches';
const GIT_BASE_BRANCH_KEY = 'multiagent.baseBranch';
const GIT_SYNC_STRATEGY_KEY = 'multiagent.sync.strategy';
const GUARDEX_REPO_TOGGLE_ENV = 'GUARDEX_ON';
const DEFAULT_PROTECTED_BRANCHES = ['dev', 'main', 'master'];
const DEFAULT_BASE_BRANCH = 'dev';
const DEFAULT_SYNC_STRATEGY = 'rebase';
const DEFAULT_SHADOW_CLEANUP_IDLE_MINUTES = 60;
const COMPOSE_HINT_FILES = [
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
];

const TEMPLATE_ROOT = path.join(PACKAGE_ROOT, 'templates');

const HOOK_NAMES = ['pre-commit', 'pre-push', 'post-merge', 'post-checkout'];

function toDestinationPath(relativeTemplatePath) {
  if (relativeTemplatePath.startsWith('scripts/')) {
    return relativeTemplatePath;
  }
  if (relativeTemplatePath.startsWith('githooks/')) {
    return `.${relativeTemplatePath}`;
  }
  if (relativeTemplatePath.startsWith('codex/')) {
    return `.${relativeTemplatePath}`;
  }
  if (relativeTemplatePath.startsWith('claude/')) {
    return `.${relativeTemplatePath}`;
  }
  if (relativeTemplatePath.startsWith('github/')) {
    return `.${relativeTemplatePath}`;
  }
  throw new Error(`Unsupported template path: ${relativeTemplatePath}`);
}

// scripts/ ↔ templates/scripts/ layout convention (single source of truth):
//
// 1. PAIRED files: tracked on both sides; scripts/<file> is a symlink
//    to ../package/gitguardex/templates/scripts/<file>. See
//    scripts/check-script-symlinks.sh for the exact list. CI + the
//    .githooks/pre-commit shim both enforce that no symlink is ever
//    replaced with a regular file. Edit only the templates/scripts/ copy;
//    the symlink propagates.
//
// 2. SCAFFOLD-ONLY files (the 3 below + workflows):
//    tracked only under templates/; scaffolded into gitignored
//    scripts/<file> (or .githooks/<file>, etc.) by `gx setup`. Consumer
//    repos receive a regular file copy at the destination; gitguardex
//    itself receives the same copy and ignores it via the
//    multiagent-safety .gitignore block. Edit only the templates/ copy.
//
// If a file you're about to add fits pattern (1), also add it to
// scripts/check-script-symlinks.sh's required_symlinks list. If it fits
// pattern (2), append the destination path to .gitignore's multiagent-
// safety block (auto-managed by syncManagedGitignoreLines below).
const TEMPLATE_FILES = [
  'scripts/agent-preflight.sh',
  'scripts/agent-stalled-report.sh',
  'scripts/agent-autofinish-watch.sh',
  'scripts/agent-claude-stop-finish.sh',
  'scripts/guardex-docker-loader.sh',
  'scripts/guardex-env.sh',
  'github/pull.yml.example',
  'github/workflows/ci.yml',
  'github/workflows/ci-full.yml',
  'github/workflows/README.md',
];

const PACKAGE_ROOT_SOURCE_OVERRIDES = new Set();

const LEGACY_WORKFLOW_SHIM_SPECS = [
  { relativePath: 'scripts/agent-branch-start.sh', kind: 'shell', command: ['branch', 'start'] },
  { relativePath: 'scripts/agent-branch-finish.sh', kind: 'shell', command: ['branch', 'finish'] },
  { relativePath: 'scripts/agent-branch-merge.sh', kind: 'shell', command: ['branch', 'merge'] },
  { relativePath: 'scripts/codex-agent.sh', kind: 'shell', command: ['internal', 'run-shell', 'codexAgent'] },
  { relativePath: 'scripts/review-bot-watch.sh', kind: 'shell', command: ['internal', 'run-shell', 'reviewBot'] },
  { relativePath: 'scripts/agent-worktree-prune.sh', kind: 'shell', command: ['worktree', 'prune'] },
  { relativePath: 'scripts/agent-file-locks.py', kind: 'python', command: ['locks'] },
  { relativePath: 'scripts/openspec/init-plan-workspace.sh', kind: 'shell', command: ['internal', 'run-shell', 'planInit'] },
  { relativePath: 'scripts/openspec/init-change-workspace.sh', kind: 'shell', command: ['internal', 'run-shell', 'changeInit'] },
];

const LEGACY_WORKFLOW_SHIMS = LEGACY_WORKFLOW_SHIM_SPECS.map((entry) => entry.relativePath);

const MANAGED_TEMPLATE_DESTINATIONS = TEMPLATE_FILES.map((entry) => toDestinationPath(entry));
const MANAGED_TEMPLATE_SCRIPT_FILES = MANAGED_TEMPLATE_DESTINATIONS.filter((entry) =>
  entry.startsWith('scripts/'),
);

const LEGACY_MANAGED_REPO_FILES = [
  ...LEGACY_WORKFLOW_SHIMS,
  'scripts/guardex-docker-loader.sh',
  'scripts/guardex-env.sh',
  'scripts/install-agent-git-hooks.sh',
  '.githooks/pre-commit',
  '.githooks/pre-push',
  '.githooks/post-merge',
  '.githooks/post-checkout',
  '.codex/skills/gitguardex/SKILL.md',
  '.codex/skills/guardex-merge-skills-to-dev/SKILL.md',
  '.claude/commands/gitguardex.md',
];

const REQUIRED_MANAGED_REPO_FILES = [
  ...MANAGED_TEMPLATE_DESTINATIONS,
  ...HOOK_NAMES.map((entry) => path.posix.join('.githooks', entry)),
  '.omx/state/agent-file-locks.json',
];

const LEGACY_MANAGED_PACKAGE_SCRIPTS = {
  'agent:codex': 'bash ./scripts/codex-agent.sh',
  'agent:branch:start': 'bash ./scripts/agent-branch-start.sh',
  'agent:branch:finish': 'bash ./scripts/agent-branch-finish.sh',
  'agent:branch:merge': 'bash ./scripts/agent-branch-merge.sh',
  'agent:cleanup': 'gx cleanup',
  'agent:hooks:install': 'bash ./scripts/install-agent-git-hooks.sh',
  'agent:locks:claim': 'python3 ./scripts/agent-file-locks.py claim',
  'agent:locks:allow-delete': 'python3 ./scripts/agent-file-locks.py allow-delete',
  'agent:locks:release': 'python3 ./scripts/agent-file-locks.py release',
  'agent:locks:status': 'python3 ./scripts/agent-file-locks.py status',
  'agent:plan:init': 'bash ./scripts/openspec/init-plan-workspace.sh',
  'agent:change:init': 'bash ./scripts/openspec/init-change-workspace.sh',
  'agent:protect:list': 'gx protect list',
  'agent:branch:sync': 'gx sync',
  'agent:branch:sync:check': 'gx sync --check',
  'agent:safety:setup': 'gx setup',
  'agent:safety:scan': 'gx status --strict',
  'agent:safety:fix': 'gx setup --repair',
  'agent:safety:doctor': 'gx doctor',
  'agent:docker:load': 'bash ./scripts/guardex-docker-loader.sh',
  'agent:review:watch': 'bash ./scripts/review-bot-watch.sh',
  'agent:finish': 'gx finish --all',
};

const PACKAGE_SCRIPT_ASSETS = {
  branchStart: path.join(TEMPLATE_ROOT, 'scripts', 'agent-branch-start.sh'),
  branchFinish: path.join(TEMPLATE_ROOT, 'scripts', 'agent-branch-finish.sh'),
  branchMerge: path.join(TEMPLATE_ROOT, 'scripts', 'agent-branch-merge.sh'),
  codexAgent: path.join(TEMPLATE_ROOT, 'scripts', 'codex-agent.sh'),
  reviewBot: path.join(TEMPLATE_ROOT, 'scripts', 'review-bot-watch.sh'),
  worktreePrune: path.join(TEMPLATE_ROOT, 'scripts', 'agent-worktree-prune.sh'),
  lockTool: path.join(TEMPLATE_ROOT, 'scripts', 'agent-file-locks.py'),
  planInit: path.join(TEMPLATE_ROOT, 'scripts', 'openspec', 'init-plan-workspace.sh'),
  changeInit: path.join(TEMPLATE_ROOT, 'scripts', 'openspec', 'init-change-workspace.sh'),
};

const USER_LEVEL_SKILL_ASSETS = [
  {
    source: path.join(TEMPLATE_ROOT, 'codex', 'skills', 'gitguardex', 'SKILL.md'),
    destination: path.join('.codex', 'skills', 'gitguardex', 'SKILL.md'),
  },
  {
    source: path.join(TEMPLATE_ROOT, 'codex', 'skills', 'gitguardex', 'SKILL.md'),
    destination: path.join('.claude', 'skills', 'gitguardex', 'SKILL.md'),
  },
  {
    source: path.join(TEMPLATE_ROOT, 'codex', 'skills', 'guardex-merge-skills-to-dev', 'SKILL.md'),
    destination: path.join('.codex', 'skills', 'guardex-merge-skills-to-dev', 'SKILL.md'),
  },
  {
    source: path.join(TEMPLATE_ROOT, 'codex', 'skills', 'opensrc', 'SKILL.md'),
    destination: path.join('.codex', 'skills', 'opensrc', 'SKILL.md'),
  },
  {
    source: path.join(TEMPLATE_ROOT, 'claude', 'commands', 'gitguardex.md'),
    destination: path.join('.claude', 'commands', 'gitguardex.md'),
  },
];

const EXECUTABLE_RELATIVE_PATHS = new Set([
  ...MANAGED_TEMPLATE_SCRIPT_FILES,
  ...HOOK_NAMES.map((entry) => path.posix.join('.githooks', entry)),
]);

const CRITICAL_GUARDRAIL_PATHS = new Set([
  'AGENTS.md',
  ...HOOK_NAMES.map((entry) => path.posix.join('.githooks', entry)),
  'scripts/guardex-env.sh',
]);

const LOCK_FILE_RELATIVE = '.omx/state/agent-file-locks.json';
const AGENTS_BOTS_STATE_RELATIVE = '.omx/state/agents-bots.json';
const AGENTS_MARKER_START = '<!-- multiagent-safety:START -->';
const AGENTS_MARKER_END = '<!-- multiagent-safety:END -->';
const MONOREPO_MARKER_START = '<!-- monorepo-apps:START -->';
const MONOREPO_MARKER_END = '<!-- monorepo-apps:END -->';
const GITIGNORE_MARKER_START = '# multiagent-safety:START';
const GITIGNORE_MARKER_END = '# multiagent-safety:END';
const CODEX_WORKTREE_RELATIVE_DIR = path.join('.omx', 'agent-worktrees');
const CLAUDE_WORKTREE_RELATIVE_DIR = path.join('.omc', 'agent-worktrees');
const SHARED_VSCODE_SETTINGS_RELATIVE = path.posix.join('.vscode', 'settings.json');
const REPO_SCAN_IGNORED_FOLDERS_SETTING = 'git.repositoryScanIgnoredFolders';
const AGENT_WORKTREE_RELATIVE_DIRS = [
  CODEX_WORKTREE_RELATIVE_DIR,
  CLAUDE_WORKTREE_RELATIVE_DIR,
];
const MANAGED_REPO_SCAN_IGNORED_FOLDERS = [
  '.omx/agent-worktrees',
  '**/.omx/agent-worktrees',
  '.omx/.tmp-worktrees',
  '**/.omx/.tmp-worktrees',
  '.omc/agent-worktrees',
  '**/.omc/agent-worktrees',
  '.omc/.tmp-worktrees',
  '**/.omc/.tmp-worktrees',
];
const MANAGED_GITIGNORE_PATHS = [
  '.omx/',
  '.omc/',
  '.codex/',
  '!.vscode/',
  '.vscode/*',
  '!.vscode/settings.json',
  'scripts/guardex-docker-loader.sh',
  'scripts/guardex-env.sh',
  '.githooks',
  'oh-my-codex/',
  LOCK_FILE_RELATIVE,
];
const REPO_SCAFFOLD_DIRECTORIES = ['bin'];
const OMX_SCAFFOLD_DIRECTORIES = [
  '.omx',
  '.omx/state',
  '.omx/logs',
  '.omx/plans',
  CODEX_WORKTREE_RELATIVE_DIR,
  '.omc',
  CLAUDE_WORKTREE_RELATIVE_DIR,
];
const OMX_SCAFFOLD_FILES = new Map([
  ['.omx/notepad.md', '\n\n## WORKING MEMORY\n'],
  ['.omx/project-memory.json', '{}\n'],
]);
const TARGETED_FORCEABLE_MANAGED_PATHS = new Set([
  'AGENTS.md',
  '.gitignore',
  ...Array.from(OMX_SCAFFOLD_FILES.keys()),
  ...REQUIRED_MANAGED_REPO_FILES,
  ...LEGACY_WORKFLOW_SHIMS,
]);
const COMMAND_TYPO_ALIASES = new Map([
  ['relaese', 'release'],
  ['realaese', 'release'],
  ['relase', 'release'],
  ['setpu', 'setup'],
  ['inti', 'init'],
  ['intsall', 'install'],
  ['docter', 'doctor'],
  ['doctro', 'doctor'],
  ['cleunup', 'cleanup'],
  ['scna', 'scan'],
]);
const SUGGESTIBLE_COMMANDS = [
  'usage',
  'context',
  'status',
  'setup',
  'onboard',
  'doctor',
  'branch',
  'pivot',
  'switch',
  'shell-init',
  'update',
  'ship',
  'jobs',
  'dashboard',
  'land',
  'batch',
  'ready',
  'merge-guard',
  'locks',
  'overlap',
  'worktree',
  'hook',
  'migrate',
  'install-agent-skills',
  'cockpit',
  'agents',
  'merge',
  'finish',
  'report',
  'protect',
  'sync',
  'cleanup',
  'prompt',
  'help',
  'version',
  'init',
  'install',
  'fix',
  'scan',
  'review',
  'copy-prompt',
  'copy-commands',
  'print-agents-snippet',
  'release',
  'budget',
  'mem-doctor',
  'queue',
  'run-heavy',
  'ci-init',
  'speckit',
];
// CLI_COMMAND_GROUPS is the grouped source of truth the `gx --help` /
// `gx` no-args renderer uses. Each group is ordered roughly by how often a
// user reaches for it so the help screen answers "what do I run first?"
// before "what else can this do?". CLI_COMMAND_DESCRIPTIONS preserves the
// flat export for callers that still want the ungrouped list.
const CLI_COMMAND_GROUPS = [
  {
    label: 'Setup & health',
    description: 'Install, repair, and check a repo. Run these first on a new clone.',
    commands: [
      ['onboard', 'Guided first-run tour: where you are + the exact next command (alias: welcome)'],
      ['setup', 'Install, repair, and verify guardrails (flags: --repair, --install-only, --target, --current)'],
      ['install-agent-skills', 'Install the bundled Codex and Claude Code skills for your user'],
      ['doctor', 'Repair drift + verify (flags: --target, --current; auto-sandboxes on protected main)'],
      ['status', 'Show GitGuardex CLI + service health without modifying files'],
      ['update', 'Check for a GitGuardex update and ask before installing it'],
      ['mem-doctor', 'Show live RAM, swap, and heavy-job queue capacity'],
      ['queue', 'Show which heavy jobs run, which wait, and what each one waits for'],
      ['run-heavy', 'Run a local build or test through the adaptive memory queue'],
      ['migrate', 'Convert legacy repo-local installs to the zero-copy CLI-owned surface'],
    ],
  },
  {
    label: 'Branch workflow',
    description: 'The sandbox → commit → PR → merge loop for agent-owned branches.',
    commands: [
      ['pivot', 'Auto-pivot from a protected branch into a fresh agent worktree (single tool call for AI agents)'],
      ['branch', 'CLI-owned branch workflow surface (start/finish/merge)'],
      ['switch', 'Navigate by branch, path or PR, with searchable worktree picker'],
      ['shell-init', 'Print shell integration for gx switch and optional agent launch updates'],
      ['ship', 'Stage + commit + push + PR + auto-merge + cleanup (alias for `finish --via-pr --wait-for-merge --cleanup`)'],
      ['land', 'Checks + independent review at the same time, then PR + merge of exactly that commit; migrations take turns'],
      ['batch', 'Check several ready pull requests together once, then merge them one after another'],
      ['ready', 'A local page of the open pull requests: only the ones with green checks can be merged there'],
      ['merge-guard', 'Refuse `gh pr merge` in chosen repositories without green checks on exactly that commit'],
      ['finish', 'Commit + PR + merge completed agent branches (--all, --branch)'],
      ['merge', 'Create/reuse an integration lane and merge overlapping agent branches'],
      ['sync', 'Sync agent branches with origin/<base>'],
      ['cleanup', 'Prune merged/stale agent branches and worktrees'],
    ],
  },
  {
    label: 'Coordination',
    description: 'File locks, worktrees, hooks, and protected-branch policy.',
    commands: [
      ['context', 'Compact repo context, peer agents, and batched file ownership (JSON, read-only)'],
      ['overlap', 'Open branches that change the same files as this one, or that are about the given words'],
      ['locks', 'CLI-owned file lock surface (claim/allow-delete/release/status/validate)'],
      ['worktree', 'CLI-owned worktree cleanup surface (prune)'],
      ['hook', 'Hook dispatch/install surface used by managed shims'],
      ['protect', 'Manage protected branches (list/add/remove/set/reset)'],
    ],
  },
  {
    label: 'Agents & reports',
    description: 'Review / cleanup bots, AI setup prompts, and safety reports.',
    commands: [
      ['usage', 'Agent token and estimated cost reports through the installed ccusage CLI'],
      ['agents', 'Start/stop repo-scoped review + cleanup bots'],
      ['pr-review', 'Run local Codex/Claude PR review; post inline GitHub comments, write an artifact, or --fix the findings'],
      ['cockpit', 'Create or attach to a repo tmux cockpit session'],
      ['speckit', 'Install Spec Kit (specify-cli) SDD slash skills (/speckit-specify, /speckit-plan, ...) into the current repo'],
      ['prompt', 'Print AI setup checklist or named slices (--exec, --part, --list-parts, --snippet)'],
      ['report', 'Security/safety reports (e.g. OpenSSF scorecard, session severity)'],
      ['release', 'Create or update the current GitHub release with README-generated notes'],
    ],
  },
  {
    label: 'Meta',
    description: 'Version + help.',
    commands: [
      ['help', 'Show this help output'],
      ['version', 'Print GitGuardex version'],
    ],
  },
];
// CLI_COMMAND_HELP backs `gx <command> --help` for every command that does
// not print its own usage, and `gx --help --json` for all of them.
//
// Why it exists: before this table, 16 of the 24 catalogued commands answered
// `--help` with "[gitguardex] Unknown option: --help" and a non-zero exit —
// the worst possible answer for any caller trying to discover the interface,
// and especially for an agent, which reads a non-zero exit as "the command
// failed" and has no other way to enumerate the flags.
//
// Single source of truth per command: a command that already prints good help
// of its own carries only `nativeHelp: true` here, so this table never
// restates (and never drifts from) text the command itself owns.
//
// `flags` is deliberately NOT the full parsed surface — `parseFinishArgs`
// alone accepts 39 flags. It is the subset worth naming first. The drift
// guard in test/command-help.test.js is one-directional: every flag named
// here must exist as a literal in src/, so the help cannot invent a flag.
// It does not require every parsed flag to be documented.
const CLI_COMMAND_HELP = {
  usage: { nativeHelp: true },
  context: { nativeHelp: true },
  onboard: { nativeHelp: true },
  pivot: { nativeHelp: true },
  switch: { nativeHelp: true },
  'shell-init': { nativeHelp: true },
  update: { nativeHelp: true },
  cleanup: { nativeHelp: true },
  locks: { nativeHelp: true },
  hook: { nativeHelp: true },
  protect: { nativeHelp: true },
  speckit: { nativeHelp: true },
  prompt: { nativeHelp: true },

  'mem-doctor': {
    usage: 'gx mem-doctor [--json]',
    summary: 'Read RAM, swap, memory pressure, and local heavy-job capacity without making changes.',
    flags: [['--json', 'Machine-readable report']],
    examples: ['gx mem-doctor', 'gx mem-doctor --json'],
  },
  queue: {
    usage: 'gx queue [--watch | --json]',
    summary: 'Show the heavy-job queue on this machine: what runs, what waits, and what each job waits for. Read-only.',
    flags: [
      ['--watch', 'Refresh every 2 seconds until Ctrl+C'],
      ['--json', 'Machine-readable report'],
    ],
    examples: ['gx queue', 'gx queue --watch'],
  },
  batch: {
    usage: 'gx batch [--max 5] [--base main] [--only 12,15] [--dry-run] [--json]',
    summary: 'Check several ready pull requests together once, then squash-merge them one after another. A red batch is split to find the one that breaks it.',
    flags: [
      ['--max <n>', 'At most this many in one batch (default 5)'],
      ['--base <branch>', 'The branch they go to (default: the base of this clone)'],
      ['--only <n,n>', 'Only these pull requests; they need the label too'],
      ['--dry-run', 'Show what would be checked and what is left out; push, check and merge nothing'],
      ['--json', 'The result as JSON on stdout, the progress on stderr'],
    ],
    examples: ['gx batch --dry-run', 'gx batch --only 12,15'],
    notes: [
      'Only pull requests with the label gx-ready (git config guardex.batchLabel) take part. Set it after the review and remove it on every push: the command cannot tell whether the newest commit was reviewed.',
      'The checks (guardex.landCheck) run in a fresh worktree, so each one installs its own dependencies: "npm ci && npm test". Before one that is red right on the base gets a red status, the base is checked alone; if that is not green either, nobody is blamed and it ends with 96.',
      'Every pull request it merges gets a green status first. Its name: the one gx merge-guard has for the repository, else guardex.landStatus, else gx/gate.',
      'When gx merge-guard has a gate command of its own for the repository, it writes nothing: only pull requests with a green status already take part. guardex.landStatus with the same name lets it write. A red status of another gate is never overwritten; that pull request is left out.',
      'guardex.landFocus commands for the paths of the batch run before the full checks. Exit 75, 78, 96, 124, 126, 127 or a signal is no result: nobody is blamed.',
      'Settings: guardex.landCheck, landFocus, landSerial, landStatus, landScriptsRunner, batchLabel, batchTries (default 4).',
    ],
  },
  ready: {
    usage: 'gx ready [--repo owner/name]... [--port N] [--no-open] [--json] [--lang en|hu]',
    summary: 'Open a local page of the open pull requests in plain words. Only one with a green proof on its newest commit has a merge button.',
    flags: [
      ['--repo <owner/name>', 'Show this repository; repeat it for several (default: the one of this folder)'],
      ['--port <n>', 'Listen on this port of 127.0.0.1 (default: a free one)'],
      ['--no-open', 'Only print the address, do not open the browser'],
      ['--json', 'Print the list once and end; exit 1 when GitHub did not answer'],
      ['--lang <en|hu>', 'Language of the page (default: the one of the browser, else English)'],
    ],
    examples: ['gx ready', 'gx ready --repo acme/shop --repo acme/api'],
    notes: [
      'The name of the status: the one gx merge-guard has for the repository, else guardex.landStatus for the one of this folder, else gx/gate.',
      'The printed address can merge while the command runs: keep it to yourself.',
      'The browser gets a private file in ${XDG_CACHE_HOME:-~/.cache}/gitguardex, else in the temporary folder. Nothing opened? Use the printed address.',
    ],
  },
  'merge-guard': {
    usage: 'gx merge-guard install|check|remove|status|add <owner/name>|drop <owner/name>',
    summary: 'Put a small guard before the gh in PATH. In the repositories you choose, a merge goes on only when the newest proof of its head commit is green, and only for that commit. Everything else reaches gh unchanged.',
    flags: [
      ['--dir <folder>', 'A folder of your own, earlier in PATH, when you cannot write to the folder of gh'],
      ['--replace', 'Take the place of another guard and keep its real gh'],
      ['--status <name>', 'The commit status that counts (default gx/gate)'],
      ['--gate <command>', 'What a refusal tells people to run before gh pr merge (default: gx land with guardex.landStatus, else the label and gx batch --only <n>)'],
      ['--json', 'Status for programs'],
    ],
    examples: ['gx merge-guard add acme/shop --gate "make gate"', 'gx merge-guard install', 'gx merge-guard check'],
    notes: [
      'gx land and gx batch write the status, or a script of the repository; without one of them every merge is refused. With a --gate of your own only that gate gives it: gx land and gx batch then just read it.',
      'It stops mistakes, not intent: only branch protection on GitHub is a real lock.',
    ],
  },
  land: {
    usage: 'gx land [options]',
    summary: 'Land the current branch: take in the base, run the checks of this clone and an independent review on the same commit at the same time, then open the PR and squash-merge exactly that commit. Branches that change a guardex.landSerial path go one after another.',
    flags: [
      ['--title <text>', 'Title of the pull request (default: from the commits)'],
      ['--body-file <file>', 'Text of the pull request'],
      ['--check <command>', 'One more command that has to pass, beside guardex.landCheck; can be repeated'],
      ['--reviewer <name>', 'codex or claude (default: guardex.landReviewer, then codex; in a Claude Code cloud session claude)'],
      ['--base <branch>', 'Land on this branch instead of the repo base'],
      ['--draft', 'Open a draft PR immediately; merge in the background only after the checks and the independent review are green. Report blockers on the PR'],
      ['--cloud', 'Submit a pinned draft. Set guardex.landCloud to claude for a detached FCC session (pnpm gate and Claude review), or host:/absolute/clone for SSH. Push updates to existing drafts explicitly.'],
      ['--receive', 'Server SSH endpoint: accept a draft into this dedicated clone’s persistent queue. Only grant SSH access to trusted submitters.'],
      ['--watch', 'Server timer: process one queued PR per invocation. Schedule every minute in a dedicated clone with gh, guardex.landCheck and the reviewer installed.'],
      ['--dispatch', 'Server timer: independent PR workers up to guardex.landWorkers (1–20, default 1), limited by available memory.'],
      ['--autofix', 'Allow isolated repairs. Server or clone guardex.landFixLimit: 1–3, default 1. Recheck and review every new commit.'],
      ['--dry-run', 'Print what would run'],
      ['--queue', 'Show who has the turn and who waits; with --json for scripts'],
    ],
    examples: [
      'gx land --title "Faster search" --body-file pr.md',
      'gx land --draft --title "Faster search" --body-file pr.md',
      'git config --add guardex.landCheck "npm test"',
      'git config --add guardex.landFocus "web npm run test:web"',
      'git config --add guardex.landSerial db/migrations',
      'git config guardex.landPrepare "node scripts/renumber-migration.mjs"',
    ],
    notes: [
      'Exit codes: 0 merged, 1 red check or review, 2 wrong use, 3 the branch needs work (conflict, or another gate says no), 78 local checks disabled (do not retry), 96 no result, run it again.',
      'With git config guardex.landStatus <name>, or when gx merge-guard has the repository, the result of the checks goes on GitHub as a commit status: green on exactly the checked commit right before the merge, red with the name of the command, without variables and credentials. No result writes nothing; 126 and 127 (the check could not run) are no result.',
      'When gx merge-guard has a gate command of its own for the repository, it writes nothing and merges only with a green status of that gate (else 3). git config guardex.landStatus with the same name lets it write. A red status of another gate is never overwritten and stops the merge with 3.',
      'While the checks and the review run it looks at an open PR once a minute, and stops them when it was merged or closed or got other commits.',
      'landFocus selects extra checks before the full gate. Format: <pathspec> <command>. Double-quote a pathspec containing spaces. Required landCheck commands are never replaced.',
      'Remote-only scripts/remote-check.sh runs locally only in a private checkout with scripts/ identical to the base. To send checks for other scripts/ changes to an authorized cloud instead: git config --local guardex.landScriptsRunner fcc-worker. The launcher itself must still match the base.',
      'Worktrees share a final merge queue. On remote-only machines use guardex.heavyRemote or scripts/remote-check.sh with a quoted check.',
    ],
  },
  overlap: {
    usage: 'gx overlap [word...] [--days <n>] [--base <branch>] [--json]',
    summary: 'List open branches in this clone that change the same files as the current one. With words: open branches about them (name, commit titles, paths). Read-only.',
    flags: [
      ['--days <n>', 'Only branches with a commit in the last n days (default 2)'],
      ['--base <branch>', 'Compare with this branch instead of the repo base'],
      ['--json', 'Machine-readable list'],
    ],
    examples: ['gx overlap', 'gx overlap google rank'],
  },
  'run-heavy': {
    usage: 'gx run-heavy -- <command> [args...]',
    summary: 'Wait for local RAM and a shared foreground job slot before running a command.',
    examples: ['gx run-heavy -- npm run build', 'gx run-heavy -- pnpm test'],
  },

  setup: {
    usage: 'gx setup [options]',
    summary: 'Install, repair, and verify the guardrails in a repo. Idempotent — safe to re-run.',
    flags: [
      ['--install-only', 'Install the managed surface without running the verify pass'],
      ['--repair', 'Repair drift only (same as `gx doctor`)'],
      ['--target <path>', 'Act on another repo instead of the current directory'],
      ['--current', 'Only this repo; do not walk into nested repos or submodules'],
      ['--recursive', 'Also set up nested repos found below the target'],
      ['--include-submodules', 'Also set up the repo\'s submodules'],
      ['--skip-speckit', 'Do not install the Spec Kit slash skills'],
      ['--dry-run', 'Print what would change without writing'],
      ['--json', 'Machine-readable result'],
    ],
    examples: ['gx setup', 'gx setup --repair', 'gx setup --target ../other-repo'],
  },

  doctor: {
    usage: 'gx doctor [options]',
    summary: 'Repair drift in the managed surface, then verify it. Auto-sandboxes when run on a protected base.',
    flags: [
      ['--target <path>', 'Act on another repo instead of the current directory'],
      ['--current', 'Only this repo; skip nested repos and submodules'],
      ['--json', 'Machine-readable result'],
      ['--dry-run', 'Report findings without repairing'],
      ['--keep-stale-locks', 'Do not reap file locks from abandoned worktrees'],
      ['--verbose-auto-finish', 'Full auto-finish detail instead of the compact summary'],
    ],
    examples: ['gx doctor', 'gx doctor --json', 'gx doctor --target ../other-repo'],
  },

  status: {
    usage: 'gx status [options]',
    summary: 'Report CLI + service health. Read-only — never modifies files.',
    flags: [
      ['--watch', 'Watch finish phase, elapsed time, last heartbeat, and wait reason'],
      ['--strict', 'Run the stricter scan instead of the health summary'],
      ['--verbose', 'Include per-check detail'],
      ['--target <path>', 'Act on another repo instead of the current directory'],
      ['--json', 'Machine-readable result'],
    ],
    examples: ['gx status', 'gx status --watch', 'gx status --watch --json'],
    notes: ['`gx` with no arguments opens the cockpit on a TTY and falls back to this on a pipe.'],
  },

  migrate: {
    usage: 'gx migrate [options]',
    summary: 'Convert a legacy repo-local install to the zero-copy, CLI-owned surface.',
    flags: [
      ['--target <path>', 'Act on another repo instead of the current directory'],
      ['--dry-run', 'Print the migration plan without applying it'],
      ['--force', 'Migrate even when the repo looks already migrated'],
    ],
    examples: ['gx migrate --dry-run', 'gx migrate'],
  },

  branch: {
    usage: 'gx branch <start|finish|merge> [options]',
    summary: 'The branch workflow surface: open an agent lane, land it, or merge overlapping lanes.',
    subcommands: [
      ['start "<task>" "<agent>"', 'Create an agent branch + isolated worktree and print its path'],
      ['finish', 'Commit, push, PR and merge the lane (see `gx finish`)'],
      ['merge', 'Merge overlapping agent branches through an integration lane (see `gx merge`)'],
    ],
    flags: [
      ['--base <branch>', 'Base the lane on this branch instead of the repo default'],
      ['--task-id <id>', 'Reuse an explicit task id in the branch name'],
      ['--print-name-only', 'Print the branch name and nothing else'],
      ['--target <path>', 'Act on another repo instead of the current directory'],
    ],
    examples: [
      'gx branch start "fix the pull latency" "claude"',
      'gx branch finish --branch agent/claude/my-lane --via-pr --wait-for-merge',
    ],
    notes: ['On a protected base, prefer `gx pivot` — it is one call and needs no bypass env var.'],
  },

  jobs: {
    usage: 'gx jobs [--json] [--local]',
    summary: 'Show cloud jobs and the last outcome per branch. Use --local on the worker.',
  },
  dashboard: {
    usage: 'gx dashboard [--json] [--local]',
    summary: 'Refresh jobs every five seconds in a terminal; one snapshot for JSON or pipes.',
  },
  ship: {
    usage: 'gx ship [options]',
    summary: 'Stage, commit, push, open a PR, wait for the merge, then clean up. Alias for '
      + '`finish --via-pr --wait-for-merge --cleanup --gate-review`.',
    flags: [
      ['--cloud', 'Hand off the clean, committed current branch via gx land --cloud and return on acknowledgement. Optional --autofix.'],
      ['--branch <agent/...>', 'Ship one named lane instead of the current one'],
      ['--commit-message <msg>', 'Use this commit message instead of the generated one'],
      ['--base <branch>', 'Target this base branch'],
      ['--no-gate-review', 'Do not wait for green CI in gx before the merge (the wait is ON by default)'],
      ['--no-context', 'Skip OpenViking context write-back'],
      ['--fast', 'Skip the gate and the preflight — use only on a lane you already verified'],
      ['--dry-run', 'Print the plan without pushing or merging'],
    ],
    examples: ['gx ship', 'gx ship --branch agent/claude/my-lane'],
    notes: [
      'One pass: push, PR, green CI, merge. No AI review runs; `gx pr-review --pr <n>` is there on request.',
      'Bare `gx finish --wait-for-merge` is fail-OPEN by comparison — prefer `ship` or `--gate-review`.',
    ],
  },

  finish: {
    usage: 'gx finish [options]',
    summary: 'Commit, PR and merge completed agent branches.',
    flags: [
      ['--branch <agent/...>', 'Finish one named lane'],
      ['--all', 'Finish every ready agent lane in the repo'],
      ['--via-pr', 'Land through a pull request instead of a direct merge'],
      ['--wait-for-merge', 'Block until the PR is merged'],
      ['--gate-review', 'Fail-closed gate: require green CI and a mergeable PR before merging'],
      ['--cleanup', 'Prune the branch and worktree after the merge'],
      ['--no-auto-commit', 'Refuse to commit for you; fail if the tree is dirty'],
      ['--no-context', 'Skip OpenViking context write-back'],
      ['--commit-message <msg>', 'Use this commit message'],
      ['--base <branch>', 'Target this base branch'],
      ['--dry-run', 'Print the plan without pushing or merging'],
    ],
    examples: [
      'gx finish --branch agent/claude/my-lane --via-pr --wait-for-merge --cleanup',
      'gx finish --all --dry-run',
    ],
    notes: ['`--wait-for-merge` alone does NOT gate the merge; add `--gate-review` or use `gx ship`.'],
  },

  merge: {
    usage: 'gx merge [options]',
    summary: 'Create or reuse an integration lane and merge overlapping agent branches into it.',
    flags: [
      ['--branch <agent/...>', 'Add this lane to the integration branch (repeatable)'],
      ['--agent <name>', 'Merge every lane owned by this agent'],
      ['--into <branch>', 'Use an existing integration branch'],
      ['--base <branch>', 'Base the integration lane on this branch'],
      ['--task <name>', 'Name the integration lane'],
      ['--target <path>', 'Act on another repo instead of the current directory'],
    ],
    examples: ['gx merge --agent claude', 'gx merge --branch agent/a/one --branch agent/b/two'],
  },

  sync: {
    usage: 'gx sync [options]',
    summary: 'Bring agent branches up to date with origin/<base>.',
    flags: [
      ['--base <branch>', 'Sync against this base instead of the repo default'],
      ['--branch <agent/...>', 'Sync one named lane'],
      ['--all-agent-branches', 'Sync every agent lane'],
      ['--check', 'Report what is behind without changing anything'],
      ['--ff-only', 'Refuse anything but a fast-forward'],
      ['--strategy <name>', 'Reconcile with this strategy instead of the default'],
      ['--allow-dirty', 'Sync even with uncommitted changes present'],
      ['--dry-run', 'Print the plan without moving any ref'],
      ['--json', 'Machine-readable result'],
    ],
    examples: ['gx sync --check', 'gx sync --all-agent-branches --ff-only'],
  },

  worktree: {
    usage: 'gx worktree <switch|hook|copy-ignored|prune|provision|approve-hooks|estimate|retry-cleanup|prune-artifacts> [options]',
    summary: 'The worktree surface: prune stale lanes, provision a new one, or measure disk cost.',
    subcommands: [
      ['switch', 'Select a worktree by branch, path or PR, or open the picker'],
      ['hook', 'Approve, run and inspect native worktree lifecycle hooks'],
      ['copy-ignored', 'Explicitly copy selected ignored files without overwriting targets'],
      ['prune', 'Remove worktrees whose branch is merged or abandoned'],
      ['provision', 'Provision a worktree for an existing branch'],
      ['approve-hooks', 'Approve the managed hooks inside a provisioned worktree'],
      ['estimate', 'Read-only tracked-blob size estimate for a new worktree'],
      ['retry-cleanup', 'Retry saved post-finish cleanup jobs (active/dirty/claimed lanes are preserved)'],
      ['prune-artifacts', 'Drop registered, unchanged logs and cache from completed runs'],
    ],
    flags: [
      ['--target <path>', 'Act on another repo instead of the current directory'],
      ['--dry-run', 'Print actions without removing anything'],
      ['--json', 'Machine-readable result (estimate)'],
    ],
    examples: ['gx worktree prune --dry-run', 'gx worktree estimate --json'],
  },

  agents: {
    usage: 'gx agents <subcommand> [options]',
    summary: 'Repo-scoped review and cleanup bots, plus the agent inbox and lane inspection.',
    subcommands: [
      ['status', 'Show the running bots and the agent lanes (the default with no subcommand)'],
      ['start', 'Start the review + cleanup bots for this repo (--cleanup-only: just the cleanup bot)'],
      ['stop', 'Stop them'],
      ['finish', 'Finish an agent lane by session or branch'],
      ['files', 'Show which files each lane has touched'],
      ['diff', 'Show one lane\'s diff'],
      ['locks', 'Show the file locks each lane holds'],
      ['jump', 'Open a terminal in a lane\'s worktree'],
      ['send', 'Send a message to another agent\'s inbox'],
      ['inbox', 'Read this agent\'s inbox'],
      ['ack', 'Acknowledge an inbox message'],
      ['set-status', 'Set this lane\'s status (waiting / done / free text)'],
      ['cleanup-sessions', 'Drop session records for lanes that no longer exist'],
    ],
    flags: [
      ['--json', 'Machine-readable result'],
      ['--target <path>', 'Act on another repo instead of the current directory'],
      ['--session <id>', 'Address one agent session'],
      ['--branch <agent/...>', 'Address one agent branch'],
      ['--dry-run', 'Print actions without applying them'],
      ['--cleanup-only', 'start: run only the cleanup bot (no token-spending review bot)'],
    ],
    examples: ['gx agents status --json', 'gx agents start --cleanup-only', 'gx agents files --branch agent/claude/my-lane'],
  },

  'pr-review': {
    usage: 'gx pr-review [options]',
    summary: 'Run a local Codex/Claude review of a pull request; post inline GitHub comments, '
      + 'write an artifact, or apply the fixes.',
    flags: [
      ['--pr <number>', 'Review this PR instead of the current branch\'s'],
      ['--provider <name>', 'Pin codex or claude (default: Codex, with Claude if Codex cannot launch)'],
      ['--pr-lens', 'Validate/render local PR Lens diagrams alongside findings (optional CLI)'],
      ['--no-pr-lens', 'Disable diagrams even when GUARDEX_REVIEW_PR_LENS=1'],
      ['--pr-lens-publish <url>', 'With --post, publish/update an existing GitHub Actions artifact link only; no review run'],
      ['--post', 'Post the findings as inline GitHub comments'],
      ['--no-post', 'Do not post anything (the default when writing an artifact)'],
      ['--artifact <path>', 'Write the findings to a file'],
      ['--output <path>', 'Exact alias for --artifact; both write the findings file'],
      ['--fix', 'Let the provider apply and commit the fixes'],
      ['--agent-quiet', 'Suppress verbose provider transcripts; keep results and errors'],
      ['--timeout-ms <n>', 'Give up on the provider after this long'],
      ['--target <path>', 'Act on another repo instead of the current directory'],
    ],
    examples: ['gx pr-review --pr 785 --post', 'gx pr-review --pr 785 --artifact review.md --no-post'],
    notes: [
      'Exits 0 even when it finds something — read the printed findings, not the exit code.',
      'To watch a PR with the review bot instead, that is `gx review --only-pr <n> --once`.',
      'PR Lens: install @coldtea/pr-lens-cli@0.6.1 (Node >=20.11); GUARDEX_PR_LENS_BIN overrides its path.',
      'GUARDEX_REVIEW_PR_LENS=1 enables diagrams for review gates too. Diagrams stay local even with --post.',
    ],
  },

  cockpit: {
    usage: 'gx cockpit [options]',
    summary: 'Create or attach to this repo\'s tmux/kitty cockpit session.',
    flags: [
      ['--backend <auto|kitty|tmux>', 'Force a terminal backend'],
      ['--target <path>', 'Act on another repo instead of the current directory'],
    ],
    examples: ['gx cockpit', 'gx cockpit --backend tmux'],
    notes: ['Interactive; needs a TTY. `gx` with no arguments opens it automatically on a TTY.'],
  },

  'install-agent-skills': {
    usage: 'gx install-agent-skills [options]',
    summary: 'Install the bundled GitGuardex skills for Codex and Claude Code in your home directory.',
    flags: [
      ['--dry-run', 'Preview the files that would change without writing them'],
      ['--force', 'Overwrite existing files that differ from the bundle'],
    ],
    examples: ['gx install-agent-skills --dry-run', 'gx install-agent-skills'],
    notes: [
      'Use $gitguardex in Codex or /gitguardex in Claude Code after installing.',
      'Existing custom files are preserved by default. Use gx setup separately to configure a repo.',
    ],
  },

  report: {
    usage: 'gx report <scorecard|session-severity> [options]',
    summary: 'Security and safety reports.',
    subcommands: [
      ['scorecard', 'OpenSSF scorecard for the repo'],
      ['session-severity', 'Severity summary for an agent session'],
    ],
    flags: [
      ['--repo <github.com/owner/repo>', 'Report on this repo'],
      ['--scorecard-json <path>', 'Read a scorecard JSON already on disk'],
      ['--output-dir <path>', 'Write the report here'],
      ['--json', 'Machine-readable result'],
      ['--target <path>', 'Act on another repo instead of the current directory'],
    ],
    examples: ['gx report scorecard --repo github.com/opencue/gitguardex'],
  },

  release: {
    usage: 'gx release [options]',
    summary: 'Create or update the current GitHub release with README-generated notes.',
    flags: [
      ['--title <text>', 'Release title'],
      ['--notes <path>', 'Use these notes instead of the generated ones'],
      ['--repo <owner/name>', 'Act on this repo'],
      ['--target <path>', 'Act on another repo instead of the current directory'],
    ],
    examples: ['gx release', 'gx release --title "v7.1.0"'],
  },

  help: {
    usage: 'gx help [command]',
    summary: 'List every command, or explain one.',
    flags: [
      ['--json', 'Emit the whole command catalog as JSON (with `gx --help --json`)'],
    ],
    examples: ['gx --help', 'gx --help --json', 'gx help finish', 'gx finish --help'],
  },

  version: {
    usage: 'gx version',
    summary: 'Print the GitGuardex version.',
    examples: ['gx version', 'gx --version'],
  },
};
const CLI_COMMAND_DESCRIPTIONS = CLI_COMMAND_GROUPS.flatMap((group) => group.commands);
const CLI_QUICKSTART_STEPS = [
  'gx setup',
  'gx branch start "<task>" "<agent>"',
  'gx branch finish --via-pr --wait-for-merge --cleanup',
];
const DEPRECATED_COMMAND_ALIASES = new Map([
  ['init', { target: 'setup', hint: 'gx setup' }],
  ['install', { target: 'setup', hint: 'gx setup --install-only' }],
  ['fix', { target: 'setup', hint: 'gx setup --repair' }],
  ['scan', { target: 'status', hint: 'gx status --strict' }],
  ['copy-prompt', { target: 'prompt', hint: 'gx prompt' }],
  ['copy-commands', { target: 'prompt', hint: 'gx prompt --exec' }],
  ['print-agents-snippet', { target: 'prompt', hint: 'gx prompt --snippet' }],
  ['review', { target: 'agents', hint: 'gx agents start (runs review + cleanup)' }],
]);
const AGENT_BOT_DESCRIPTIONS = [
  ['agents', 'Start/stop review + cleanup bots for this repo'],
];
const DOCTOR_AUTO_FINISH_DETAIL_LIMIT = 6;
const DOCTOR_AUTO_FINISH_BRANCH_LABEL_MAX = 72;
const DOCTOR_AUTO_FINISH_MESSAGE_MAX = 160;
const AI_SETUP_PART_ALIASES = new Map([
  ['task', 'task-loop'],
  ['loop', 'task-loop'],
  ['compact-commands', 'rtk'],
  ['command-compression', 'rtk'],
  ['token-commands', 'rtk'],
  ['compress', 'headroom'],
  ['compression', 'headroom'],
  ['headroom-mcp', 'headroom'],
  ['reviewbot', 'review-bot'],
  ['forksync', 'fork-sync'],
]);

function envFlagIsTruthy(raw) {
  const lowered = String(raw || '').trim().toLowerCase();
  return lowered === '1' || lowered === 'true' || lowered === 'yes' || lowered === 'on';
}

function isClaudeCodeSession(env = process.env) {
  return envFlagIsTruthy(env.CLAUDECODE) || Boolean(env.CLAUDE_CODE_SESSION_ID);
}

function defaultAgentWorktreeRelativeDir(env = process.env) {
  return isClaudeCodeSession(env) ? CLAUDE_WORKTREE_RELATIVE_DIR : CODEX_WORKTREE_RELATIVE_DIR;
}

const AI_SETUP_PARTS = [
  {
    name: 'install',
    label: 'Install',
    promptLines: [`${GLOBAL_INSTALL_COMMAND} && gh --version`],
    execLines: [GLOBAL_INSTALL_COMMAND, 'gh --version'],
  },
  {
    name: 'bootstrap',
    label: 'Bootstrap',
    promptLines: ['gx setup'],
    execLines: ['gx setup'],
  },
  {
    name: 'repair',
    label: 'Repair',
    promptLines: ['gx doctor'],
    execLines: ['gx doctor'],
  },
  {
    name: 'task-loop',
    label: 'Task loop',
    promptLines: [
      'gx branch start "<task>" "<agent>"',
      'then gx locks claim --branch "<agent-branch>" <file...> -> inspect once -> patch once -> verify once -> gx branch finish',
      'batch discovery, git/PR, and CI by phase; avoid repeated peeks or stdin loops',
      'checkpoint after each milestone: Task -> Done -> Current status -> Next; keep only the latest checkpoint(s) in active context',
      'summarize tool results, keep stdin/process chatter ephemeral, and keep execution log separate from reasoning context',
    ],
    execLines: [
      'gx branch start "<task>" "<agent>"',
      'gx locks claim --branch "<agent-branch>" <file...>',
    ],
  },
  {
    name: 'rtk',
    label: 'RTK command compression',
    promptLines: [
      'Prefer RTK wrappers for noisy shell discovery and verification when `rtk` is available; fall back to raw commands when missing.',
      'Files: `rtk ls .`, `rtk read <file>`, `rtk read <file> -l aggressive`, `rtk smart <file>`, `rtk find "<glob>" .`, `rtk grep "<pattern>" .`, `rtk diff <a> <b>`.',
      'Git/GitHub: `rtk git status`, `rtk git diff`, `rtk git log -n 10`, `rtk gh pr list`, `rtk gh pr view <id>`.',
      'Tests/build: `rtk test <cmd>`, `rtk err <cmd>`, `rtk jest`, `rtk vitest`, `rtk playwright test`, `rtk pytest`, `rtk cargo test`, `rtk tsc`, `rtk lint`.',
      'Use `rtk gain`, `rtk discover`, and `rtk session` to audit savings; use `rtk proxy <command>` only when raw passthrough is required.',
      'Do not wrap machine-readable commands with RTK when code parses stdout (`--porcelain`, `--json`, NUL-delimited output, or exact stdout contracts).',
    ],
  },
  {
    name: 'headroom',
    label: 'Headroom context compression',
    promptLines: [
      'When the headroom MCP/proxy is available, compress large blobs before they enter context; it is reversible (retrieve restores the original), so prefer it over truncating. Fall back to plain text when headroom is absent.',
      'Compress noisy `gx` output, long logs, and large file/diff dumps with headroom_compress; keep PR URLs, branch names, and file paths visible so you can still act on them.',
      'Pull a dropped detail back with headroom_retrieve <hash>; audit savings with headroom_stats.',
      'Runtime hook: set GUARDEX_COMPRESS_CMD="<filter>" so gx routes its own large narrative output (e.g. `gx prompt --snippet`) through your compressor; unset leaves output byte-for-byte unchanged.',
      'Do not compress machine-readable output (`--json`, `--porcelain`, NUL-delimited, exact stdout contracts) or any value you must use verbatim.',
    ],
  },
  {
    name: 'integrate',
    label: 'Integrate',
    promptLines: ['gx merge --branch <agent-a> --branch <agent-b>'],
    execLines: ['gx merge --branch <agent-a> --branch <agent-b>'],
  },
  {
    name: 'finish',
    label: 'Finish',
    promptLines: ['gx finish --all'],
    execLines: ['gx finish --all'],
  },
  {
    name: 'cleanup',
    label: 'Cleanup',
    promptLines: ['gx cleanup'],
    execLines: ['gx cleanup'],
  },
  {
    name: 'openspec',
    label: 'OpenSpec',
    promptLines: ['/opsx:propose -> /opsx:apply -> /opsx:archive'],
  },
  {
    name: 'protect',
    label: 'Protect',
    promptLines: ['gx protect add release staging'],
    execLines: ['gx protect add release staging'],
  },
  {
    name: 'sync',
    label: 'Sync',
    promptLines: ['gx sync --check && gx sync'],
    execLines: ['gx sync --check && gx sync'],
  },
  {
    name: 'review-bot',
    label: 'Review bot',
    promptLines: ['install https://github.com/apps/cr-gpt + set OPENAI_API_KEY'],
  },
  {
    name: 'fork-sync',
    label: 'Fork sync',
    promptLines: ['install https://github.com/apps/pull + cp .github/pull.yml.example .github/pull.yml'],
  },
];
const AI_SETUP_PARTS_BY_NAME = new Map(AI_SETUP_PARTS.map((part) => [part.name, part]));
const AI_SETUP_EXEC_PART_NAMES = AI_SETUP_PARTS
  .filter((part) => Array.isArray(part.execLines))
  .map((part) => part.name);

function normalizeAiSetupPartName(rawName) {
  const normalized = String(rawName || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');
  return AI_SETUP_PART_ALIASES.get(normalized) || normalized;
}

function listAiSetupPartNames(options = {}) {
  if (!options.execOnly) return AI_SETUP_PARTS.map((part) => part.name);
  return AI_SETUP_EXEC_PART_NAMES.slice();
}

function parseAiSetupPartNames(rawValue) {
  return String(rawValue || '')
    .split(',')
    .map((entry) => normalizeAiSetupPartName(entry))
    .filter(Boolean);
}

function resolveAiSetupParts(rawPartNames, options = {}) {
  const exec = Boolean(options.exec);
  const requestedPartNames = Array.isArray(rawPartNames) ? rawPartNames : [];
  const availablePartNames = listAiSetupPartNames();
  const execCapablePartNames = listAiSetupPartNames({ execOnly: true });
  const seen = new Set();
  const resolved = [];

  for (const rawName of requestedPartNames) {
    const name = normalizeAiSetupPartName(rawName);
    const part = AI_SETUP_PARTS_BY_NAME.get(name);
    if (!part) {
      throw new Error(
        `Unknown prompt part: ${rawName}. Available parts: ${availablePartNames.join(', ')}`,
      );
    }
    if (exec && !Array.isArray(part.execLines)) {
      throw new Error(
        `Prompt part '${name}' is not available with --exec. ` +
        `Exec-capable parts: ${execCapablePartNames.join(', ')}`,
      );
    }
    if (seen.has(name)) continue;
    seen.add(name);
    resolved.push(part);
  }

  return resolved;
}

function renderFullAiSetupPrompt() {
  const lines = ['GitGuardex (gx) setup checklist for Codex/Claude in this repo.', ''];
  const indentWidth = 18;

  AI_SETUP_PARTS.forEach((part, index) => {
    const [lead, ...tail] = part.promptLines;
    const prefix = `${index + 1}) ${part.label}:`;
    lines.push(`${prefix.padEnd(indentWidth)}${lead}`);
    tail.forEach((line) => lines.push(`${' '.repeat(indentWidth)}${line}`));
  });

  return `${lines.join('\n')}\n`;
}

function renderPartialAiSetupPrompt(parts) {
  return `${parts
    .map((part) => `${part.label}:\n${part.promptLines.join('\n')}`)
    .join('\n\n')}\n`;
}

function renderAiSetupCommands(parts) {
  return `${parts.flatMap((part) => part.execLines).join('\n')}\n`;
}

function renderAiSetupPrompt(options = {}) {
  const exec = Boolean(options.exec);
  const requestedPartNames = Array.isArray(options.parts) ? options.parts : [];
  if (requestedPartNames.length === 0) {
    return exec
      ? renderAiSetupCommands(resolveAiSetupParts(AI_SETUP_EXEC_PART_NAMES, { exec: true }))
      : renderFullAiSetupPrompt();
  }
  const parts = resolveAiSetupParts(requestedPartNames, { exec });
  return exec ? renderAiSetupCommands(parts) : renderPartialAiSetupPrompt(parts);
}

const AI_SETUP_PROMPT = renderAiSetupPrompt();
const AI_SETUP_COMMANDS = renderAiSetupPrompt({ exec: true });

const SCORECARD_RISK_BY_CHECK = {
  'Dangerous-Workflow': 'Critical',
  'Code-Review': 'High',
  Maintained: 'High',
  'Binary-Artifacts': 'High',
  'Dependency-Update-Tool': 'High',
  'Token-Permissions': 'High',
  Vulnerabilities: 'High',
  'Branch-Protection': 'High',
  Fuzzing: 'Medium',
  'Pinned-Dependencies': 'Medium',
  SAST: 'Medium',
  'Security-Policy': 'Medium',
  'CII-Best-Practices': 'Low',
  Contributors: 'Low',
  License: 'Low',
};

// ---------------------------------------------------------------------------
// Process-scoped memoization for idempotent git/gh probes.
//
// Many gx commands (notably `gx doctor`, `gx status`, preflight checks) ask
// git/gh the same read-only questions multiple times within a single Node
// process (current branch, remote URL, worktree list, config values, PR
// state). spawnSync is cheap individually but adds up across 20+ probes.
//
// Rules:
//   * Cache only idempotent reads. Strict allowlist below.
//   * Never cache writes, network mutations, or anything passing stdin.
//   * Lifetime = this Node process only (no disk cache, no TTL beyond the
//     process). A fresh `gx ...` invocation always starts cold.
//   * Honors GUARDEX_PROBE_TRACE=1 to print `[probe]` / `[probe-hit]` lines
//     on stderr so duplicate calls are observable.
//   * Honors GUARDEX_PROBE_CACHE=0 to disable the cache entirely
//     (escape hatch).
// ---------------------------------------------------------------------------

const PROBE_CACHE = new Map();
const PROBE_TRACE_ENABLED = (() => {
  const raw = String(process.env.GUARDEX_PROBE_TRACE || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
})();
const PROBE_CACHE_DISABLED = (() => {
  const raw = String(process.env.GUARDEX_PROBE_CACHE || '').trim().toLowerCase();
  return raw === '0' || raw === 'false' || raw === 'no' || raw === 'off';
})();

// Env vars that, if they differ between calls, must invalidate cache (because
// they change git/gh's actual answer). Most env doesn't matter for read probes
// so we deliberately key only on a small slice to keep cache hits high.
const PROBE_CACHE_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GH_HOST',
];

function envSubsetKey(envOverride) {
  const env = envOverride || process.env;
  const parts = [];
  for (const key of PROBE_CACHE_ENV_KEYS) {
    if (env[key] !== undefined) parts.push(`${key}=${env[key]}`);
  }
  return parts.join('');
}

// Strip a leading `-C <path>` (or `-c key=value`) pair from git args so we
// look at the real verb after global options.
function gitVerbAndRest(args) {
  if (!Array.isArray(args) || args.length === 0) return { verb: '', rest: [] };
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '-C' && i + 1 < args.length) {
      i += 2;
      continue;
    }
    if (a === '-c' && i + 1 < args.length) {
      i += 2;
      continue;
    }
    if (typeof a === 'string' && a.startsWith('-c') && a !== '-c') {
      i += 1;
      continue;
    }
    break;
  }
  return { verb: args[i] || '', rest: args.slice(i + 1) };
}

// A git command is cacheable only if its answer is invariant for the lifetime
// of the process under our own commands' behavior. Many git "reads"
// (`status`, `diff`, `for-each-ref`, `rev-list`, `ls-files`, `worktree list`,
// `branch --show-current`, `merge-base --is-ancestor`) can change mid-run
// because gx itself writes (commits, branch ops, worktree add/remove, config
// writes). Caching those would feed callers stale answers and break command
// flows. The narrow allowlist below intentionally covers only:
//   * filesystem geometry that git itself treats as fixed for a given repo
//     checkout (`rev-parse --show-toplevel|--git-common-dir|--git-dir|
//     --show-cdup|--show-superproject-working-tree|--is-inside-work-tree|
//     --is-bare-repository`)
//   * tool version banners (`--version`)
// Everything else falls through to a real spawn each time.
function gitIsCacheableRead(args) {
  const { verb, rest } = gitVerbAndRest(args);
  if (!verb) return false;

  if (verb === '--version' || verb === 'version') return true;

  if (verb === 'rev-parse') {
    // Allow ONLY the geometry-probe forms whose answer never depends on the
    // working-tree, ref state, or config. Concrete ref resolution
    // (`rev-parse HEAD`, `rev-parse --verify <ref>`) is intentionally NOT
    // cached because gx writes refs.
    for (const a of rest) {
      if (typeof a !== 'string') continue;
      if (a.startsWith('-')) {
        if (
          a === '--show-toplevel' ||
          a === '--git-common-dir' ||
          a === '--git-dir' ||
          a === '--show-cdup' ||
          a === '--show-superproject-working-tree' ||
          a === '--is-inside-work-tree' ||
          a === '--is-inside-git-dir' ||
          a === '--is-bare-repository' ||
          a === '--show-prefix'
        ) {
          // continue scanning to make sure no ref-probe is also present
          continue;
        }
        // Any other flag (--verify, --short, --abbrev-ref, etc.) means we're
        // resolving a ref, which is mutable.
        return false;
      }
      // Bare positional (e.g. a ref name) -> ref resolution, mutable.
      return false;
    }
    return rest.length > 0;
  }
  return false;
}

// gh probes that ARE safe to cache within a single process: only the version
// banner. Auth state can change (login/logout in another shell), PR state
// can change (a merge can land mid-poll). The instruction's allowlist
// included `gh auth status`, `gh api -X GET`, `gh pr view --json`, etc.;
// those are read-only from gh's side but their underlying truth shifts under
// gx's own writes (`gh pr create`, `gh pr merge`, `gh auth refresh`, server
// state). Within a single doctor sweep we explicitly want to re-query auth
// and PR state, so caching them would mask freshly-changed reality.
function ghIsCacheableRead(args) {
  if (!Array.isArray(args) || args.length === 0) return false;
  const verb = args[0] || '';
  if (verb === '--version' || verb === 'version') return true;
  return false;
}

function isCacheableSpawn(cmd, args, options) {
  if (PROBE_CACHE_DISABLED) return false;
  if (!cmd || typeof cmd !== 'string') return false;
  if (options && options.input !== undefined && options.input !== null) return false;
  // Pass-through if stdio is anything other than fully pipe/ignore (callers
  // that inherit stdio need the real child to print, not a cached payload).
  if (options && options.stdio && options.stdio !== 'pipe' && options.stdio !== 'ignore') {
    if (Array.isArray(options.stdio)) {
      for (const leg of options.stdio) {
        if (leg && leg !== 'pipe' && leg !== 'ignore' && leg !== null) return false;
      }
    } else {
      return false;
    }
  }
  const base = path.basename(cmd);
  if (base === 'git') return gitIsCacheableRead(args || []);
  if (base === 'gh' || base === 'ghx') return ghIsCacheableRead(args || []);
  if (base === 'which' || base === 'command' || base === 'type') {
    return Array.isArray(args) && args.length >= 1;
  }
  return false;
}

function probeTrace(prefix, cmd, args) {
  if (!PROBE_TRACE_ENABLED) return;
  try {
    process.stderr.write(`[${prefix}] ${cmd} ${(args || []).join(' ')}\n`);
  } catch {
    // Tracing must never break the probe.
  }
}

function cachedSpawn(cmd, args, options) {
  const cacheable = isCacheableSpawn(cmd, args, options);
  if (!cacheable) {
    probeTrace('probe', cmd, args);
    return cp.spawnSync(cmd, args, options);
  }
  const cwdKey = (options && options.cwd) || process.cwd();
  const envKey = options && options.env
    ? envSubsetKey({ ...process.env, ...options.env })
    : envSubsetKey(process.env);
  const key = `${cmd} ${JSON.stringify(args || [])} ${cwdKey} ${envKey}`;
  const cached = PROBE_CACHE.get(key);
  if (cached) {
    probeTrace('probe-hit', cmd, args);
    // Clone so callers that mutate the result don't poison the cache.
    return {
      pid: cached.pid,
      status: cached.status,
      signal: cached.signal,
      stdout: cached.stdout,
      stderr: cached.stderr,
      output: cached.output ? cached.output.slice() : cached.output,
      error: cached.error,
    };
  }
  probeTrace('probe', cmd, args);
  const result = cp.spawnSync(cmd, args, options);
  // Don't cache spawn errors (ENOENT etc.) — they may resolve on retry with a
  // different binary path.
  if (result && result.error) {
    return result;
  }
  PROBE_CACHE.set(key, {
    pid: result && result.pid,
    status: result && result.status,
    signal: result && result.signal,
    stdout: result && result.stdout,
    stderr: result && result.stderr,
    output: result && result.output,
    error: result && result.error,
  });
  return result;
}

module.exports = {
  fs,
  os,
  path,
  cp,
  cachedSpawn,
  PACKAGE_ROOT,
  CHECKOUT_ROOT,
  CLI_ENTRY_PATH,
  packageJsonPath,
  packageJson,
  TOOL_NAME,
  SHORT_TOOL_NAME,
  LEGACY_NAMES,
  GLOBAL_INSTALL_COMMAND,
  OPENSPEC_PACKAGE,
  CODEGRAPH_PACKAGE,
  OPENSRC_PACKAGE,
  OMC_PACKAGE,
  OMC_REPO_URL,
  COLONY_PACKAGE,
  NPX_BIN,
  GUARDEX_HOME_DIR,
  GLOBAL_TOOLCHAIN_SERVICES,
  GLOBAL_TOOLCHAIN_PACKAGES,
  OPTIONAL_LOCAL_COMPANION_TOOLS,
  resolveGithubCliBin,
  get GH_BIN() {
    if (_ghBin === undefined) _ghBin = resolveGithubCliBin();
    return _ghBin;
  },
  get REQUIRED_SYSTEM_TOOLS() {
    if (!_requiredSystemTools) {
      const ghBin = module.exports.GH_BIN;
      _requiredSystemTools = [
        {
          name: 'gh',
          displayName: ghBin === 'ghx' ? 'GitHub (ghx proxy)' : 'GitHub (gh)',
          command: ghBin,
          installHint: 'https://cli.github.com/',
        },
        {
          name: 'rtk',
          displayName: 'RTK (rtk)',
          command: RTK_BIN,
          installHint: 'Install RTK and ensure `rtk` is on PATH.',
        },
      ];
    }
    return _requiredSystemTools;
  },
  MAINTAINER_RELEASE_REPO,
  NPM_BIN,
  OPENSPEC_BIN,
  CODEGRAPH_BIN,
  SCORECARD_BIN,
  GIT_PROTECTED_BRANCHES_KEY,
  GIT_BASE_BRANCH_KEY,
  GIT_SYNC_STRATEGY_KEY,
  GUARDEX_REPO_TOGGLE_ENV,
  DEFAULT_PROTECTED_BRANCHES,
  DEFAULT_BASE_BRANCH,
  DEFAULT_SYNC_STRATEGY,
  DEFAULT_SHADOW_CLEANUP_IDLE_MINUTES,
  COMPOSE_HINT_FILES,
  TEMPLATE_ROOT,
  HOOK_NAMES,
  toDestinationPath,
  TEMPLATE_FILES,
  PACKAGE_ROOT_SOURCE_OVERRIDES,
  LEGACY_WORKFLOW_SHIM_SPECS,
  LEGACY_WORKFLOW_SHIMS,
  MANAGED_TEMPLATE_DESTINATIONS,
  MANAGED_TEMPLATE_SCRIPT_FILES,
  LEGACY_MANAGED_REPO_FILES,
  REQUIRED_MANAGED_REPO_FILES,
  LEGACY_MANAGED_PACKAGE_SCRIPTS,
  PACKAGE_SCRIPT_ASSETS,
  USER_LEVEL_SKILL_ASSETS,
  EXECUTABLE_RELATIVE_PATHS,
  CRITICAL_GUARDRAIL_PATHS,
  LOCK_FILE_RELATIVE,
  AGENTS_BOTS_STATE_RELATIVE,
  AGENTS_MARKER_START,
  AGENTS_MARKER_END,
  MONOREPO_MARKER_START,
  MONOREPO_MARKER_END,
  GITIGNORE_MARKER_START,
  GITIGNORE_MARKER_END,
  CODEX_WORKTREE_RELATIVE_DIR,
  CLAUDE_WORKTREE_RELATIVE_DIR,
  SHARED_VSCODE_SETTINGS_RELATIVE,
  REPO_SCAN_IGNORED_FOLDERS_SETTING,
  AGENT_WORKTREE_RELATIVE_DIRS,
  MANAGED_REPO_SCAN_IGNORED_FOLDERS,
  MANAGED_GITIGNORE_PATHS,
  REPO_SCAFFOLD_DIRECTORIES,
  OMX_SCAFFOLD_DIRECTORIES,
  OMX_SCAFFOLD_FILES,
  TARGETED_FORCEABLE_MANAGED_PATHS,
  COMMAND_TYPO_ALIASES,
  SUGGESTIBLE_COMMANDS,
  CLI_COMMAND_HELP,
  CLI_COMMAND_DESCRIPTIONS,
  CLI_COMMAND_GROUPS,
  CLI_QUICKSTART_STEPS,
  DEPRECATED_COMMAND_ALIASES,
  AGENT_BOT_DESCRIPTIONS,
  DOCTOR_AUTO_FINISH_DETAIL_LIMIT,
  DOCTOR_AUTO_FINISH_BRANCH_LABEL_MAX,
  DOCTOR_AUTO_FINISH_MESSAGE_MAX,
  envFlagIsTruthy,
  isClaudeCodeSession,
  defaultAgentWorktreeRelativeDir,
  listAiSetupPartNames,
  parseAiSetupPartNames,
  renderAiSetupPrompt,
  AI_SETUP_PROMPT,
  AI_SETUP_COMMANDS,
  SCORECARD_RISK_BY_CHECK,
};
