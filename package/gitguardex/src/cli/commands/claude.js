// `gx claude` — Claude Code integration commands.
//
// Subcommands:
//   gx claude install     install/update .claude/settings.json, hooks, slash
//                         commands, the gitguardex agent skill, and the abide
//                         rule hooks in the target repo. Idempotent.
//   gx claude check       diagnose Claude Code wiring (no mutations).
//   gx claude uninstall   remove gitguardex-managed Claude Code wiring.
//   gx claude doctor      alias for `check --fix`.
//
// This command makes a repo "Claude Code-ready" so the agent can pivot, claim
// files, open PRs, and follow the gitguardex contract without manual setup.

const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');
const { TOOL_NAME, SHORT_TOOL_NAME, CHECKOUT_ROOT, PACKAGE_ROOT } = require('../../context');
const { gitRun, resolveRepoRoot } = require('../../git');
const { requireValue } = require('../args');

const SETTINGS_REL = '.claude/settings.json';
const SESSION_END_COMMAND = `${SHORT_TOOL_NAME} locks session-end claude`;
const HOOKS_REL = '.claude/hooks';
const COMMANDS_REL = '.claude/commands';
const SKILLS_REL = '.claude/skills';
// Repo-scoped MCP registration for the gx radar and CodeGraph. Opt out with
// --no-mcp when a repository manages its own MCP surface.
const MCP_REL = '.mcp.json';
const MCP_SERVER_KEY = SHORT_TOOL_NAME;
const MCP_SERVER_SPECS = {
  [MCP_SERVER_KEY]: { command: SHORT_TOOL_NAME, args: ['mcp', 'serve'] },
  codegraph: { type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'] }
};

// Abide (github.com/coldteadotai/abide) compiles the repo's AGENTS.md /
// CLAUDE.md into a rubric and judges every edit against it from outside the
// agent's context window. gx installs the four hooks through the in-repo shim
// `.claude/hooks/abide_hook.js` (a managed hook file below), so the committed
// settings entry is the same on every machine; the shim finds the abide
// package at run time. Opt out with --no-abide. Shared runtime: src/abide.js.
const abide = require('../../abide');
const ABIDE_COMPILE_TIMEOUT_MS = 15 * 60_000;
const ABIDE_CALIBRATE_TIMEOUT_MS = 10 * 60_000;

const MANAGED_AGENT_SKILLS = [
  { name: 'gitguardex', source: [PACKAGE_ROOT, 'skills', 'gitguardex'] },
  { name: 'opensrc', source: [PACKAGE_ROOT, 'templates', 'codex', 'skills', 'opensrc'] }
];

const MANAGED_HOOK_FILES = [
  'skill_guard.py',
  'skill_activation.py',
  'agent_branch_advisor.py',
  'post_edit_tracker.py',
  'skill_tracker.py',
  // Shared module imported by agent_branch_advisor.py + post_edit_tracker.py
  // for live-session presence. Must ship with them or those hooks fail their
  // import (fail-open, but then presence is silently absent on target repos).
  '_session_presence.py',
  // What changed in the checkout and on GitHub since the agent last looked: src/git/awareness.js.
  'git_awareness.cjs',
  // Portable launcher for abide's rule hooks; finds @coldtea/abide at run time.
  'abide_hook.js'
];

const MANAGED_SLASH_COMMANDS = [
  'gx-act.md',
  'gx-doctor.md',
  'gx-finish.md',
  'gx-pivot.md',
  'gx-pr.md',
  'gx-setup.md',
  'gx-status.md'
];

const STOP_FINISH_COMMAND =
  'bash "${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}/scripts/agent-claude-stop-finish.sh"';
const GIT_AWARENESS_HOOK = 'git_awareness.cjs';
const GIT_AWARENESS_COMMAND = `node "\${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}/.claude/hooks/${GIT_AWARENESS_HOOK}"`;
// The hook's own watch ends five minutes earlier, so Claude Code never has to kill it.
const GIT_AWARENESS_WATCH_SEC = 4 * 3600;
const EXPECTED_HOOK_MATCHERS = {
  SessionStart: [
    'agent-stalled-report.sh',
    'agent_branch_advisor.py',
    'agent-claude-stop-finish.sh',
    GIT_AWARENESS_HOOK
  ],
  SessionEnd: [SESSION_END_COMMAND],
  UserPromptSubmit: ['skill_activation.py', 'agent_branch_advisor.py', GIT_AWARENESS_HOOK],
  PreToolUse: ['skill_guard.py'],
  PostToolUse: ['post_edit_tracker.py', 'skill_tracker.py', GIT_AWARENESS_HOOK],
  Stop: ['agent-claude-stop-finish.sh', GIT_AWARENESS_HOOK]
};

const TEMPLATE_DEFAULT_SETTINGS = {
  hooks: {
    SessionEnd: [
      {
        matcher: 'prompt_input_exit|logout|other',
        hooks: [{ type: 'command', command: SESSION_END_COMMAND, timeout: 3 }]
      }
    ],
    SessionStart: [
      {
        hooks: [
          { type: 'command', command: STOP_FINISH_COMMAND },
          {
            type: 'command',
            command:
              'bash "${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}/scripts/agent-stalled-report.sh"'
          },
          {
            type: 'command',
            command:
              'python3 "${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}/.claude/hooks/agent_branch_advisor.py"'
          },
          { type: 'command', command: GIT_AWARENESS_COMMAND }
        ]
      }
    ],
    UserPromptSubmit: [
      {
        hooks: [
          {
            type: 'command',
            command:
              'python3 "${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}/.claude/hooks/skill_activation.py"'
          },
          {
            type: 'command',
            command:
              'python3 "${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}/.claude/hooks/agent_branch_advisor.py"'
          },
          { type: 'command', command: GIT_AWARENESS_COMMAND }
        ]
      }
    ],
    PreToolUse: [
      {
        matcher: 'Bash|Edit|MultiEdit|Write|ApplyPatch|apply_patch|Patch',
        hooks: [
          {
            type: 'command',
            command:
              'python3 "${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}/.claude/hooks/skill_guard.py"'
          }
        ]
      }
    ],
    PostToolUse: [
      { matcher: 'Bash', hooks: [{ type: 'command', command: GIT_AWARENESS_COMMAND }] },
      {
        matcher: 'Edit|Write|MultiEdit',
        hooks: [
          {
            type: 'command',
            command:
              'python3 "${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}/.claude/hooks/post_edit_tracker.py"'
          }
        ]
      },
      {
        matcher: 'Skill',
        hooks: [
          {
            type: 'command',
            command:
              'python3 "${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}/.claude/hooks/skill_tracker.py"'
          }
        ]
      }
    ],
    Stop: [
      {
        hooks: [
          {
            type: 'command',
            command: STOP_FINISH_COMMAND
          },
          // Not in the background: a prompt that is already queued must find what this turn left.
          { type: 'command', command: GIT_AWARENESS_COMMAND },
          {
            type: 'command',
            // Ends at once unless `gx pr subscribe` asked to be woken.
            command: `${GIT_AWARENESS_COMMAND} watch`,
            async: true,
            asyncRewake: true,
            timeout: GIT_AWARENESS_WATCH_SEC
          }
        ]
      }
    ]
  }
};

function logInfo(msg) {
  console.log(`[${TOOL_NAME}] ${msg}`);
}
function logOk(msg) {
  console.log(`[${TOOL_NAME}] ✅ ${msg}`);
}
function logWarn(msg) {
  console.log(`[${TOOL_NAME}] ⚠️  ${msg}`);
}
function logError(msg) {
  console.error(`[${TOOL_NAME}] ❌ ${msg}`);
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`Failed to parse JSON at ${filePath}: ${error.message}`);
  }
}

function writeJson(filePath, value, { dryRun }) {
  const parent = path.dirname(filePath);
  if (!fs.existsSync(parent)) {
    if (!dryRun) fs.mkdirSync(parent, { recursive: true });
  }
  if (dryRun) return;
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function mergeHookGroupArrays(existingGroups, templateGroups) {
  // Each group looks like { matcher?, hooks: [{type, command}, ...] }.
  // We merge by matcher and by exact command string within hooks.
  const out = Array.isArray(existingGroups) ? deepClone(existingGroups) : [];
  for (const tplGroup of templateGroups) {
    const matcher = tplGroup.matcher || null;
    const targetGroup = out.find((g) => (g.matcher || null) === matcher);
    if (!targetGroup) {
      out.push(deepClone(tplGroup));
      continue;
    }
    targetGroup.hooks = Array.isArray(targetGroup.hooks) ? targetGroup.hooks : [];
    for (const tplHook of tplGroup.hooks || []) {
      const exists = targetGroup.hooks.find((h) => h.command === tplHook.command);
      if (!exists) targetGroup.hooks.push(deepClone(tplHook));
    }
  }
  return out;
}

function mergeSettings(existing, template) {
  const base = existing ? deepClone(existing) : {};
  base.hooks = base.hooks || {};
  for (const eventName of Object.keys(template.hooks)) {
    base.hooks[eventName] = mergeHookGroupArrays(base.hooks[eventName], template.hooks[eventName]);
  }
  return base;
}

function copyFileIfDifferent(srcPath, destPath, { dryRun }) {
  if (!fs.existsSync(srcPath)) {
    return { status: 'source-missing', dest: destPath };
  }
  const srcContent = fs.readFileSync(srcPath);
  if (fs.existsSync(destPath)) {
    const existing = fs.readFileSync(destPath);
    if (existing.equals(srcContent)) {
      return { status: 'unchanged', dest: destPath };
    }
    if (!dryRun) fs.writeFileSync(destPath, srcContent);
    return { status: 'updated', dest: destPath };
  }
  if (!dryRun) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, srcContent);
  }
  return { status: 'created', dest: destPath };
}

// A hook that is wired but not there makes Claude Code run a missing script on every prompt and tool call.
function missingSources(root = CHECKOUT_ROOT) {
  return [
    ...MANAGED_HOOK_FILES.map((name) => path.join(HOOKS_REL, name)),
    ...MANAGED_SLASH_COMMANDS.map((name) => path.join(COMMANDS_REL, name))
  ].filter((file) => !fs.existsSync(path.join(root, file)));
}

function installHooks(repoRoot, { dryRun }) {
  const results = [];
  for (const hookFile of MANAGED_HOOK_FILES) {
    const src = path.join(CHECKOUT_ROOT, HOOKS_REL, hookFile);
    const dest = path.join(repoRoot, HOOKS_REL, hookFile);
    const result = copyFileIfDifferent(src, dest, { dryRun });
    if (result.status === 'source-missing') continue;
    results.push({ hook: hookFile, ...result });
    if (!dryRun && fs.existsSync(dest)) {
      try {
        fs.chmodSync(dest, 0o755);
      } catch (_error) {
        // Ignore chmod failures (Windows, etc.)
      }
    }
  }
  return results;
}

function installSlashCommands(repoRoot, { dryRun }) {
  const results = [];
  for (const filename of MANAGED_SLASH_COMMANDS) {
    const src = path.join(CHECKOUT_ROOT, COMMANDS_REL, filename);
    const dest = path.join(repoRoot, COMMANDS_REL, filename);
    const result = copyFileIfDifferent(src, dest, { dryRun });
    if (result.status === 'source-missing') continue;
    results.push({ command: filename, ...result });
  }
  return results;
}

function installAgentSkills(repoRoot, { dryRun }) {
  const results = [];
  for (const skill of MANAGED_AGENT_SKILLS) {
    const srcDir = path.join(...skill.source);
    if (!fs.existsSync(srcDir)) {
      results.push({ skill: skill.name, status: 'source-missing' });
      continue;
    }
    const destDir = path.join(repoRoot, SKILLS_REL, skill.name);
    if (!dryRun) fs.mkdirSync(destDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir)) {
      const src = path.join(srcDir, entry);
      const dest = path.join(destDir, entry);
      if (fs.statSync(src).isDirectory()) continue;
      const result = copyFileIfDifferent(src, dest, { dryRun });
      results.push({ skill: `${skill.name}/${entry}`, ...result });
    }
  }
  return { status: 'ok', files: results };
}

function installSettings(repoRoot, { dryRun, force }) {
  const settingsPath = path.join(repoRoot, SETTINGS_REL);
  const existing = readJsonIfExists(settingsPath);
  const merged = force
    ? mergeSettings({}, TEMPLATE_DEFAULT_SETTINGS)
    : mergeSettings(existing, TEMPLATE_DEFAULT_SETTINGS);

  const before = existing ? JSON.stringify(existing) : '';
  const after = JSON.stringify(merged);

  if (before === after) {
    return { status: 'unchanged', path: settingsPath };
  }
  writeJson(settingsPath, merged, { dryRun });
  return {
    status: existing ? 'updated' : 'created',
    path: settingsPath
  };
}

function ensureSpeckitMarkers(repoRoot, { dryRun }) {
  // SPECKIT START/END markers in AGENTS.md / CLAUDE.md are managed by speckit;
  // we just confirm CLAUDE.md exists and is a symlink to AGENTS.md (or copy).
  const agentsMd = path.join(repoRoot, 'AGENTS.md');
  const claudeMd = path.join(repoRoot, 'CLAUDE.md');
  if (!fs.existsSync(agentsMd)) {
    return { status: 'no-agents-md', note: 'AGENTS.md not found; skipping CLAUDE.md sync.' };
  }
  let claudeStat = null;
  try {
    claudeStat = fs.lstatSync(claudeMd);
  } catch (_error) {
    claudeStat = null;
  }

  if (claudeStat && claudeStat.isSymbolicLink()) {
    const target = fs.readlinkSync(claudeMd);
    if (path.resolve(path.dirname(claudeMd), target) === path.resolve(agentsMd)) {
      return { status: 'symlink-ok' };
    }
    if (!dryRun) {
      fs.unlinkSync(claudeMd);
      fs.symlinkSync('AGENTS.md', claudeMd);
    }
    return { status: 'symlink-repaired' };
  }

  if (claudeStat && claudeStat.isFile()) {
    // Don't clobber a user's CLAUDE.md silently. Just note it.
    return {
      status: 'claude-md-not-symlink',
      note: 'CLAUDE.md exists as regular file; not modifying.'
    };
  }

  if (!dryRun) {
    try {
      fs.symlinkSync('AGENTS.md', claudeMd);
      return { status: 'symlink-created' };
    } catch (error) {
      // Fall back to a copy if symlink is unsupported.
      fs.copyFileSync(agentsMd, claudeMd);
      return { status: 'copy-created', note: `symlink failed (${error.code}); copied instead.` };
    }
  }
  return { status: 'would-create-symlink' };
}

function describeStatus(s) {
  if (s === 'unchanged') return '·';
  if (s === 'created') return '+';
  if (s === 'updated' || s === 'overwritten') return '~';
  if (s.startsWith('symlink')) return 's';
  return '?';
}

function mcpServerSpec() {
  return MCP_SERVER_SPECS[MCP_SERVER_KEY];
}

function mcpSpecsMatch(actual, desired) {
  return isDeepStrictEqual(actual, desired);
}

function conflictingMcpTransportFields(actual, desired) {
  const desiredType = desired.type || (desired.command ? 'stdio' : null);
  const conflicts = [];
  if (Object.prototype.hasOwnProperty.call(actual, 'type') && actual.type !== desiredType) {
    conflicts.push('type');
  }
  if (desiredType === 'stdio') {
    for (const key of ['url', 'headers']) {
      if (Object.prototype.hasOwnProperty.call(actual, key)) conflicts.push(key);
    }
  }
  return conflicts;
}

function mcpSpecCompatible(actual, desired) {
  return Boolean(
    actual &&
      typeof actual === 'object' &&
      !Array.isArray(actual) &&
      conflictingMcpTransportFields(actual, desired).length === 0 &&
      Object.entries(desired).every(([key, value]) => isDeepStrictEqual(actual[key], value))
  );
}

function missingManagedMcpServers(config) {
  return Object.entries(MCP_SERVER_SPECS)
    .filter(([key, desired]) => !mcpSpecCompatible(config?.mcpServers?.[key], desired))
    .map(([key]) => key);
}

function resolveMcpStatePath(repoRoot) {
  const result = gitRun(repoRoot, ['rev-parse', '--git-dir'], { allowFailure: true });
  if (result.status !== 0 || !result.stdout.trim()) {
    throw new Error(`Unable to resolve git metadata directory for ${repoRoot}`);
  }
  const gitDir = path.resolve(repoRoot, result.stdout.trim());
  return path.join(gitDir, 'guardex', 'claude-mcp-state.json');
}

function resolveMcpConfigLinkPath(statePath, filePath, location = 'git') {
  if (location === 'worktree') {
    return path.join(path.dirname(filePath), '.omx', 'state', 'claude-mcp-config-link');
  }
  return `${statePath}.config-link`;
}

function removeMcpOwnershipState(statePath, filePath) {
  const managedPaths = [
    statePath,
    resolveMcpConfigLinkPath(statePath, filePath, 'git'),
    resolveMcpConfigLinkPath(statePath, filePath, 'worktree')
  ];
  for (const managedPath of managedPaths) {
    if (fs.existsSync(managedPath)) fs.unlinkSync(managedPath);
  }
}

function replaceMcpConfigLink(filePath, statePath) {
  for (const location of ['git', 'worktree']) {
    const linkPath = resolveMcpConfigLinkPath(statePath, filePath, location);
    const temporaryPath = `${linkPath}.tmp-${process.pid}`;
    try {
      fs.mkdirSync(path.dirname(linkPath), { recursive: true });
      if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
      fs.linkSync(filePath, temporaryPath);
      fs.renameSync(temporaryPath, linkPath);
      const otherLocation = location === 'git' ? 'worktree' : 'git';
      const otherPath = resolveMcpConfigLinkPath(statePath, filePath, otherLocation);
      if (fs.existsSync(otherPath)) fs.unlinkSync(otherPath);
      return location;
    } catch {
      if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
    }
  }
  return null;
}

function mcpStateMatchesConfig(state, filePath, statePath) {
  const linkPath = resolveMcpConfigLinkPath(statePath, filePath, state?.configLink);
  if (
    state?.version !== 2 ||
    !['git', 'worktree'].includes(state.configLink) ||
    !fs.existsSync(filePath) ||
    !fs.existsSync(linkPath)
  )
    return false;
  const configStat = fs.statSync(filePath);
  const linkStat = fs.statSync(linkPath);
  return Boolean(configStat.dev === linkStat.dev && configStat.ino === linkStat.ino);
}

// Register the read-only `gx mcp` server in the target repo's .mcp.json so any
// agent there can call list_agents / who_owns / my_context. Merges into an
// existing .mcp.json without disturbing other servers; idempotent.
function installMcpServer(repoRoot, { dryRun, linkConfig = replaceMcpConfigLink }) {
  const filePath = path.join(repoRoot, MCP_REL);
  const statePath = resolveMcpStatePath(repoRoot);
  const fileExisted = fs.existsSync(filePath);
  const originalContents = fileExisted ? fs.readFileSync(filePath) : null;
  const config = fileExisted ? readJsonIfExists(filePath) : {};
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`${MCP_REL} must contain a JSON object`);
  }
  if (config.mcpServers == null) config.mcpServers = {};
  else if (typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)) {
    throw new Error(`${MCP_REL} has a non-object mcpServers value`);
  }
  const existingState = readJsonIfExists(statePath);
  const missingServers = missingManagedMcpServers(config);
  if (missingServers.length === 0) {
    if (!dryRun && (!existingState || !mcpStateMatchesConfig(existingState, filePath, statePath))) {
      removeMcpOwnershipState(statePath, filePath);
      writeJson(statePath, { version: 2, configLink: null, servers: {} }, { dryRun: false });
    }
    return { status: 'unchanged', dest: filePath };
  }

  const hadManagedServer = Object.keys(MCP_SERVER_SPECS).some((key) => config.mcpServers[key]);
  // A missing .mcp.json means any surviving ownership state is stale. Start a
  // fresh record instead of restoring definitions from an earlier config.
  const state = (fileExisted &&
  existingState &&
  mcpStateMatchesConfig(existingState, filePath, statePath)
    ? existingState
    : null) || { version: 2, configLink: null, servers: {} };
  state.servers = state.servers || {};
  for (const [key, desired] of Object.entries(MCP_SERVER_SPECS)) {
    const isLegacyGx =
      key === MCP_SERVER_KEY &&
      !existingState &&
      !state.servers[key] &&
      mcpSpecsMatch(config.mcpServers[key], desired);
    if (!missingServers.includes(key) && !isLegacyGx) continue;
    const hadPrevious = !isLegacyGx && Object.prototype.hasOwnProperty.call(config.mcpServers, key);
    state.servers[key] = {
      hadPrevious,
      ...(hadPrevious ? { previous: deepClone(config.mcpServers[key]) } : {})
    };
    if (!isLegacyGx) {
      const current = config.mcpServers[key];
      const compatibleFields =
        current && typeof current === 'object' && !Array.isArray(current) ? deepClone(current) : {};
      for (const field of conflictingMcpTransportFields(compatibleFields, desired)) {
        delete compatibleFields[field];
      }
      config.mcpServers[key] = {
        ...compatibleFields,
        ...deepClone(desired)
      };
    }
  }

  const status = hadManagedServer ? 'updated' : fileExisted ? 'merged' : 'created';
  if (!dryRun) {
    writeJson(filePath, config, { dryRun: false });
    state.version = 2;
    const configLink = linkConfig(filePath, statePath);
    if (configLink) {
      state.configLink = configLink;
      writeJson(statePath, state, { dryRun: false });
    } else {
      if (fileExisted) fs.writeFileSync(filePath, originalContents);
      else fs.unlinkSync(filePath);
      if (!existingState || !mcpStateMatchesConfig(existingState, filePath, statePath)) {
        removeMcpOwnershipState(statePath, filePath);
      }
      return { status: 'ownership-unavailable', dest: filePath };
    }
  }
  return { status, dest: filePath, state: statePath };
}

// Restore the MCP values captured by installMcpServer. A server without a
// matching ownership record is user-owned and must never be removed.
function uninstallMcpServer(repoRoot, { dryRun }) {
  const filePath = path.join(repoRoot, MCP_REL);
  const statePath = resolveMcpStatePath(repoRoot);
  const config = readJsonIfExists(filePath);
  const state = readJsonIfExists(statePath);
  if (!state || !state.servers) {
    const legacyGx = config?.mcpServers?.[MCP_SERVER_KEY];
    if (!mcpSpecsMatch(legacyGx, MCP_SERVER_SPECS[MCP_SERVER_KEY])) {
      if (!dryRun) removeMcpOwnershipState(statePath, filePath);
      return { status: 'absent', dest: filePath };
    }
    delete config.mcpServers[MCP_SERVER_KEY];
    const removeConfig =
      Object.keys(config.mcpServers).length === 0 && Object.keys(config).length === 1;
    if (!dryRun) {
      if (removeConfig) fs.unlinkSync(filePath);
      else writeJson(filePath, config, { dryRun: false });
      removeMcpOwnershipState(statePath, filePath);
    }
    return { status: removeConfig ? 'removed' : 'pruned', dest: filePath };
  }
  if (!config || !config.mcpServers) {
    if (!dryRun) removeMcpOwnershipState(statePath, filePath);
    return { status: 'absent', dest: filePath };
  }
  if (!mcpStateMatchesConfig(state, filePath, statePath)) {
    if (!dryRun) removeMcpOwnershipState(statePath, filePath);
    return { status: 'preserved', dest: filePath };
  }

  let changed = false;
  for (const [key, ownership] of Object.entries(state.servers)) {
    const desired = MCP_SERVER_SPECS[key];
    if (!desired) continue;
    const previous =
      ownership.hadPrevious &&
      ownership.previous &&
      typeof ownership.previous === 'object' &&
      !Array.isArray(ownership.previous)
        ? deepClone(ownership.previous)
        : {};
    for (const field of conflictingMcpTransportFields(previous, desired)) {
      delete previous[field];
    }
    const installed = { ...previous, ...desired };
    if (!mcpSpecsMatch(config.mcpServers[key], installed)) continue;
    if (ownership.hadPrevious) {
      config.mcpServers[key] = deepClone(ownership.previous);
    } else {
      delete config.mcpServers[key];
    }
    changed = true;
  }

  const removeConfig =
    changed && Object.keys(config.mcpServers).length === 0 && Object.keys(config).length === 1;
  if (!dryRun) {
    if (removeConfig) fs.unlinkSync(filePath);
    else if (changed) writeJson(filePath, config, { dryRun: false });
    removeMcpOwnershipState(statePath, filePath);
  }
  return { status: removeConfig ? 'removed' : changed ? 'pruned' : 'preserved', dest: filePath };
}

function abideHooksStatus(repoRoot) {
  const settings = readJsonIfExists(path.join(repoRoot, SETTINGS_REL));
  const entries = abide.abideHookEntries(settings);
  const present = Object.keys(entries);
  const shimEvents = present.filter((e) => entries[e].some((entry) => entry.shim));
  const missingEvents = abide.ABIDE_HOOK_EVENTS.filter((e) => !shimEvents.includes(e));
  // Entries abide's own installer wrote: an absolute path that only works on
  // the machine that ran it. Install migrates them to the shim.
  const legacyScripts = [
    ...new Set(
      present
        .flatMap((e) => entries[e].filter((entry) => !entry.shim).map((entry) => entry.script))
        .filter(Boolean)
    )
  ];
  const staleScripts = legacyScripts.filter((script) => !fs.existsSync(script));
  const shimPath = path.join(repoRoot, abide.ABIDE_SHIM_REL);
  return {
    present,
    shimEvents,
    missingEvents,
    legacyScripts,
    staleScripts,
    shimFileExists: fs.existsSync(shimPath)
  };
}

function ensureAbideGitignore(repoRoot, { dryRun }) {
  const dir = path.join(repoRoot, abide.ABIDE_DIR_REL);
  const target = path.join(dir, '.gitignore');
  const wanted = ['events.jsonl', 'compile-skill.md'];
  let existing = [];
  try {
    existing = fs
      .readFileSync(target, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  } catch (_error) {
    existing = [];
  }
  const missing = wanted.filter((entry) => !existing.includes(entry));
  if (missing.length === 0) return false;
  if (!dryRun) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(target, `${[...existing, ...missing].join('\n')}\n`);
  }
  return true;
}

// Make sure the shim can find abide here; warm the npx cache when it cannot.
function ensureAbidePackage(repoRoot) {
  const found = abide.resolveShimPackageDir(repoRoot);
  if (found) return { packageDir: found };
  const fetched = abide.runAbide(repoRoot, ['help']);
  if (fetched.status === 'unavailable') {
    return {
      packageDir: null,
      note: `neither 'abide' nor 'npx' on PATH; hooks stay silent until 'npm i -g ${abide.ABIDE_PACKAGE}'`
    };
  }
  if (fetched.status !== 'ok') {
    return {
      packageDir: null,
      note: `could not fetch ${abide.ABIDE_PACKAGE}: ${abide.summarizeAbideOutput(fetched)}`
    };
  }
  const after = abide.resolveShimPackageDir(repoRoot);
  return after
    ? { packageDir: after, via: fetched.via }
    : {
        packageDir: null,
        note: `${abide.ABIDE_PACKAGE} was fetched but the shim cannot see it; set GUARDEX_ABIDE_PACKAGE_DIR`
      };
}

function abideSelfTest(repoRoot) {
  const result = cp.spawnSync(
    process.execPath,
    [path.join(repoRoot, abide.ABIDE_SHIM_REL), 'session-start'],
    {
      cwd: repoRoot,
      input: '{}',
      encoding: 'utf8',
      timeout: 15_000
    }
  );
  return !result.error && result.status === 0;
}

function installAbide(repoRoot, { dryRun, noAbide }) {
  const settingsPath = path.join(repoRoot, SETTINGS_REL);
  if (noAbide) return { status: 'skipped', dest: settingsPath };

  const before = abideHooksStatus(repoRoot);
  const migrate = before.legacyScripts.length > 0;
  const wire = before.missingEvents.length > 0 || migrate;
  const gitignoreChange = ensureAbideGitignore(repoRoot, { dryRun: true });
  if (!wire && !gitignoreChange) {
    // Already wired (a fresh clone of a wired repo, or a rerun): the only
    // thing that can still be missing is the package on this machine.
    const packageDir = abide.resolveShimPackageDir(repoRoot);
    if (packageDir) return { status: 'unchanged', dest: settingsPath, packageDir };
    if (dryRun) return { status: 'would-fetch', dest: settingsPath, packageDir: null };
    const pkg = ensureAbidePackage(repoRoot);
    return {
      status: pkg.packageDir ? 'fetched' : 'unchanged',
      dest: settingsPath,
      packageDir: pkg.packageDir,
      ...(pkg.via ? { via: pkg.via } : {}),
      ...(pkg.note ? { note: pkg.note } : {})
    };
  }
  if (dryRun)
    return {
      status: migrate ? 'would-migrate' : wire ? 'would-install' : 'would-update',
      dest: settingsPath
    };

  if (wire) {
    // Drop every abide entry (upstream absolute ones included), then merge the
    // shim entries in, so the outcome never depends on what was there.
    uninstallAbide(repoRoot, { dryRun: false, keepShim: true });
    const settings = readJsonIfExists(settingsPath);
    writeJson(settingsPath, mergeSettings(settings, abide.abideSettingsTemplate()), {
      dryRun: false
    });
  }
  ensureAbideGitignore(repoRoot, { dryRun: false });

  const pkg = ensureAbidePackage(repoRoot);
  if (!abideSelfTest(repoRoot)) {
    return {
      status: 'failed',
      dest: settingsPath,
      note: `the shim at ${abide.ABIDE_SHIM_REL} did not run cleanly`
    };
  }
  const after = abideHooksStatus(repoRoot);
  if (after.missingEvents.length > 0 || after.legacyScripts.length > 0) {
    return {
      status: 'failed',
      dest: settingsPath,
      note: `${SETTINGS_REL} still lacks shim hooks for: ${after.missingEvents.join(', ') || 'none'}; legacy entries left: ${after.legacyScripts.length}`
    };
  }
  return {
    status: migrate ? 'migrated' : wire ? 'installed' : 'updated',
    dest: settingsPath,
    packageDir: pkg.packageDir,
    ...(pkg.via ? { via: pkg.via } : {}),
    ...(pkg.note ? { note: pkg.note } : {})
  };
}

// `abide compile` runs a headless Claude Code turn that reads the instruction
// files and writes .abide/rubric.json, so the first interactive session does
// not spend its first turn compiling.
function compileAbideRubric(repoRoot, { dryRun }) {
  const rubric = abide.rubricStatus(repoRoot);
  if (rubric.status === 'fresh') return { status: 'fresh', rules: rubric.rules };
  if (!abide.abideKeySource(repoRoot)) return { status: 'no-key' };
  if (dryRun) return { status: 'would-compile', reason: rubric.status };
  const result = abide.runAbide(repoRoot, ['compile'], {
    stdio: 'inherit',
    timeoutMs: ABIDE_COMPILE_TIMEOUT_MS
  });
  if (result.status !== 'ok') {
    return {
      status: 'failed',
      note:
        result.status === 'unavailable'
          ? 'abide is not installed'
          : `${result.label} exited ${result.exitCode}`
    };
  }
  const after = abide.rubricStatus(repoRoot);
  return after.status === 'fresh'
    ? { status: 'compiled', rules: after.rules }
    : { status: 'failed', note: `rubric is ${after.status} after compile` };
}

// `abide calibrate --json` scores every model rule against recent git history
// and marks the ones that never decide. Costs Jev calls, so it is opt-in.
function calibrateAbideRules(repoRoot) {
  const result = abide.runAbide(repoRoot, ['calibrate', '--json'], {
    timeoutMs: ABIDE_CALIBRATE_TIMEOUT_MS
  });
  if (result.status !== 'ok') {
    return {
      status: 'failed',
      note:
        result.status === 'unavailable'
          ? 'abide is not installed'
          : `${result.label} failed: ${abide.summarizeAbideOutput(result)}`
    };
  }
  const jsonLine = result.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'))
    .pop();
  try {
    const parsed = JSON.parse(jsonLine || '');
    return {
      status: 'ok',
      hunks: parsed.hunks || 0,
      weak: Array.isArray(parsed.weak) ? parsed.weak : [],
      noisy: Array.isArray(parsed.noisy) ? parsed.noisy : []
    };
  } catch (_error) {
    return { status: 'failed', note: `${result.label} produced no JSON` };
  }
}

// Drop only the entries abide wrote (upstream and shim); the rubric under
// .abide/ stays, exactly like `abide uninstall claude --project`.
function uninstallAbide(repoRoot, { dryRun, keepShim = false }) {
  const settingsPath = path.join(repoRoot, SETTINGS_REL);
  const settings = readJsonIfExists(settingsPath);
  if (!settings || !settings.hooks) return { status: 'absent', dest: settingsPath };
  let removed = 0;
  for (const eventName of Object.keys(settings.hooks)) {
    const groups = (settings.hooks[eventName] || [])
      .map((group) => {
        const kept = (group.hooks || []).filter(
          (h) =>
            !abide.isAbideHookCommand(h.command) || (keepShim && abide.isShimCommand(h.command))
        );
        removed += (group.hooks || []).length - kept.length;
        return { ...group, hooks: kept };
      })
      .filter((group) => group.hooks.length > 0);
    if (groups.length === 0) delete settings.hooks[eventName];
    else settings.hooks[eventName] = groups;
  }
  if (removed === 0) return { status: 'absent', dest: settingsPath };
  if (!dryRun) writeJson(settingsPath, settings, { dryRun: false });
  return { status: 'pruned', dest: settingsPath, removed };
}

function runInstall(rawArgs) {
  const opts = parseInstallArgs(rawArgs);
  const repoRoot = resolveRepoRoot(opts.target);
  logInfo(`Installing Claude Code integration into ${repoRoot}${opts.dryRun ? ' (dry-run)' : ''}`);
  const missing = missingSources();
  if (missing.length > 0) {
    logError(
      `Nothing was changed: this ${TOOL_NAME} installation lacks ${missing.join(', ')}. Install a newer version.`
    );
    process.exitCode = 1;
    return;
  }

  const settingsResult = installSettings(repoRoot, opts);
  const hookResults = installHooks(repoRoot, opts);
  const slashResults = installSlashCommands(repoRoot, opts);
  const skillResult = installAgentSkills(repoRoot, opts);
  const mcpResult = opts.noMcp
    ? { status: 'skipped', dest: path.join(repoRoot, MCP_REL) }
    : installMcpServer(repoRoot, opts);
  const symlinkResult = ensureSpeckitMarkers(repoRoot, opts);
  // After settings + symlink: abide merges into the settings file we just
  // wrote and needs AGENTS.md / CLAUDE.md on disk to find any rules.
  const abideResult = installAbide(repoRoot, opts);
  const compileResult = opts.compile && !opts.noAbide ? compileAbideRubric(repoRoot, opts) : null;

  // Summary
  const summarize = (label, items, key) => {
    if (!items.length) return;
    logInfo(`${label}:`);
    for (const item of items) {
      console.log(`  ${describeStatus(item.status)} ${item[key]} (${item.status})`);
    }
  };

  logInfo(`settings: ${settingsResult.status}`);
  summarize('hooks', hookResults, 'hook');
  summarize('slash commands', slashResults, 'command');
  if (skillResult.status === 'ok') {
    summarize('agent skills', skillResult.files, 'skill');
  }
  logInfo(`mcp server (${MCP_REL}): ${mcpResult.status}`);
  logInfo(
    `CLAUDE.md symlink: ${symlinkResult.status}${symlinkResult.note ? ` (${symlinkResult.note})` : ''}`
  );
  const abideLine =
    `abide rule hooks: ${abideResult.status}` +
    `${abideResult.packageDir ? ` (${abide.ABIDE_PACKAGE} at ${abideResult.packageDir})` : ''}` +
    `${abideResult.note ? ` (${abideResult.note})` : ''}`;
  if (abideResult.status === 'failed' || abideResult.note) logWarn(abideLine);
  else logInfo(abideLine);
  if (compileResult) {
    const compileLine =
      `abide rubric: ${compileResult.status}` +
      `${compileResult.rules !== undefined ? ` (${compileResult.rules} rules)` : ''}` +
      `${compileResult.note ? ` (${compileResult.note})` : ''}` +
      `${compileResult.status === 'no-key' ? ` (run 'abide login' first)` : ''}`;
    if (compileResult.status === 'failed' || compileResult.status === 'no-key')
      logWarn(compileLine);
    else logInfo(compileLine);
  }

  if (opts.json) {
    process.stdout.write(
      JSON.stringify(
        {
          repoRoot,
          settings: settingsResult,
          hooks: hookResults,
          slashCommands: slashResults,
          skill: skillResult,
          mcp: mcpResult,
          symlink: symlinkResult,
          abide: abideResult,
          ...(compileResult ? { abideCompile: compileResult } : {}),
          dryRun: opts.dryRun
        },
        null,
        2
      ) + '\n'
    );
    return;
  }

  if (!opts.dryRun) {
    if (mcpResult && mcpResult.status === 'ownership-unavailable') {
      logWarn(
        `MCP server registration skipped — ${MCP_REL} already exists and ` +
          'ownership could not be claimed (another tool owns it). ' +
          "The rest of the wiring is in place, but MCP tools won't be available until " +
          `the file is free. Remove or relocate ${MCP_REL} and re-run to register.`
      );
    } else {
      logOk('Claude Code wiring is in place.');
    }
    logInfo(
      `Next: run '${SHORT_TOOL_NAME} status' to verify and '${SHORT_TOOL_NAME} pivot "<task>" "claude-<name>"' to start work.`
    );
  }
}

function runCheck(rawArgs) {
  const opts = parseInstallArgs(rawArgs);
  const repoRoot = resolveRepoRoot(opts.target);
  const issues = [];

  const settingsPath = path.join(repoRoot, SETTINGS_REL);
  let settings = null;
  try {
    settings = readJsonIfExists(settingsPath);
  } catch (error) {
    issues.push({ severity: 'error', kind: 'settings-parse', message: error.message });
  }
  if (!settings) {
    issues.push({
      severity: 'error',
      kind: 'settings-missing',
      message: `${SETTINGS_REL} not found. Run '${SHORT_TOOL_NAME} claude install'.`
    });
  } else {
    const hooks = settings.hooks || {};
    for (const eventName of Object.keys(EXPECTED_HOOK_MATCHERS)) {
      const groups = hooks[eventName] || [];
      const commands = groups.flatMap((g) => (g.hooks || []).map((h) => h.command || ''));
      const expected = EXPECTED_HOOK_MATCHERS[eventName];
      const missing = expected.filter((needle) => !commands.some((cmd) => cmd.includes(needle)));
      for (const m of missing) {
        issues.push({
          severity: 'warning',
          kind: 'hook-missing',
          event: eventName,
          message: `${eventName} hook missing reference to ${m}`
        });
      }
    }
  }

  for (const hook of MANAGED_HOOK_FILES) {
    const hookPath = path.join(repoRoot, HOOKS_REL, hook);
    if (!fs.existsSync(hookPath)) {
      issues.push({
        severity: 'error',
        kind: 'hook-file-missing',
        message: `${HOOKS_REL}/${hook} missing`
      });
    } else {
      try {
        const mode = fs.statSync(hookPath).mode & 0o777;
        if ((mode & 0o111) === 0 && process.platform !== 'win32') {
          issues.push({
            severity: 'warning',
            kind: 'hook-not-executable',
            message: `${HOOKS_REL}/${hook} is not executable`
          });
        }
      } catch (_error) {
        // ignore
      }
    }
  }

  // MCP registration check
  const mcpConfig = readJsonIfExists(path.join(repoRoot, MCP_REL));
  const missingMcpServers = missingManagedMcpServers(mcpConfig);
  if (missingMcpServers.length > 0) {
    issues.push({
      severity: 'warning',
      kind: 'mcp-missing',
      message: `${MCP_REL} does not register managed MCP server(s): ${missingMcpServers.join(', ')} (run '${SHORT_TOOL_NAME} claude install', or install --no-mcp to skip).`
    });
  }

  // Abide check: hooks present, hook script still on this machine, key on hand.
  if (!opts.noAbide) {
    const hooks = abideHooksStatus(repoRoot);
    const install = `run '${SHORT_TOOL_NAME} claude install'`;
    if (hooks.present.length === 0) {
      issues.push({
        severity: 'warning',
        kind: 'abide-missing',
        message: `${SETTINGS_REL} has no abide rule hooks (${install}, or check --no-abide to skip).`
      });
    } else if (hooks.shimEvents.length === 0 && hooks.legacyScripts.length > 0) {
      issues.push({
        severity: 'warning',
        kind: 'abide-hook-legacy',
        message: `abide hooks point at an absolute path from abide's own installer (${hooks.legacyScripts[0]}); ${install} to migrate them to the portable shim.`
      });
    } else if (hooks.missingEvents.length > 0) {
      issues.push({
        severity: 'warning',
        kind: 'abide-hook-missing',
        message: `abide hook missing for: ${hooks.missingEvents.join(', ')} (${install}).`
      });
    }
    for (const script of hooks.staleScripts) {
      issues.push({
        severity: 'error',
        kind: 'abide-hook-stale',
        message: `abide hook points at ${script}, which does not exist here (${install} to migrate to the shim).`
      });
    }
    if (hooks.shimEvents.length > 0 && !hooks.shimFileExists) {
      issues.push({
        severity: 'error',
        kind: 'abide-shim-missing',
        message: `${abide.ABIDE_SHIM_REL} is referenced by hooks but missing (${install}).`
      });
    }
    const wired = hooks.shimEvents.length > 0 || hooks.legacyScripts.length > 0;
    if (
      hooks.shimEvents.length > 0 &&
      hooks.shimFileExists &&
      !abide.resolveShimPackageDir(repoRoot)
    ) {
      issues.push({
        severity: 'warning',
        kind: 'abide-unresolved',
        message: `${abide.ABIDE_PACKAGE} is not installed on this machine, so the hooks run silent; 'npm i -g ${abide.ABIDE_PACKAGE}' or ${install} to fetch it.`
      });
    }
    const keySource = abide.abideKeySource(repoRoot);
    if (wired && !keySource) {
      issues.push({
        severity: 'warning',
        kind: 'abide-no-key',
        message: `no ${abide.ABIDE_KEY_NAMES.join(' / ')} in the environment, .env.local, .env, or ~/.abide/.env; abide hooks stay silent until 'abide login'.`
      });
    }
    if (wired && keySource) {
      const rubric = abide.rubricStatus(repoRoot);
      if (rubric.status === 'missing') {
        issues.push({
          severity: 'warning',
          kind: 'abide-rubric-missing',
          message: `${abide.ABIDE_RUBRIC_REL} not compiled yet; the next Claude session compiles it, or run '${SHORT_TOOL_NAME} claude install --compile' now.`
        });
      } else if (rubric.status === 'invalid') {
        issues.push({
          severity: 'error',
          kind: 'abide-rubric-invalid',
          message: `${abide.ABIDE_RUBRIC_REL} is not valid JSON.`
        });
      } else if (rubric.status === 'stale') {
        const what = [
          ...rubric.changed.map((f) => `${f} changed`),
          ...rubric.removed.map((f) => `${f} removed`)
        ].join(', ');
        issues.push({
          severity: 'warning',
          kind: 'abide-rubric-stale',
          message: `${abide.ABIDE_RUBRIC_REL} predates its sources (${what}); the next session recompiles it, or run '${SHORT_TOOL_NAME} claude install --compile'.`
        });
      }
      if (opts.calibrate && rubric.status === 'fresh') {
        const calibrated = calibrateAbideRules(repoRoot);
        if (calibrated.status === 'failed') {
          issues.push({
            severity: 'warning',
            kind: 'abide-calibrate-failed',
            message: calibrated.note
          });
        } else {
          for (const [kind, ids] of [
            ['weak', calibrated.weak],
            ['noisy', calibrated.noisy]
          ]) {
            if (ids.length === 0) continue;
            issues.push({
              severity: 'warning',
              kind: `abide-rules-${kind}`,
              message: `${ids.length} rule(s) ${kind} against ${calibrated.hunks} hunks of git history: ${ids.join(', ')} ('abide tune' rewrites them).`
            });
          }
        }
      }
    }
  }

  // Symlink check
  const symlinkResult = ensureSpeckitMarkers(repoRoot, { dryRun: true });
  if (
    symlinkResult.status === 'would-create-symlink' ||
    symlinkResult.status === 'claude-md-not-symlink'
  ) {
    issues.push({
      severity: 'warning',
      kind: 'claude-md-symlink',
      message: `CLAUDE.md not a symlink to AGENTS.md (${symlinkResult.status})`
    });
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify({ repoRoot, issues }, null, 2) + '\n');
    return;
  }

  if (issues.length === 0) {
    logOk('Claude Code wiring looks complete.');
    return;
  }
  logWarn(`${issues.length} issue(s) detected:`);
  for (const issue of issues) {
    const tag = issue.severity === 'error' ? '✗' : '~';
    console.log(`  ${tag} [${issue.kind}] ${issue.message}`);
  }
  if (opts.fix) {
    logInfo('Running install to repair...');
    runInstall(rawArgs.filter((arg) => arg !== '--fix'));
    return;
  }
  logInfo(`Run '${SHORT_TOOL_NAME} claude install' to fix.`);
  process.exitCode = 1;
}

function runUninstall(rawArgs) {
  const opts = parseInstallArgs(rawArgs);
  const repoRoot = resolveRepoRoot(opts.target);

  if (!opts.yes) {
    logWarn(
      'Refusing to uninstall without --yes. This will remove .claude/hooks/, .claude/commands/gx-*.md, and managed settings entries.'
    );
    process.exitCode = 1;
    return;
  }

  const removed = [];
  // Codex runs some of these files too. Without them its hooks would fail on every event.
  const codexHooks = path.join(repoRoot, '.codex', 'hooks.json');
  const codex = fs.existsSync(codexHooks) ? fs.readFileSync(codexHooks, 'utf8') : '';
  const kept = MANAGED_HOOK_FILES.filter((hook) => codex.includes(`.claude/hooks/${hook}`));
  if (kept.length > 0) {
    logInfo(`Kept for Codex (.codex/hooks.json runs them): ${kept.join(', ')}`);
  }
  // Remove hook files
  for (const hook of MANAGED_HOOK_FILES) {
    const hookPath = path.join(repoRoot, HOOKS_REL, hook);
    if (fs.existsSync(hookPath) && !kept.includes(hook)) {
      if (!opts.dryRun) fs.unlinkSync(hookPath);
      removed.push(`${HOOKS_REL}/${hook}`);
    }
  }
  // Remove slash commands
  for (const cmd of MANAGED_SLASH_COMMANDS) {
    const cmdPath = path.join(repoRoot, COMMANDS_REL, cmd);
    if (fs.existsSync(cmdPath)) {
      if (!opts.dryRun) fs.unlinkSync(cmdPath);
      removed.push(`${COMMANDS_REL}/${cmd}`);
    }
  }
  // Clean managed hooks from settings.json
  const settingsPath = path.join(repoRoot, SETTINGS_REL);
  const settings = readJsonIfExists(settingsPath);
  if (settings && settings.hooks) {
    for (const eventName of Object.keys(EXPECTED_HOOK_MATCHERS)) {
      const groups = settings.hooks[eventName] || [];
      const filteredGroups = groups
        .map((group) => {
          const filteredHooks = (group.hooks || []).filter((h) => {
            const cmd = h.command || '';
            return !EXPECTED_HOOK_MATCHERS[eventName].some((needle) => cmd.includes(needle));
          });
          return { ...group, hooks: filteredHooks };
        })
        .filter((group) => (group.hooks || []).length > 0);
      if (filteredGroups.length === 0) {
        delete settings.hooks[eventName];
      } else {
        settings.hooks[eventName] = filteredGroups;
      }
    }
    if (!opts.dryRun) writeJson(settingsPath, settings, { dryRun: false });
    removed.push(`${SETTINGS_REL} (managed entries pruned)`);
  }
  // Remove abide's hook entries (its rubric under .abide/ stays, as abide itself leaves it)
  const abideRemoval = uninstallAbide(repoRoot, opts);
  if (abideRemoval.status === 'pruned') {
    removed.push(`${SETTINGS_REL} (${abideRemoval.removed} abide hook entries pruned)`);
  }
  // Remove managed MCP servers from .mcp.json (drop the file if it only held ours)
  const mcpRemoval = uninstallMcpServer(repoRoot, opts);
  if (mcpRemoval.status === 'removed' || mcpRemoval.status === 'pruned') {
    removed.push(
      `${MCP_REL} (${mcpRemoval.status === 'removed' ? 'removed' : 'managed servers pruned'})`
    );
  }

  logOk(`Removed ${removed.length} item(s)${opts.dryRun ? ' (dry-run)' : ''}.`);
  for (const r of removed) console.log(`  - ${r}`);
}

function parseInstallArgs(rawArgs) {
  const opts = {
    target: process.cwd(),
    force: false,
    dryRun: false,
    json: false,
    yes: false,
    fix: false,
    noMcp: false,
    noAbide: false,
    compile: false,
    calibrate: false
  };
  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg === '--target') {
      opts.target = requireValue(rawArgs, index, '--target');
      index += 1;
      continue;
    }
    if (arg === '--force') {
      opts.force = true;
      continue;
    }
    if (arg === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    if (arg === '--json') {
      opts.json = true;
      continue;
    }
    if (arg === '--yes' || arg === '-y') {
      opts.yes = true;
      continue;
    }
    if (arg === '--fix') {
      opts.fix = true;
      continue;
    }
    if (arg === '--no-mcp') {
      opts.noMcp = true;
      continue;
    }
    if (arg === '--no-abide') {
      opts.noAbide = true;
      continue;
    }
    if (arg === '--compile') {
      opts.compile = true;
      continue;
    }
    if (arg === '--calibrate') {
      opts.calibrate = true;
      continue;
    }
  }
  return opts;
}

function printUsage() {
  console.log(`Usage: ${SHORT_TOOL_NAME} claude <subcommand> [flags]

Subcommands:
  install     install/update .claude/settings.json + hooks + slash commands + .mcp.json
              + abide rule hooks (AGENTS.md / CLAUDE.md enforced on every edit).
  check       diagnose Claude Code wiring (read-only by default).
  doctor      alias: 'check --fix'.
  uninstall   remove gitguardex-managed Claude Code wiring (--yes required).

Flags:
  --target <path>   Operate in a different repo directory.
  --force           Overwrite existing managed entries instead of merging.
  --no-mcp          Skip registering gx and CodeGraph MCP servers in .mcp.json.
  --no-abide        Skip the abide rule hooks (install) / their diagnostics (check).
  --compile         For 'install': compile .abide/rubric.json now (headless Claude turn; needs a key).
  --calibrate       For 'check': score the rubric's rules against git history (spends Jev calls).
  --dry-run         Report what would change without writing.
  --json            Emit JSON output.
  --yes / -y        Required for uninstall.
  --fix             For 'check': run install after diagnosing.
`);
}

function claude(rawArgs) {
  const [subRaw, ...rest] = Array.isArray(rawArgs) ? rawArgs : [];
  if (subRaw === '-h' || subRaw === '--help' || subRaw === 'help') {
    printUsage();
    return;
  }
  const sub = subRaw || 'check';
  try {
    if (sub === 'install') return runInstall(rest);
    if (sub === 'check') return runCheck(rest);
    if (sub === 'doctor') return runCheck([...rest, '--fix']);
    if (sub === 'uninstall') return runUninstall(rest);
  } catch (error) {
    logError(error && error.message ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  logError(`Unknown 'claude' subcommand: ${sub}`);
  printUsage();
  process.exitCode = 64;
}

module.exports = {
  claude,
  installSettings,
  mergeSettings,
  mergeHookGroupArrays,
  ensureSpeckitMarkers,
  installHooks,
  installSlashCommands,
  installAgentSkills,
  installMcpServer,
  uninstallMcpServer,
  mcpServerSpec,
  MANAGED_HOOK_FILES,
  MANAGED_SLASH_COMMANDS,
  MCP_REL,
  MCP_SERVER_KEY,
  MCP_SERVER_SPECS,
  missingManagedMcpServers,
  resolveMcpConfigLinkPath,
  resolveMcpStatePath,
  MANAGED_AGENT_SKILLS,
  TEMPLATE_DEFAULT_SETTINGS,
  EXPECTED_HOOK_MATCHERS,
  GIT_AWARENESS_COMMAND,
  GIT_AWARENESS_HOOK,
  abideHooksStatus,
  installAbide,
  uninstallAbide,
  compileAbideRubric,
  calibrateAbideRules,
  ensureAbideGitignore,
  parseInstallArgs
};
