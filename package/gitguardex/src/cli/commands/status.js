// `gx status` — service/repo health summary + companion-tool prompts.
// Pure code-motion from src/cli/main.js — no behavior changes.
const {
  fs,
  path,
  packageJson,
  TOOL_NAME,
  SHORT_TOOL_NAME,
  GLOBAL_TOOLCHAIN_PACKAGES,
  envFlagIsTruthy
} = require('../../context');
const { isGitRepo } = require('../../git');
const abide = require('../../abide');
const toolchainModule = require('../../toolchain');
const {
  runtimeVersion,
  statusDot,
  describeCompressor,
  printToolLogsSummary,
  getInvokedCliName
} = require('../../output');
const { parseCommonArgs } = require('../args');
const { extractFlag } = require('../dispatch');
const {
  runScanInternal,
  summarizeAgentWorktrees,
  deriveNextStepHint,
  printStatusRepairHint
} = require('../shared/scaffolding');
const { describeGuardexRepoToggle } = require('../shared/repo-env');

/**
 * Best-effort check that the process at `pid` is actually the review-watcher
 * and not an unrelated process that inherited the PID after an unclean exit.
 *
 * On Linux we read /proc/<pid>/cmdline; on other platforms we fall back to
 * accepting any live process (same behaviour as before, which is still correct
 * for the vast majority of cases).  Never throws.
 */
function _isReviewWatcherProcess(pid) {
  if (process.platform !== 'linux') return true;
  try {
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    return cmdline.includes('review-bot-watch');
  } catch {
    // /proc unavailable or process already dead; trust the kill(0) result.
    return true;
  }
}

/**
 * Read the review-watcher daemon's pidfile (written by review-bot-watch.sh
 * --daemon) and return its live status.  Returns { state: 'running', pid } or
 * { state: 'stopped', pid: null }.  Never throws.
 *
 * Uses a two-step liveness check: signal 0 (process exists) + cmdline
 * verification (the process is actually review-bot-watch, not a PID-reuse
 * collision).
 */
function describeReviewDaemon(repoRoot) {
  const pidfile = path.join(repoRoot, '.omx', 'state', 'review-bot-watch.pid');
  try {
    const raw = fs.readFileSync(pidfile, 'utf8').trim();
    const pid = parseInt(raw, 10);
    if (!pid || Number.isNaN(pid)) {
      return { state: 'stopped', pid: null };
    }
    try {
      process.kill(pid, 0);
      if (!_isReviewWatcherProcess(pid)) {
        return { state: 'stopped', pid: null };
      }
      return { state: 'running', pid };
    } catch {
      return { state: 'stopped', pid: null };
    }
  } catch {
    return { state: 'stopped', pid: null };
  }
}

function collectServicesSnapshot() {
  const toolchain = toolchainModule.detectGlobalToolchainPackages();
  const npmServices = GLOBAL_TOOLCHAIN_PACKAGES.map((pkg) => {
    const service = toolchainModule.getGlobalToolchainService(pkg);
    if (!toolchain.ok) {
      return {
        name: service.name,
        displayName: service.name,
        packageName: pkg,
        dependencyUrl: service.dependencyUrl || null,
        status: 'unknown'
      };
    }
    return {
      name: service.name,
      displayName: service.name,
      packageName: pkg,
      dependencyUrl: service.dependencyUrl || null,
      status: toolchain.installed.includes(pkg) ? 'active' : 'inactive'
    };
  });
  const localCompanionServices = toolchainModule
    .detectOptionalLocalCompanionTools()
    .map((tool) => ({
      name: tool.name,
      displayName: tool.displayName || tool.name,
      installCommand: tool.installCommand,
      installArgs: Array.isArray(tool.installArgs) ? [...tool.installArgs] : [],
      status: tool.status
    }));
  const requiredSystemTools = toolchainModule.detectRequiredSystemTools();
  const services = [
    ...npmServices,
    ...localCompanionServices.map((tool) => ({
      name: tool.name,
      displayName: tool.displayName,
      status: tool.status
    })),
    ...requiredSystemTools.map((tool) => ({
      name: tool.name,
      displayName: tool.displayName || tool.name,
      command: tool.command,
      status: tool.status
    }))
  ];
  return { toolchain, npmServices, localCompanionServices, requiredSystemTools, services };
}

function maybePromptInstallMissingCompanions(snapshot) {
  if (envFlagIsTruthy(process.env.GUARDEX_SKIP_COMPANION_PROMPT)) {
    return { handled: false, installed: false };
  }
  const interactive = Boolean(process.stdout.isTTY) && Boolean(process.stdin.isTTY);
  const autoApproval = toolchainModule.parseAutoApproval('GUARDEX_AUTO_COMPANION_APPROVAL');
  if (!interactive && autoApproval == null) {
    return { handled: false, installed: false };
  }
  if (!snapshot.toolchain.ok) {
    return { handled: false, installed: false };
  }

  const missingPackages = snapshot.npmServices
    .filter((service) => service.status !== 'active')
    .map((service) => service.packageName);
  const missingLocalTools = snapshot.localCompanionServices.filter(
    (tool) => tool.status !== 'active'
  );
  if (missingPackages.length === 0 && missingLocalTools.length === 0) {
    return { handled: false, installed: false };
  }

  const missingNames = [
    ...missingPackages.map((pkg) => toolchainModule.formatGlobalToolchainServiceName(pkg)),
    ...missingLocalTools.map((tool) => tool.displayName || tool.name)
  ];
  console.log(`[${TOOL_NAME}] Missing companion tools: ${missingNames.join(', ')}.`);

  const promptText = toolchainModule.buildMissingCompanionInstallPrompt(
    missingPackages,
    missingLocalTools
  );
  const approved = interactive ? toolchainModule.promptYesNoStrict(promptText) : autoApproval;

  if (!approved) {
    console.log(
      `[${TOOL_NAME}] Skipped companion install. Set GUARDEX_SKIP_COMPANION_PROMPT=1 to silence this prompt, ` +
        `or run '${getInvokedCliName()} setup --install-only' later to install manually.`
    );
    return { handled: true, installed: false };
  }

  const result = toolchainModule.performCompanionInstall(missingPackages, missingLocalTools);
  if (result.status === 'installed') {
    console.log(
      `[${TOOL_NAME}] ✅ Companion tools installed (${(result.packages || []).join(', ')}).`
    );
    return { handled: true, installed: true };
  }
  if (result.status === 'failed') {
    console.log(
      `[${TOOL_NAME}] ⚠️ Companion install failed: ${result.reason}. ` +
        `Retry with '${getInvokedCliName()} setup --install-only'.`
    );
    return { handled: true, installed: false };
  }
  return { handled: true, installed: false };
}

function status(rawArgs) {
  const watch = extractFlag(rawArgs, '--watch');
  const { found: verboseFlag, remaining: afterVerbose } = extractFlag(watch.remaining, '--verbose');
  if (watch.found && verboseFlag) {
    throw new Error('gx status --watch cannot be combined with --verbose');
  }
  const options = parseCommonArgs(afterVerbose, {
    target: process.cwd(),
    json: false
  });
  if (watch.found) return require('../../finish/status-watch').watchFinishStatus(options);
  const forceExpand = envFlagIsTruthy(process.env.GUARDEX_VERBOSE_STATUS) || verboseFlag;
  const invokedBasename = getInvokedCliName();

  let snapshot = collectServicesSnapshot();
  if (!options.json) {
    const result = maybePromptInstallMissingCompanions(snapshot);
    if (result.installed) {
      snapshot = collectServicesSnapshot();
    }
  }
  let { toolchain, npmServices, localCompanionServices, requiredSystemTools, services } = snapshot;

  const targetPath = path.resolve(options.target);
  const inGitRepo = isGitRepo(targetPath);
  const scanResult = inGitRepo ? runScanInternal({ target: targetPath, json: false }) : null;
  const worktrees = scanResult ? summarizeAgentWorktrees(scanResult.repoRoot) : null;
  const worktreeCount = worktrees ? worktrees.agent + worktrees.detached + worktrees.otherManaged : 0;
  const repoServiceStatus = scanResult
    ? scanResult.guardexEnabled === false
      ? 'disabled'
      : scanResult.errors === 0 && scanResult.warnings === 0
        ? 'active'
        : 'degraded'
    : 'inactive';

  const payload = {
    cli: {
      name: packageJson.name,
      version: packageJson.version,
      runtime: runtimeVersion()
    },
    services,
    repo: {
      target: targetPath,
      inGitRepo,
      serviceStatus: repoServiceStatus,
      worktrees,
      guardexEnabled: scanResult ? scanResult.guardexEnabled !== false : null,
      guardexToggle: scanResult ? scanResult.guardexToggle || null : null,
      scan: scanResult
        ? {
            repoRoot: scanResult.repoRoot,
            branch: scanResult.branch,
            errors: scanResult.errors,
            warnings: scanResult.warnings,
            findings: scanResult.findings.length
          }
        : null,
      // Whether this repo's AGENTS.md / CLAUDE.md rules are being enforced.
      abide: scanResult ? abide.abideSummary(scanResult.repoRoot) : null,
      reviewDaemon: scanResult ? describeReviewDaemon(scanResult.repoRoot) : null
    },
    detectionError: toolchain.ok ? null : toolchain.error,
    compression: describeCompressor()
  };

  if (options.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    process.exitCode = 0;
    return payload;
  }

  const compact = !forceExpand;
  const activeServiceCount = services.filter((service) => service.status === 'active').length;
  const inactiveServiceCount = services.length - activeServiceCount;

  console.log(`[${TOOL_NAME}] CLI: ${payload.cli.runtime}`);
  if (!toolchain.ok) {
    const detectionError = compact
      ? String(toolchain.error || '')
          .split(/\r?\n/)
          .find(Boolean) || 'unknown error'
      : toolchain.error;
    console.log(`[${TOOL_NAME}] ⚠️ Could not detect global services: ${detectionError}`);
  }

  if (compact) {
    const serviceSummary =
      inactiveServiceCount === 0
        ? `${activeServiceCount}/${services.length} ${statusDot('active')} active`
        : `${activeServiceCount}/${services.length} ${statusDot('degraded')} active (${inactiveServiceCount} inactive)`;
    console.log(`[${TOOL_NAME}] Global services: ${serviceSummary}`);
  } else {
    console.log(`[${TOOL_NAME}] Global services:`);
    for (const service of services) {
      const serviceLabel = service.displayName || service.name;
      console.log(`  - ${statusDot(service.status)} ${serviceLabel}: ${service.status}`);
    }
  }
  if (payload.compression.configured) {
    const { command, available } = payload.compression;
    if (available === false) {
      console.log(
        `[${TOOL_NAME}] Token compression: ${statusDot('degraded')} ${command} — not found on PATH (gx output is not compressed)`
      );
    } else {
      console.log(`[${TOOL_NAME}] Token compression: ${statusDot('active')} ${command}`);
    }
  }
  const inactiveOptionalCompanions = [...npmServices, ...localCompanionServices]
    .filter((service) => service.status !== 'active')
    .map((service) => service.displayName || service.name);
  if (inactiveOptionalCompanions.length > 0) {
    if (compact) {
      console.log(
        `[${TOOL_NAME}] Optional companion tools inactive: ${inactiveOptionalCompanions.length} (run '${SHORT_TOOL_NAME} setup')`
      );
    } else {
      console.log(
        `[${TOOL_NAME}] Optional companion tools inactive: ${inactiveOptionalCompanions.join(', ')}`
      );
      for (const warning of toolchainModule.describeMissingGlobalDependencyWarnings(
        npmServices
          .filter((service) => service.status === 'inactive')
          .map((service) => service.packageName)
      )) {
        console.log(`[${TOOL_NAME}] ${warning}`);
      }
      console.log(
        `[${TOOL_NAME}] Run '${SHORT_TOOL_NAME} setup' to install missing companions with an explicit Y/N prompt.`
      );
    }
  }
  const missingSystemTools = requiredSystemTools.filter((tool) => tool.status !== 'active');
  if (missingSystemTools.length > 0) {
    const tools = missingSystemTools.map((tool) => tool.displayName || tool.name).join(', ');
    console.log(`[${TOOL_NAME}] ⚠️ Missing required system tool(s): ${tools}`);
    if (!compact) {
      for (const tool of missingSystemTools) {
        const reasonText = tool.reason ? ` (${tool.reason})` : '';
        console.log(`  - install ${tool.name}: ${tool.installHint}${reasonText}`);
      }
    }
  }

  if (!scanResult) {
    console.log(
      `[${TOOL_NAME}] Repo safety service: ${statusDot('inactive')} inactive (no git repository at target).`
    );
    const inactiveHint = deriveNextStepHint({
      scanResult: null,
      worktreeCount: 0,
      invoked: invokedBasename,
      inGitRepo
    });
    console.log(`[${TOOL_NAME}] Next: ${inactiveHint}`);
    printToolLogsSummary({ invokedBasename, compact });
    process.exitCode = 0;
    return payload;
  }

  const worktreeLine = worktreeCount > 0
    ? `[${TOOL_NAME}] Worktrees: ${worktrees.agent} agent branch${worktrees.agent === 1 ? '' : 'es'} · ${worktrees.detached} detached`
      + (worktrees.otherManaged ? ` · ${worktrees.otherManaged} other managed` : '')
    : null;
  if (scanResult.guardexEnabled === false) {
    console.log(
      `[${TOOL_NAME}] Repo safety service: ${statusDot('disabled')} disabled (${describeGuardexRepoToggle(scanResult.guardexToggle)}).`
    );
    console.log(`[${TOOL_NAME}] Repo: ${scanResult.repoRoot}`);
    console.log(`[${TOOL_NAME}] Branch: ${scanResult.branch}`);
    if (worktreeLine) console.log(worktreeLine);
    const disabledHint = deriveNextStepHint({
      scanResult,
      invoked: invokedBasename,
      inGitRepo
    });
    console.log(`[${TOOL_NAME}] Next: ${disabledHint}`);
    printToolLogsSummary({ invokedBasename, compact });
    process.exitCode = 0;
    return payload;
  }

  if (scanResult.errors === 0 && scanResult.warnings === 0) {
    console.log(`[${TOOL_NAME}] Repo safety service: ${statusDot('active')} active.`);
  } else if (scanResult.errors === 0) {
    console.log(
      `[${TOOL_NAME}] Repo safety service: ${statusDot('degraded')} degraded (${scanResult.warnings} warning(s)).`
    );
  } else if (scanResult.warnings === 0) {
    console.log(
      `[${TOOL_NAME}] Repo safety service: ${statusDot('degraded')} degraded (${scanResult.errors} error(s)).`
    );
  } else {
    console.log(
      `[${TOOL_NAME}] Repo safety service: ${statusDot('degraded')} degraded (${scanResult.errors} error(s), ${scanResult.warnings} warning(s)).`
    );
  }
  printStatusRepairHint(scanResult);
  console.log(`[${TOOL_NAME}] Repo: ${scanResult.repoRoot}`);
  console.log(`[${TOOL_NAME}] Branch: ${scanResult.branch}`);
  console.log(`[${TOOL_NAME}] ${abide.renderAbideSummary(payload.repo.abide, invokedBasename)}`);
  if (payload.repo.reviewDaemon && payload.repo.reviewDaemon.state === 'running') {
    console.log(
      `[${TOOL_NAME}] Review watcher: ${statusDot('active')} running (pid ${payload.repo.reviewDaemon.pid})`
    );
  }
  if (worktreeLine) console.log(worktreeLine);
  const activeHint = deriveNextStepHint({
    scanResult,
    worktreeCount,
    invoked: invokedBasename,
    inGitRepo
  });
  console.log(`[${TOOL_NAME}] Next: ${activeHint}`);
  printToolLogsSummary({ invokedBasename, compact });

  process.exitCode = 0;
  return payload;
}

module.exports = {
  status,
  collectServicesSnapshot,
  maybePromptInstallMissingCompanions,
  describeReviewDaemon
};
