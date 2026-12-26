const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const packageJsonPath = path.join(repoRoot, 'package/gitguardex/package.json');
const readmePath = path.join(repoRoot, 'README.md');
const aboutDescriptionPath = path.join(repoRoot, 'docs/marketing/about_description.txt');

function escapeRegexLiteral(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

test('package manifest includes repository and support metadata', () => {
  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

  assert.equal(pkg.repository?.url, 'git+https://github.com/opencue/gitguardex.git');
  assert.equal(pkg.bugs?.url, 'https://github.com/opencue/gitguardex/issues');
  assert.equal(pkg.homepage, 'https://gitguardex.com/');
  assert.equal(pkg.publishConfig?.access, 'public');
});

test('security and contribution docs exist', () => {
  assert.equal(fs.existsSync(path.join(repoRoot, 'SECURITY.md')), true);
  assert.equal(fs.existsSync(path.join(repoRoot, 'CONTRIBUTING.md')), true);
});

test('contribution guide links to the marketing and telemetry docs', () => {
  const guide = fs.readFileSync(path.join(repoRoot, 'CONTRIBUTING.md'), 'utf8');
  for (const relativePath of [
    'docs/marketing/about_description.txt',
    'docs/marketing/video-brief.md',
    'docs/telemetry.md',
  ]) {
    assert.ok(guide.includes(`(./${relativePath})`), `Missing guide link: ${relativePath}`);
    assert.ok(fs.existsSync(path.join(repoRoot, relativePath)), `Missing file: ${relativePath}`);
  }
});

test('release workflow publishes with provenance in CI', () => {
  const workflowPath = path.join(repoRoot, '.github', 'workflows', 'release.yml');
  const workflow = fs.readFileSync(workflowPath, 'utf8');
  assert.match(workflow, /name:\s+Checkout\s+uses:\s+actions\/checkout@[0-9a-f]{40}[^\n]*\n\s+with:\s*\n\s+fetch-depth:\s+0/s);
  assert.match(workflow, /node-version:\s+24/);
  assert.match(workflow, /package-manager-cache:\s+false/);
  assert.doesNotMatch(workflow, /^\s+cache:\s+npm$/m);
  assert.match(workflow, /name:\s+Verify npm trusted-publishing support/);
  assert.match(workflow, /npm_version="\$\(npm --version\)"/);
  assert.match(workflow, /requires npm >=11\.5\.1/);
  assert.match(workflow, /echo "package_path=\.\/dist\/\$package_file"/);
  assert.match(workflow, /npm publish "\$PACKAGE_PATH" --provenance --access public/);
  // Cosign installer must be pinned to a 40-char SHA on the v4.1.x line.
  // The patch version floats so a renovate/dependabot bump
  // (e.g. v4.1.1 -> v4.1.2) doesn't break this gate; a major or minor
  // bump still does.
  assert.match(workflow, /name:\s+Install Cosign\s+uses:\s+sigstore\/cosign-installer@[0-9a-f]{40}[^\n]*# v4\.1\.\d+/s);
});

test('release workflow retries with the exact npm tarball instead of publishing again', () => {
  const workflowPath = path.join(repoRoot, '.github', 'workflows', 'release.yml');
  const workflow = fs.readFileSync(workflowPath, 'utf8');
  assert.match(workflow, /name:\s+Resolve package metadata/);
  assert.match(workflow, /node scripts\/resolve-npm-release\.js/);
  assert.match(workflow, /npm pack "\$PACKAGE_NAME@\$PACKAGE_VERSION" --pack-destination dist/);
  assert.match(workflow, /if: steps\.source\.outputs\.eligible == 'true' && steps\.pkg\.outputs\.published == 'false'/);
  assert.match(workflow, /skipping publish\./);
});

test('release workflow uploads signed GitHub release assets for the package tarball', () => {
  const workflowPath = path.join(repoRoot, '.github', 'workflows', 'release.yml');
  const workflow = fs.readFileSync(workflowPath, 'utf8');
  assert.match(workflow, /name:\s+Pack release tarball/);
  assert.match(workflow, /"\$\(npm pack --workspace "\$PACKAGE_NAME" --pack-destination dist --silent\)"/);
  assert.match(workflow, /sha256sum "\$PACKAGE_PATH" > "\$PACKAGE_PATH\.sha256"/);
  assert.match(workflow, /cosign sign-blob "\$PACKAGE_PATH" --bundle "\$PACKAGE_PATH\.sigstore\.json"/);
  assert.match(workflow, /name:\s+Sign tarball and attach GitHub release assets/);
  assert.match(workflow, /success\(\) \|\| \(github\.event_name == 'release' && steps\.publish\.outcome == 'failure'\)/);
  assert.match(workflow, /GH_TOKEN:\s+\$\{\{\s*github\.token\s*\}\}/);
  assert.match(workflow, /gh release upload "\$RELEASE_TAG"/);
  assert.match(workflow, /gh release create "\$RELEASE_TAG".*--target "\$GITHUB_SHA" --generate-notes/);
});

test('release retries a failed GitHub release and never drops the assets', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8');
  const loop = workflow.match(/^ +for attempt in 1 2 3 4; do\n[\s\S]*?^ {12}done\n/m)[0];
  const release = (creates, draft) => {
    const result = cp.spawnSync('bash', ['-eo', 'pipefail', '-c', `
      n=0; assets=(a.tgz); RELEASE_TAG=v1; GITHUB_SHA=abc
      sleep() { :; }
      gh() {
        echo "$2" >&2
        case "$2" in
          create) n=$((n + 1)); [[ $n -gt ${creates} ]] ;;
          view) [[ -n "${draft}" ]] && echo "${draft}" ;;
        esac
      }
      ${loop}`], { encoding: 'utf8' });
    return [result.status, result.stderr.trim().split('\n').join(' ')];
  };
  assert.deepEqual(release(0, ''), [0, 'create']);
  assert.deepEqual(release(1, ''), [0, 'create create']);
  assert.deepEqual(release(1, 'true'), [0, 'create delete create']);
  assert.deepEqual(release(1, 'false'), [0, 'create upload']);
  assert.deepEqual(release(9, ''), [1, 'create create create create']);
});

test('release publishes with a job-scoped OIDC grant and no competing release bot', () => {
  const workflowPath = path.join(repoRoot, '.github', 'workflows', 'release.yml');
  const workflow = fs.readFileSync(workflowPath, 'utf8');

  assert.equal(fs.existsSync(path.join(repoRoot, '.github', 'workflows', 'release-please.yml')), false);
  assert.match(workflow, /^permissions:\n  contents: read\n\n/m);
  assert.match(
    workflow,
    /jobs:\n  publish:[\s\S]*?environment: npm\n    permissions:\n      contents: write\n      id-token: write/,
  );
});

test('workflow dependency installs use lockfile-enforcing npm ci', () => {
  const workflowDir = path.join(repoRoot, '.github', 'workflows');
  for (const file of fs.readdirSync(workflowDir).filter((name) => /\.ya?ml$/.test(name))) {
    const workflow = fs.readFileSync(path.join(workflowDir, file), 'utf8');
    assert.doesNotMatch(workflow, /run:\s+npm install(?:\s|$)/, `${file} bypasses its npm lockfile`);
  }
});

test('release workflow validates main before publishing and keeps the tagged maintainer path', () => {
  const workflowPath = path.join(repoRoot, '.github', 'workflows', 'release.yml');
  const workflow = fs.readFileSync(workflowPath, 'utf8');
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /release:\s*\n\s*types:\s*\[published\]/);
  assert.match(workflow, /push:\n\s+branches: \[main\]/);
  assert.match(workflow, /run: npm run verify/);
  assert.match(workflow, /git merge-base --is-ancestor "\$GITHUB_SHA" origin\/main/);
  assert.match(workflow, /git ls-remote --exit-code origin refs\/heads\/main/);
  assert.match(workflow, /name:\s+Pack release tarball[\s\S]*?name:\s+Check that main is still current[\s\S]*?name:\s+Publish with provenance/);
  assert.match(workflow, /name:\s+Reject a conflicting GitHub tag before publishing[\s\S]*?name:\s+Publish with provenance/);
});

test('README release notes include current package version', () => {
  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  const readme = fs.readFileSync(readmePath, 'utf8');
  const headingPattern = new RegExp(`^###\\s+v${escapeRegexLiteral(pkg.version)}\\b`, 'm');
  assert.match(
    readme,
    headingPattern,
    `README release notes must include heading for v${pkg.version}`,
  );
});

test('README documents gx release as README-driven GitHub release writer', () => {
  const readme = fs.readFileSync(readmePath, 'utf8');
  assert.match(readme, /gx release\s+# create\/update the current GitHub release from README notes/);
  assert.match(readme, /`gx release` is the maintainer path for package releases\./);
  assert.match(readme, /finds the last published GitHub release, and writes one grouped GitHub release body/);
});

test('README uses the bundled skill installer and its catalog matches the setup templates', () => {
  const readme = fs.readFileSync(readmePath, 'utf8');
  assert.match(readme, /^gx install-agent-skills$/m);

  const cli = path.join(repoRoot, 'package/gitguardex');
  for (const skill of ['gitguardex', 'guardex-merge-skills-to-dev']) {
    const template = fs.readFileSync(path.join(cli, 'templates/codex/skills', skill, 'SKILL.md'), 'utf8');
    const bundled = fs.readFileSync(path.join(cli, 'skills', skill, 'SKILL.md'), 'utf8');
    assert.equal(bundled, template, skill);
  }

  const gitguardexSkill = fs.readFileSync(
    path.join(repoRoot, 'package/gitguardex/skills/gitguardex/SKILL.md'),
    'utf8',
  );
  assert.match(gitguardexSkill, /Finish checklist/);
  assert.match(gitguardexSkill, /### 🚀 GX Finish/);
  assert.match(gitguardexSkill, /poll the background process every 15-30 seconds/);
  assert.match(gitguardexSkill, /\.omx\/state\/finish-runs\/\*\.jsonl/);
  assert.match(gitguardexSkill, /Never leave the user with only.*Working.*Waiting/s);
  assert.match(gitguardexSkill, /OpenSpec.*explicit.*T2\/T3/is);
  assert.match(gitguardexSkill, /gx mcp list-agents/);
  assert.match(gitguardexSkill, /gx mcp who-owns/);
  assert.match(gitguardexSkill, /One owner per file/);
  assert.match(gitguardexSkill, /compact handoff/i);
  assert.match(gitguardexSkill, /gx locks shared-enable --remote origin/);
  assert.match(gitguardexSkill, /refs\/gitguardex\/locks\/\*/);
  assert.match(gitguardexSkill, /Shared mode is explicit and fail-closed/);
  assert.match(gitguardexSkill, /not automatically reaped/);
});

test('package description stays aligned with about_description.txt', () => {
  // The README "Package summary" paragraph and link to about_description.txt
  // were intentionally removed in PR #564 to declutter the top of the file;
  // this test no longer enforces their presence. What still matters: the npm
  // package description and the standalone about_description.txt file are the
  // canonical About copy and must not drift apart.
  const aboutDescription = fs.readFileSync(aboutDescriptionPath, 'utf8').trim();
  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  assert.equal(pkg.description, aboutDescription);
});

test('README keeps the problem-capabilities visuals aligned', () => {
  const readme = fs.readFileSync(readmePath, 'utf8');
  assert.match(
    readme,
    /## The problem\s+!\[Parallel agents colliding in the same files\]\(https:\/\/raw\.githubusercontent\.com\/recodeee\/gitguardex\/main\/docs\/images\/problem-agent-collision\.svg\)/s,
  );
  assert.match(
    readme,
    /### What GitGuardex can do\s+<p align="center">\s+<img alt="GitGuardex capability map: isolated lanes, evidence-driven shipping, and safe cleanup" src="https:\/\/raw\.githubusercontent\.com\/opencue\/gitguardex\/main\/docs\/images\/capabilities-dark\.svg"/s,
  );
});

test('README shows a real GitGuardex code-assist review', () => {
  const readme = fs.readFileSync(readmePath, 'utf8');
  const screenshotPath = path.join(repoRoot, 'docs', 'images', 'code-assist-review-gate.png');
  const screenshotUrl = 'https://raw.githubusercontent.com/recodeee/gitguardex/main/docs/images/code-assist-review-gate.png';
  const codeAssistSection = readme.match(/## Code-assist review gate[\s\S]*?(?=\n---|$)/)?.[0] ?? '';

  assert.equal(fs.existsSync(screenshotPath), true);
  assert.equal(codeAssistSection.split(screenshotUrl).length - 1, 2);
  assert.match(codeAssistSection, /https:\/\/github\.com\/projects-kssk\/Wireless_KFB_Project\/pull\/165/);
  assert.match(codeAssistSection, /gx branch finish[\s\S]*--gate-review[\s\S]*--gate-autofix/);
});

test('security workflows are present and use pinned GitHub Actions SHAs', () => {
  const workflowDir = path.join(repoRoot, '.github', 'workflows');
  const expected = ['ci.yml', 'release.yml', 'scorecard.yml', 'codeql.yml'];
  for (const file of expected) {
    const filePath = path.join(workflowDir, file);
    assert.equal(fs.existsSync(filePath), true, `${file} missing`);
    const content = fs.readFileSync(filePath, 'utf8');
    const usesLines = content
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('uses: '));
    for (const line of usesLines) {
      assert.match(line, /^uses:\s+\S+@[0-9a-f]{40}(\s+#.+)?$/, `${file} has unpinned action: ${line}`);
    }
  }
});

test('CI workflow runs on pull requests targeting main', () => {
  const ciWorkflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ciWorkflow, /pull_request:\s*\n\s*branches:\s*\n\s*-\s*main/s);
});

test('CodeQL workflow runs on a weekly schedule, not per-PR', () => {
  // PR #571 dropped per-PR / per-push triggers from codeql.yml as part of
  // the budget-friendly trim. CodeQL is the single most expensive workflow
  // per run on this repo, and the weekly schedule + `workflow_dispatch`
  // covers security coverage without compounding the monthly Actions bill
  // across every agent PR. Re-add a `pull_request:` trigger here only if
  // your project specifically needs per-PR CodeQL gating for compliance.
  const codeqlWorkflow = fs.readFileSync(
    path.join(repoRoot, '.github', 'workflows', 'codeql.yml'),
    'utf8',
  );
  assert.match(codeqlWorkflow, /schedule:\s*\n\s*-\s*cron:/s);
  assert.match(codeqlWorkflow, /workflow_dispatch:/);
  assert.doesNotMatch(codeqlWorkflow, /\n\s*pull_request:\s*\n/s);
});

test('no AI code review workflow ships in this repo', () => {
  // Review runs from the CLI (`gx review`, `gx branch finish --gate-review`),
  // which fails closed without a provider. A per-PR review workflow reported a
  // passing `review` check in seconds when OPENAI_API_KEY was unset, which
  // reads as "reviewed" on the PR page. One gate, one place.
  assert.equal(fs.existsSync(path.join(repoRoot, '.github', 'workflows', 'cr.yml')), false);
});

test('security metadata points at the live repo and dependabot covers npm plus actions', () => {
  const securityPolicy = fs.readFileSync(path.join(repoRoot, 'SECURITY.md'), 'utf8');
  const dependabot = fs.readFileSync(path.join(repoRoot, '.github', 'dependabot.yml'), 'utf8');
  const codeowners = fs.readFileSync(path.join(repoRoot, '.github', 'CODEOWNERS'), 'utf8');

  assert.match(securityPolicy, /https:\/\/github\.com\/recodeee\/gitguardex\/security\/advisories\/new/);
  assert.match(dependabot, /package-ecosystem:\s+npm/);
  assert.match(dependabot, /package-ecosystem:\s+github-actions/);
  assert.match(dependabot, /versioning-strategy:\s+lockfile-only/);
  assert.match(codeowners, /^# Default code owners/m);
  assert.match(codeowners, /^\*\s+@recodeecom\s+@NagyVikt$/m);
});

test('package manifest pins runtime and dev dependency versions exactly', () => {
  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  const lockfile = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));

  for (const sectionName of ['dependencies', 'devDependencies']) {
    const section = sectionName === 'devDependencies' ? require('../package.json').devDependencies : pkg.dependencies;
    for (const [name, version] of Object.entries(section)) {
      assert.doesNotMatch(version, /^[~^]/, `${sectionName}.${name} must stay pinned exactly`);
      assert.equal(lockfile.packages[`node_modules/${name}`]?.version, version, `package-lock.json must install ${name} ${version}`);
    }
  }
});

test('package publish lifecycle bumps already-published direct npm publish versions', () => {
  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  const scriptPath = path.join(repoRoot, 'package/gitguardex/scripts/prepublish-bump-version.js');
  const scriptSource = fs.readFileSync(scriptPath, 'utf8');

  assert.equal(pkg.scripts?.prepublishOnly, 'node scripts/prepublish-bump-version.js');
  assert.match(pkg.files.join('\n'), /^scripts\/prepublish-bump-version\.js$/m);
  assert.match(scriptSource, /npm view/);
  assert.match(scriptSource, /GITHUB_ACTIONS/);
  assert.match(scriptSource, /package-lock\.json/);
});

test('frontend mirror workflow skips cleanly when the mirror PAT is missing', () => {
  const workflowPath = path.join(repoRoot, '.github', 'workflows', 'sync-frontend-mirror.yml');
  const workflow = fs.readFileSync(workflowPath, 'utf8');
  assert.doesNotMatch(workflow, /if:\s+\$\{\{\s*secrets\.GUARDEX_FRONTEND_MIRROR_PAT/);
  assert.match(workflow, /SYNC_TOKEN:\s+\$\{\{\s*secrets\.GUARDEX_FRONTEND_MIRROR_PAT\s*\}\}/);
  assert.match(workflow, /name:\s+Skip when mirror PAT is missing/);
  assert.match(workflow, /if:\s+\$\{\{\s*env\.SYNC_TOKEN == ''\s*\}\}/);
  assert.match(workflow, /if:\s+\$\{\{\s*env\.SYNC_TOKEN != ''\s*\}\}/);
});

test('critical runtime helper scripts stay in sync with templates', () => {
  const pairs = [
    ['package/gitguardex/templates/scripts/agent-branch-start.sh', 'scripts/agent-branch-start.sh'],
    ['package/gitguardex/templates/scripts/agent-branch-finish.sh', 'scripts/agent-branch-finish.sh'],
    ['package/gitguardex/templates/scripts/codex-agent.sh', 'scripts/codex-agent.sh'],
    ['package/gitguardex/templates/scripts/openspec/init-plan-workspace.sh', 'scripts/openspec/init-plan-workspace.sh'],
    ['package/gitguardex/templates/scripts/openspec/init-change-workspace.sh', 'scripts/openspec/init-change-workspace.sh'],
  ];

  for (const [templatePath, runtimePath] of pairs) {
    const template = fs.readFileSync(path.join(repoRoot, templatePath));
    const runtime = fs.readFileSync(path.join(repoRoot, runtimePath));
    assert.equal(
      Buffer.compare(runtime, template),
      0,
      `${runtimePath} diverged from ${templatePath}; run gx setup/doctor parity repair`,
    );
  }
});

test('agent-branch-finish pivots out of active agent cwd before every prune path', () => {
  const script = fs.readFileSync(path.join(repoRoot, 'scripts', 'agent-branch-finish.sh'), 'utf8');

  assert.match(script, /current_worktree="\$repo_root"/);
  assert.match(script, /finish_active_cwd="\$\{GUARDEX_FINISH_ACTIVE_CWD:-\$\(pwd -P\)\}"/);
  assert.match(script, /resolve_same_repo_worktree_for_cwd\(\) \{/);
  assert.match(script, /pivot_to_repo_root_before_prune\(\) \{\n\s+if \[\[ "\$current_worktree" == "\$source_worktree"/);
  assert.match(script, /cd "\$repo_root" 2>\/dev\/null \|\| true/);
  assert.match(
    script,
    /GUARDEX_PRUNE_ACTIVE_CWD="\$finish_active_cwd" run_guardex_cli worktree prune "\$@"/,
  );
  assert.match(
    script,
    /pivot_to_repo_root_before_prune\n\s+if ! run_guardex_prune "\$\{prune_args\[@\]\}"; then/,
  );
  assert.match(
    script,
    /else\n\s+pivot_to_repo_root_before_prune\n\s+if ! run_guardex_prune --base "\$BASE_BRANCH"; then/,
  );
});

test('thin CLI entrypoint delegates to src/cli runtime', () => {
  const entryPath = path.join(repoRoot, 'package/gitguardex/bin', 'multiagent-safety.js');
  const entrySource = fs.readFileSync(entryPath, 'utf8');
  assert.match(entrySource, /require\('\.\.\/src\/cli\/main'\)/);
  assert.match(entrySource, /runFromBin\(\)/);
  assert.ok((fs.statSync(entryPath).mode & 0o111) !== 0, 'bin/multiagent-safety.js must stay executable');
});

test('package manifest ships the extracted src runtime', () => {
  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  assert.ok(Array.isArray(pkg.files), 'package.json files must stay explicit');
  assert.match(pkg.files.join('\n'), /^src$/m);
});

test('package manifest ships repo skills for npx skills installer', () => {
  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  assert.ok(Array.isArray(pkg.files), 'package.json files must stay explicit');
  assert.match(pkg.files.join('\n'), /^skills$/m);
});

test('doctor CLI parser stays in src/cli args while the main doctor command stays routable and dead legacy audit stubs stay removed', () => {
  const argsSource = fs.readFileSync(path.join(repoRoot, 'package/gitguardex/src', 'cli', 'args.js'), 'utf8');
  const cliSource = fs.readFileSync(path.join(repoRoot, 'package/gitguardex/src', 'cli', 'main.js'), 'utf8');
  const doctorCmdSource = fs.readFileSync(
    path.join(repoRoot, 'package/gitguardex/src', 'cli', 'commands', 'doctor.js'),
    'utf8',
  );
  assert.match(argsSource, /function parseDoctorArgs\(rawArgs(?:, options = \{\})?\)/);
  // Doctor handler moved to src/cli/commands/doctor.js after the dispatcher
  // split; main.js now just imports and routes to it.
  assert.match(doctorCmdSource, /function doctor\(rawArgs\)/);
  assert.match(cliSource, /require\('\.\/commands\/doctor'\)\.doctor/);
  assert.doesNotMatch(cliSource, /function doctorAudit\(rawArgs\)/);
  assert.doesNotMatch(cliSource, /function installMany\(rawArgs\)/);
  assert.doesNotMatch(cliSource, /function initWorkspace\(rawArgs\)/);
});

test('cli main delegates extracted seams and keeps doctor single-source', () => {
  const cliSource = fs.readFileSync(path.join(repoRoot, 'package/gitguardex/src', 'cli', 'main.js'), 'utf8');
  const doctorCmdSource = fs.readFileSync(
    path.join(repoRoot, 'package/gitguardex/src', 'cli', 'commands', 'doctor.js'),
    'utf8',
  );
  const finishCmdSource = fs.readFileSync(
    path.join(repoRoot, 'package/gitguardex/src', 'cli', 'commands', 'finish.js'),
    'utf8',
  );
  const sandboxSharedSource = fs.readFileSync(
    path.join(repoRoot, 'package/gitguardex/src', 'cli', 'shared', 'sandbox.js'),
    'utf8',
  );
  const miscCmdSource = fs.readFileSync(
    path.join(repoRoot, 'package/gitguardex/src', 'cli', 'commands', 'misc.js'),
    'utf8',
  );
  // main.js must not redefine the dispatch entrypoints — they live in the
  // extracted modules and are imported here.
  assert.doesNotMatch(cliSource, /function doctor\(rawArgs\)/);
  assert.doesNotMatch(cliSource, /function parseSetupArgs\(/);
  assert.doesNotMatch(cliSource, /function parseDoctorArgs\(/);
  assert.doesNotMatch(cliSource, /getSandboxApi|getToolchainApi|getFinishApi/);
  // Doctor is single-sourced in commands/doctor.js.
  const doctorDefs = doctorCmdSource.match(/function doctor\(rawArgs\)/g) || [];
  assert.equal(doctorDefs.length, 1, 'doctor() must not be duplicated');
  // The extracted seams keep their thin wrappers around the underlying modules.
  assert.match(sandboxSharedSource, /function assertProtectedMainWriteAllowed\(options, commandName\)\s*{\s*return sandboxModule\.assertProtectedMainWriteAllowed\(options, commandName\);\s*}/s);
  assert.match(miscCmdSource, /function hook\(rawArgs\)\s*{\s*return hooksModule\.hook\(rawArgs, \{/s);
  assert.match(miscCmdSource, /function internal\(rawArgs\)\s*{\s*return hooksModule\.internal\(rawArgs, \{/s);
  assert.match(finishCmdSource, /function finish\(rawArgs, defaults = \{\}\)\s*{\s*return finishCommands\.finish\(rawArgs, defaults\);\s*}/s);
  assert.match(doctorCmdSource, /printOperations\('Doctor\/fix', fixPayload, (?:singleRepoOptions|options)\.dryRun\);/);
});

test('cli main module loads after extracted arg and dispatch seams move out', () => {
  const result = cp.spawnSync(process.execPath, ['-e', "require('./package/gitguardex/src/cli/main.js')"], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(
    result.status,
    0,
    `src/cli/main.js must load cleanly after seam extraction.\n${(result.stderr || result.stdout || '').trim()}`,
  );
});

test('worktree-change detection uses normal untracked-file mode', () => {
  const gitSource = fs.readFileSync(path.join(repoRoot, 'package/gitguardex/src', 'git', 'index.js'), 'utf8');
  assert.match(gitSource, /'status',\s*'--porcelain',\s*'--untracked-files=normal',\s*'--'/s);
});
