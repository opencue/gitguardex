// Tests for the remote merged-PR branch cleanup pass introduced to delete
// remote branches of merged PRs for ANY branch name (not just agent/* or
// work/*).  The pass runs when --delete-remote-branches is active (the default
// for `gx cleanup`; `--keep-remote` skips it).
//
// Covered cases:
//   (a) merged non-agent branch on origin with matching sha → remote deleted
//   (b) same branch but origin advanced after merge → preserved
//   (c) protected names (main, dev, staging, release/*) never deleted
//   (d) branch checked out in a local worktree → kept
//   (e) open PR → kept
//   (f) --keep-remote (no --delete-remote-branches) / --dry-run → nothing deleted

const {
  test,
  assert,
  fs,
  path,
  initRepo,
  seedCommit,
  runHumanCmd,
  runWorktreePrune: runPrune,
  createFakeGhScript,
  attachOriginRemoteForBranch,
  defineSpawnSuite
} = require('./helpers/install-test-helpers');

// Exercise the real read/push against a disposable bare remote while
// presenting explicit GitHub transport URLs to the PR metadata lookup.
function runWorktreePrune(args, cwd, env, {
  fetchUrl, pushUrl, localLookup, localPaths = false, sshRoute = '', pinnedSsh = false,
  requireProxy = false, lateRewrite = '', partialEnumeration = false, advanceRemote = ''
} = {}) {
  const bin = path.dirname(env.GUARDEX_GH_BIN);
  const gitBin = runHumanCmd('sh', ['-c', 'command -v git'], cwd).stdout.trim();
  const fixtureOrigin = runHumanCmd('git', ['remote', 'get-url', 'origin'], cwd).stdout.trim();
  fs.writeFileSync(path.join(bin, 'git'), [
    '#!/usr/bin/env bash',
    'hookConfig=()',
    'if [[ "$3" == -c && "$4" == core.hooksPath=* && "$5" == push ]]; then',
    '  hookConfig=(-c "$4")',
    '  set -- "$1" "$2" "${@:5}"',
    'fi',
    ...(!localPaths ? [
      'if [[ "$3" == remote && "$4" == get-url && "${@: -1}" == origin ]]; then',
      `  actual=$(${JSON.stringify(gitBin)} "$@" ) || exit 1`,
      `  if [[ "$actual" == *.replacement ]]; then echo 'https://github.com/example/replacement.git'; exit 0; fi`,
      `  if [[ "$5" == --push ]]; then echo '${pushUrl ?? 'https://github.com/example/sample.git/'}';`,
      `  else echo '${fetchUrl ?? 'https://github.com/example/sample.git'}'; fi`,
      '  exit 0',
      'fi'
    ] : []),
    ...(pinnedSsh ? [
      'if [[ "$3" == ls-remote || "$3" == push ]]; then',
      '  [[ "$5" == guardex-prune-* && "$GIT_SSH_VARIANT" == ssh && "$GIT_SSH_COMMAND" == *"HostName=github.com"* &&',
      '     "$GIT_SSH_COMMAND" == *"ProxyCommand=none"* && "$GIT_SSH_COMMAND" == *"StrictHostKeyChecking=yes"* ]] || exit 1',
      'fi'
    ] : []),
    // At the transport boundary map the verified synthetic remote to the
    // disposable repository, never back through the mutable origin alias.
    'if [[ "$3" == push && "$5" == guardex-prune-* ]]; then',
    '  [[ "$6" == :refs/heads/* && "$4" == "--force-with-lease=${6#:}:"* ]] || exit 1',
    'fi',
    'if [[ ( "$3" == push || "$3" == ls-remote ) && "$5" == guardex-prune-* ]]; then',
    ...(pinnedSsh ? [`  exec ${JSON.stringify(gitBin)} "\${hookConfig[@]}" "$@"`] : []),
    '  rewrites=0',
    '  proxy=',
    '  proxy_auth=',
    '  for ((i=0; i<GIT_CONFIG_COUNT; i++)); do',
    '    key=GIT_CONFIG_KEY_$i',
    '    value=GIT_CONFIG_VALUE_$i',
    '    if [[ "${!key}" == url.*.insteadOf && ( "${!value}" == "$5-fetch" || "${!value}" == "$5-push" ) ]]; then',
    `      export "$key="${JSON.stringify(`url.${fixtureOrigin}.insteadOf`)}`,
    '      rewrites=$((rewrites + 1))',
    '    elif [[ "${!key}" == "remote.$5.proxy" ]]; then',
    '      proxy=${!value}',
    '    elif [[ "${!key}" == "remote.$5.proxyAuthMethod" ]]; then',
    '      proxy_auth=${!value}',
    '    fi',
    '  done',
    '  [[ "$rewrites" -eq 2 ]] || exit 1',
    ...(requireProxy ? ['  [[ "$proxy" == "http://proxy.example.invalid:8080" && "$proxy_auth" == "negotiate" ]] || exit 1'] : []),
    ...(lateRewrite ? [
      `  if [[ "$3" == push ]]; then ${JSON.stringify(gitBin)} "$1" "$2" config ${JSON.stringify(`url.${lateRewrite}.insteadOf`)} ${JSON.stringify(fixtureOrigin)} || exit 1; fi`
    ] : []),
    ...(advanceRemote ? [
      `  if [[ "$3" == push ]]; then ${JSON.stringify(gitBin)} --git-dir=${JSON.stringify(fixtureOrigin)} update-ref "\${6#:}" ${JSON.stringify(advanceRemote)} || exit 1; fi`
    ] : []),
    ...(partialEnumeration ? [
      `  if [[ "$3" == ls-remote ]]; then ${JSON.stringify(gitBin)} "$@"; exit 128; fi`
    ] : []),
    'fi',
    localLookup ?? '',
    `exec ${JSON.stringify(gitBin)} "\${hookConfig[@]}" "$@"`
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ssh'), [
    '#!/usr/bin/env bash',
    'if [[ "$*" == "-G -l git -- github.com" ]]; then',
    "  printf '%s\n' 'user git' 'hostname github.com' 'port 22' 'canonicalizehostname false'",
    sshRoute ? `  printf '%s\n' '${sshRoute}'` : '',
    '  exit 0',
    'fi',
    ...(!pinnedSsh ? [] : [
      '[[ "$*" == *"HostName=github.com"* && "$*" == *"StrictHostKeyChecking=yes"* ]] || exit 1',
      'case "${@: -1}" in',
      `  "git-upload-pack 'example/sample.git'"|"git-upload-pack '/example/sample.git'") exec ${JSON.stringify(gitBin)} upload-pack ${JSON.stringify(fixtureOrigin)} ;;`,
      `  "git-receive-pack '/example/sample.git'") exec ${JSON.stringify(gitBin)} receive-pack ${JSON.stringify(fixtureOrigin)} ;;`,
      'esac'
    ]),
    'exit 1'
  ].join('\n'), { mode: 0o755 });
  return runPrune(args, cwd, { ...env, PATH: `${bin}${path.delimiter}${process.env.PATH}` });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Set up a repo with a bare origin that has a pushed branch.
// Returns { repoDir, originPath, branchSha }.
function makeRepoWithRemoteBranch(baseBranch, extraBranch) {
  const repoDir = initRepo({ branch: baseBranch });
  seedCommit(repoDir);

  // Create and push the base branch to a bare origin.
  const originPath = attachOriginRemoteForBranch(repoDir, baseBranch);

  // Create the extra branch from HEAD and push it.
  assert.equal(
    runHumanCmd('git', ['checkout', '-b', extraBranch], repoDir).status,
    0,
    `create branch ${extraBranch}`
  );
  // Add a commit so the branch tip is distinct from the base.
  fs.writeFileSync(path.join(repoDir, 'feature.txt'), `work on ${extraBranch}\n`);
  assert.equal(runHumanCmd('git', ['add', 'feature.txt'], repoDir).status, 0);
  assert.equal(
    runHumanCmd('git', ['commit', '--no-verify', '-m', `add feature for ${extraBranch}`], repoDir)
      .status,
    0,
    'commit feature'
  );
  assert.equal(
    runHumanCmd('git', ['push', 'origin', extraBranch], repoDir).status,
    0,
    `push ${extraBranch} to origin`
  );

  // Record the sha that was pushed.
  const branchSha = runHumanCmd('git', ['rev-parse', 'HEAD'], repoDir).stdout.trim();

  // Return to base branch.
  assert.equal(runHumanCmd('git', ['checkout', baseBranch], repoDir).status, 0);

  return { repoDir, originPath, branchSha };
}

// A fake gh that:
// - reports `mergedBranch` as MERGED with sha `mergedSha` in merged list
// - reports `openBranch` (optional) as open in open list
// - reports no open PRs for everything else
function makeFakeGh({
  mergedBranch = '', mergedSha = '', openBranch = '', openBaseBranch = '', onlyWhenTargeted = false,
  expectedRepo = '', crossRepo = false, beforeMerged = '', lateOpen = '', failedOpen = '', duringOpenRecheck = '', afterHook = false,
  upstream = ''
} = {}) {
  const openLine = openBranch ? `echo '${[openBranch, openBaseBranch].filter(Boolean).join(' ')}'` : 'true';
  const mergedLine = mergedBranch ? `echo '${mergedBranch} ${mergedSha}'` : 'true';
  return createFakeGhScript(
    `if [[ "$1" == api ]]; then echo '${upstream ? 'parent/sample' : 'standalone'}'; exit 0; fi\n` +
    'PREV=""\n' +
      'HAS_MERGED=""\n' +
      'HAS_OPEN=""\n' +
      'HEAD_FILTER=""\n' +
      'BASE_FILTER=""\n' +
      'REPO_FILTER=""\n' +
      'JQ_FILTER=""\n' +
      'JSON_FILTER=""\n' +
      'for arg; do\n' +
      '  if [[ "$PREV" == "--state" && "$arg" == "merged" ]]; then HAS_MERGED=1; fi\n' +
      '  if [[ "$PREV" == "--state" && "$arg" == "open" ]];   then HAS_OPEN=1;   fi\n' +
      '  if [[ "$PREV" == "--head" ]]; then HEAD_FILTER="$arg"; fi\n' +
      '  if [[ "$PREV" == "--base" ]]; then BASE_FILTER="$arg"; fi\n' +
      '  if [[ "$PREV" == "--repo" ]]; then REPO_FILTER="$arg"; fi\n' +
      '  if [[ "$PREV" == "--jq" ]]; then JQ_FILTER="$arg"; fi\n' +
      '  if [[ "$PREV" == "--json" ]]; then JSON_FILTER="$arg"; fi\n' +
      '  PREV="$arg"\n' +
      'done\n' +
      (upstream ? `if [[ "$REPO_FILTER" == github.com/parent/sample ]]; then
        [[ -n "$HAS_OPEN" ]] || exit 1
        if [[ '${upstream}' == batch && -z "$HEAD_FILTER" ]]; then echo '${mergedBranch} main'; fi
        if [[ '${upstream}' == late && "$HEAD_FILTER" == '${mergedBranch}' && -f hook-remote ]]; then echo 42; fi
        exit 0
      fi\n` : '') +
      (expectedRepo ? `[[ "$REPO_FILTER" == '${expectedRepo}' ]] || exit 1\n` : '') +
      'if [[ -n "${HAS_OPEN:-}" ]]; then\n' +
      (failedOpen ? `  if [[ "$${failedOpen === 'head' ? 'HEAD_FILTER' : 'BASE_FILTER'}" == '${mergedBranch}' ]]; then exit 1; fi\n` : '') +
      (duringOpenRecheck ? `  if [[ "$BASE_FILTER" == '${mergedBranch}' ]]; then ${duringOpenRecheck}; fi\n` : '') +
      (lateOpen ? `  if [[ ${afterHook ? '-f hook-remote && ' : ''}"$${lateOpen === 'head' ? 'HEAD_FILTER' : 'BASE_FILTER'}" == '${mergedBranch}' ]]; then echo 42; exit 0; fi\n` : '') +
      `  [[ -z "$HEAD_FILTER" || "$HEAD_FILTER" == '${openBranch}' ]] || exit 0\n` +
      `  [[ -z "$BASE_FILTER" || "$BASE_FILTER" == '${openBaseBranch}' ]] || exit 0\n` +
      (openBranch ? '  if [[ "$JSON_FILTER" == number ]]; then echo 42; exit 0; fi\n' : '') +
      (openBaseBranch
        ? `  if [[ "$JSON_FILTER" == *baseRefName* && "$JQ_FILTER" == *".baseRefName"* ]]; then ${openLine}; else echo '${openBranch}'; fi\n`
        : `  ${openLine}\n`) +
      '  exit 0\n' +
      'fi\n' +
      'if [[ -n "${HAS_MERGED:-}" ]]; then\n' +
      (onlyWhenTargeted ? `  [[ "$HEAD_FILTER" == '${mergedBranch}' ]] || exit 0\n` : '') +
      (crossRepo ? '  [[ "$JSON_FILTER" == *isCrossRepository* && "$JQ_FILTER" == *"select(.isCrossRepository == false)"* ]] && exit 0\n' : '') +
      beforeMerged + '\n' +
      `  ${mergedLine}\n` +
      '  exit 0\n' +
      'fi\n' +
      'echo ""\n'
  );
}

// A fake gh that always fails (simulates gh unavailable).
function fakeGhUnavailable() {
  return createFakeGhScript('exit 1\n');
}

// A fake gh that reports no open or merged PRs.
function fakeGhEmpty() {
  return makeFakeGh();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

defineSpawnSuite('agent-worktree-prune — remote merged-PR pass', () => {
  for (const change of [
    'short origin', 'follow tags', 'locked ref', 'locked then moved', 'rebase-merge', 'rebase-apply', 'bisect',
    'upstream batch', 'upstream late', 'fork clear',
    'none', 'stale tracking ref', 'advanced tracking ref', 'replacement origin', 'late URL rewrite',
    'configured proxy', 'custom tracking ref', 'excluded tracking ref', 'accepting pre-push', 'rejecting pre-push',
    'partial enumeration', 'advanced remote branch', 'late open PR head', 'late open PR base',
    'late local branch', 'late checkout', 'late open PR dry run', 'failed head lookup', 'failed base lookup',
    'shared tracking ref', 'removed shared mapping', 'default pack commands', 'custom vcs',
    'unrelated open PR', 'branch created by pre-push', 'checkout by pre-push',
    'inherited rejecting pre-push', 'branch during push', 'short shared tracking ref',
    'open head in pre-push', 'open base in pre-push'
  ]) {
    test(`pinned cleanup with ${change}: only delete the verified branch and matching tracking ref`, () => {
      const branch = ['late local branch', 'branch created by pre-push', 'branch during push', 'upstream batch', 'upstream late', 'fork clear'].includes(change) ? 'agent/finished'
        : change === 'checkout by pre-push' ? 'work/finished' : 'perf/finished';
      const { repoDir, originPath, branchSha } = makeRepoWithRemoteBranch('main', branch);
      const customTracking = change === 'custom tracking ref' || change === 'excluded tracking ref';
      const trackingRef = `refs/remotes/${customTracking ? 'custom' : 'origin'}/${branch}`;
      const replacement = `${originPath}.replacement`;
      const baseSha = runHumanCmd('git', ['rev-parse', 'main'], repoDir).stdout.trim();
      if (change.startsWith('rebase-')) {
        const wt = path.join(path.dirname(repoDir), 'rebasing');
        assert.equal(runHumanCmd('git', ['worktree', 'add', '--detach', wt, branch], repoDir).status, 0);
        const state = path.join(runHumanCmd('git', ['rev-parse', '--absolute-git-dir'], wt).stdout.trim(), change);
        fs.mkdirSync(state);
        fs.writeFileSync(path.join(state, 'head-name'), `refs/heads/${branch}\n`);
      } else if (change === 'bisect') {
        const wt = path.join(path.dirname(repoDir), 'bisecting');
        assert.equal(runHumanCmd('git', ['worktree', 'add', '--detach', wt, branch], repoDir).status, 0);
        const gitDir = runHumanCmd('git', ['rev-parse', '--absolute-git-dir'], wt).stdout.trim();
        fs.writeFileSync(path.join(gitDir, 'BISECT_START'), `${branch}\n`);
      } else if (change !== 'late checkout') assert.equal(runHumanCmd('git', ['branch', '-D', branch], repoDir).status, 0);
      assert.equal(runHumanCmd('git', ['update-ref', trackingRef, change === 'stale tracking ref' ? baseSha : branchSha], repoDir).status, 0);
      assert.equal(runHumanCmd('git', ['push', 'origin', `${branchSha}:refs/tags/${branch}`], repoDir).status, 0);
      const lock = path.join(repoDir, '.git', trackingRef + '.lock');
      if (change.startsWith('locked')) fs.writeFileSync(lock, '');
      if (change === 'short origin') {
        assert.equal(runHumanCmd('git', ['config', 'remote.origin.fetch', '+refs/heads/*:remotes/origin/*'], repoDir).status, 0);
      }
      if (change === 'follow tags') {
        assert.equal(runHumanCmd('git', ['tag', '-a', 'unpublished', '-m', 'private', 'main'], repoDir).status, 0);
        assert.equal(runHumanCmd('git', ['config', 'push.followTags', 'true'], repoDir).status, 0);
      }
      if (change === 'upstream late') {
        fs.writeFileSync(path.join(repoDir, '.git/hooks/pre-push'), '#!/bin/sh\ntouch hook-remote\n', { mode: 0o755 });
      }

      if (customTracking) {
        assert.equal(runHumanCmd('git', ['config', '--add', 'remote.origin.fetch', '+refs/heads/perf/*:refs/remotes/custom/perf/*'], repoDir).status, 0);
        if (change === 'excluded tracking ref') {
          assert.equal(runHumanCmd('git', ['config', '--add', 'remote.origin.fetch', '^refs/heads/perf/*'], repoDir).status, 0);
        }
      }
      if (change === 'custom vcs') {
        assert.equal(runHumanCmd('git', ['config', 'remote.origin.vcs', 'custom'], repoDir).status, 0);
      }
      if (change.endsWith('shared tracking ref') || change === 'removed shared mapping') {
        const dest = change.startsWith('short ') ? 'remotes/origin/*' : 'refs/remotes/origin/*';
        assert.equal(runHumanCmd('git', ['config', 'remote.other.fetch', `+refs/heads/*:${dest}`], repoDir).status, 0);
      }
      if (change === 'default pack commands') {
        assert.equal(runHumanCmd('git', ['config', 'remote.origin.uploadpack', 'git-upload-pack'], repoDir).status, 0);
        assert.equal(runHumanCmd('git', ['config', 'remote.origin.receivepack', 'git-receive-pack'], repoDir).status, 0);
      }
      if (change.endsWith('pre-push')) {
        const hooks = path.join(repoDir, 'local-hooks');
        fs.mkdirSync(hooks);
        assert.equal(runHumanCmd('git', ['config', 'core.hooksPath', './local-hooks'], repoDir).status, 0);
        fs.writeFileSync(path.join(hooks, 'pre-push'), [
          '#!/bin/sh',
          '[ "$(git config --get core.hooksPath)" = "./local-hooks" ] || exit 1',
          'printf "%s\\n" "$1" > hook-remote',
          'cat > hook-refs',
          ...(change === 'branch created by pre-push' ? [`git branch '${branch}' '${branchSha}' || exit 1`] : []),
          ...(change === 'checkout by pre-push' ? [`git checkout -b '${branch}' '${branchSha}' || exit 1`] : []),
          change.endsWith('rejecting pre-push') ? '[ "$1" != origin ]' : '[ "$1" = origin ]'
        ].join('\n'), { mode: 0o755 });
      }

      let beforeMerged = '';
      if (change === 'removed shared mapping') {
        beforeMerged = 'git config --unset remote.other.fetch || exit 1';
      } else if (change === 'advanced tracking ref') {
        beforeMerged = `git update-ref "${trackingRef}" "${baseSha}" || exit 1`;
      } else if (change === 'replacement origin' || change === 'late URL rewrite') {
        assert.equal(runHumanCmd('git', ['clone', '--bare', originPath, replacement], repoDir).status, 0);
        if (change === 'replacement origin') beforeMerged = `git remote set-url origin ${JSON.stringify(replacement)} || exit 1`;
      } else if (change === 'configured proxy') {
        assert.equal(runHumanCmd('git', ['config', 'remote.origin.proxy', 'http://proxy.example.invalid:8080'], repoDir).status, 0);
        assert.equal(runHumanCmd('git', ['config', 'remote.origin.proxyAuthMethod', 'negotiate'], repoDir).status, 0);
      }
      const { fakeBin } = makeFakeGh({
        mergedBranch: branch, mergedSha: branchSha, beforeMerged,
        upstream: change.startsWith('upstream ') || change === 'fork clear' ? change.split(' ')[1] : '',
        ...(change === 'unrelated open PR' ? { openBranch: 'feature/other', openBaseBranch: 'main' } : {}),
        afterHook: change.startsWith('open '),
        lateOpen: change.startsWith('open ') ? change.split(' ')[1]
          : change === 'late open PR head' ? 'head' : change.startsWith('late open PR') ? 'base' : '',
        failedOpen: change.startsWith('failed ') ? change.split(' ')[1] : '',
        duringOpenRecheck: change === 'late local branch' ? `git branch '${branch}' '${branchSha}' || exit 1`
          : change === 'late checkout' ? `git checkout '${branch}' || exit 1` : ''
      });
      const args = ['--base', 'main', '--delete-remote-branches', '--include-pr-merged'];
      if (change.endsWith('dry run')) args.push('--dry-run');
      const result = runWorktreePrune(args, repoDir, {
        ...(change.startsWith('inherited ') ? { GIT_CONFIG_PARAMETERS: "'core.hooksPath'='./local-hooks'" } : {}),
        GUARDEX_GH_BIN: path.join(fakeBin, 'gh'),
        GUARDEX_PRUNE_NOW_EPOCH: '0'
      }, {
        localLookup: change === 'branch during push' ? `if [[ "$3" == push ]]; then git branch '${branch}' '${branchSha}' || exit 1; fi` : '',
        lateRewrite: change === 'late URL rewrite' ? replacement : '',
        requireProxy: change === 'configured proxy',
        partialEnumeration: change === 'partial enumeration',
        advanceRemote: change === 'advanced remote branch' ? baseSha : ''
      });

      assert.equal(result.status, 0, result.stderr);
      const rejected = change.endsWith('rejecting pre-push') || change.startsWith('open ') ||
        change.startsWith('rebase-') || change === 'bisect' || change.startsWith('upstream ') || change === 'fork clear' ||
        ['branch during push', 'partial enumeration', 'advanced remote branch', 'late local branch', 'late checkout'].includes(change) ||
        change.startsWith('late open PR') || change.startsWith('failed ') || change.endsWith('by pre-push') || change === 'custom vcs';
      if (!rejected) assert.match(result.stdout, /Deleted remote merged-PR branch/);
      if (change === 'fork clear') assert.match(result.stderr, /fork network, open PRs in other forks cannot be ruled out/);
      if (change.endsWith('dry run')) assert.doesNotMatch(result.stdout, /Would delete remote merged-PR branch/);
      if (change.endsWith('pre-push')) {
        assert.equal(fs.readFileSync(path.join(repoDir, 'hook-remote'), 'utf8').trim(), 'origin');
        assert.ok(fs.readFileSync(path.join(repoDir, 'hook-refs'), 'utf8').includes(`refs/heads/${branch}`));
        if (change.endsWith('by pre-push')) {
          assert.equal(runHumanCmd('git', ['rev-parse', `refs/heads/${branch}`], repoDir).stdout.trim(), branchSha);
        }
      }
      // Inspect the bare repository directly: the late rewrite would also
      // redirect an ls-remote assertion to the alternate repository.
      const refs = runHumanCmd('git', [
        `--git-dir=${originPath}`, 'for-each-ref', '--format=%(objectname)%09%(refname)',
        `refs/heads/${branch}`, `refs/tags/${branch}`, 'refs/tags/unpublished'
      ], repoDir);
      assert.equal(refs.status, 0, refs.stderr);
      assert.equal(refs.stdout.trim(), [
        ...(rejected ? [`${change === 'advanced remote branch' ? baseSha : branchSha}\trefs/heads/${branch}`] : []),
        `${branchSha}\trefs/tags/${branch}`
      ].join('\n'));
      if (change.startsWith('locked')) {
        assert.match(result.stderr, /locked tracking ref/);
        fs.unlinkSync(lock);
        if (change === 'locked then moved') {
          assert.equal(runHumanCmd('git', ['update-ref', trackingRef, baseSha], repoDir).status, 0);
        }
        const retry = runWorktreePrune(args, repoDir, { GUARDEX_GH_BIN: path.join(fakeBin, 'gh'), GUARDEX_PRUNE_NOW_EPOCH: '0' });
        assert.equal(retry.status, 0, retry.stderr);
        if (change === 'locked then moved') {
          assert.equal(runHumanCmd('git', ['rev-parse', trackingRef], repoDir).stdout.trim(), baseSha);
          return;
        }
      }
      const tracking = runHumanCmd('git', ['rev-parse', '--verify', trackingRef], repoDir);
      // Repointing origin (including via URL rewrite) must leave its tracking
      // ref alone even though the pinned push targeted the original repository.
      if (!rejected && !change.endsWith('shared tracking ref') && !['advanced tracking ref', 'replacement origin', 'late URL rewrite', 'excluded tracking ref', 'removed shared mapping'].includes(change)) {
        assert.notEqual(tracking.status, 0);
      } else {
        assert.equal(tracking.status, 0, tracking.stderr);
        assert.equal(tracking.stdout.trim(), change === 'advanced tracking ref' ? baseSha : branchSha);
      }
      if (change === 'replacement origin' || change === 'late URL rewrite') {
        const refs = runHumanCmd('git', [
          `--git-dir=${replacement}`, 'for-each-ref', '--format=%(objectname)%09%(refname)', `refs/heads/${branch}`
        ], repoDir);
        assert.equal(refs.status, 0, refs.stderr);
        assert.equal(refs.stdout.trim(), `${branchSha}\trefs/heads/${branch}`);
      }
    });
  }

  for (const { prefix, preserve, targeted, localChild, credentialUrl, ssh, defaultPorts } of [
    { prefix: 'agent' },
    { prefix: 'work' },
    { prefix: 'agent', targeted: true },
    { prefix: 'work', credentialUrl: true },
    { prefix: 'agent', ssh: true },
    { prefix: 'agent', ssh: true, defaultPorts: true },
    { prefix: 'work', defaultPorts: true },
    { prefix: 'agent', preserve: 'rerouted SSH hostname', ssh: true },
    { prefix: 'agent', preserve: 'SSH proxy', ssh: true },
    { prefix: 'agent', preserve: 'custom Git SSH command', ssh: true },
    { prefix: 'agent', localChild: true },
    { prefix: 'agent', preserve: 'open dependent PR' },
    { prefix: 'agent', preserve: 'local branch' },
    { prefix: 'agent', preserve: 'different push remote' },
    { prefix: 'agent', preserve: 'multiple push remotes' },
    { prefix: 'agent', preserve: 'ambiguous push URL' },
    { prefix: 'agent', preserve: 'local filesystem remote' },
    { prefix: 'agent', preserve: 'relative filesystem remote' },
    { prefix: 'agent', preserve: 'dangling symbolic branch' },
    { prefix: 'agent', preserve: 'local ref lookup error' },
    { prefix: 'agent', preserve: 'local ref lookup warning' },
    { prefix: 'agent', preserve: 'fork PR' }
  ]) {
    const outcome = preserve ?? (defaultPorts ? 'accept explicit default port' : ssh ? 'delete through standard SSH' : targeted ? 'look up older PR by head' : localChild ? 'ignore local descendant ref' : credentialUrl ? 'strip userinfo before querying GitHub' : 'delete remote-only ref');
    test(`remote merged ${prefix} branch: ${outcome}`, () => {
      const branch = `${prefix}/finished`;
      const { repoDir, originPath, branchSha } = makeRepoWithRemoteBranch('main', branch);
      if (preserve !== 'local branch') {
        assert.equal(runHumanCmd('git', ['branch', '-D', branch], repoDir).status, 0);
      }
      if (localChild) {
        assert.equal(runHumanCmd('git', ['branch', `${branch}/child`], repoDir).status, 0);
      }
      if (preserve === 'dangling symbolic branch') {
        assert.equal(runHumanCmd('git', ['symbolic-ref', `refs/heads/${branch}`, 'refs/heads/missing'], repoDir).status, 0);
      }
      if (preserve === 'custom Git SSH command') {
        assert.equal(runHumanCmd('git', ['config', 'core.sshCommand', 'false'], repoDir).status, 0);
      }
      const pushRemotes = preserve === 'different push remote' || preserve === 'multiple push remotes';
      const localPaths = preserve?.endsWith('filesystem remote') ?? false;
      const pushRepo = `${originPath}.other`;
      if (pushRemotes) {
        assert.equal(
          runHumanCmd('git', ['clone', '--bare', originPath, pushRepo], repoDir).status,
          0
        );
        if (preserve === 'multiple push remotes') {
          assert.equal(runHumanCmd('git', ['remote', 'set-url', '--add', '--push', 'origin', originPath], repoDir).status, 0);
        }
        assert.equal(runHumanCmd('git', ['remote', 'set-url', '--add', '--push', 'origin', pushRepo], repoDir).status, 0);
      }
      if (preserve === 'relative filesystem remote') {
        assert.equal(runHumanCmd('git', ['clone', '--bare', originPath, 'example/sample'], repoDir).status, 0);
        assert.equal(runHumanCmd('git', ['remote', 'set-url', 'origin', 'example/sample'], repoDir).status, 0);
      }

      const { fakeBin } = makeFakeGh({
        mergedBranch: branch,
        mergedSha: branchSha,
        openBranch: preserve === 'open dependent PR' ? 'feat/stacked' : '',
        openBaseBranch: preserve === 'open dependent PR' ? branch : '',
        onlyWhenTargeted: targeted,
        expectedRepo: credentialUrl || (ssh && !preserve) ? 'github.com/example/sample' : '',
        crossRepo: preserve === 'fork PR'
      });
      const args = ['--base', 'main', '--delete-remote-branches', '--include-pr-merged'];
      if (targeted) args.push('--branch', branch);
      if (preserve !== 'local branch' && !localChild) args.push('--delete-branches');
      const localLookup = preserve?.startsWith('local ref lookup ')
        ? `if [[ "$3" == for-each-ref && "$5" == 'refs/heads/${branch}' ]]; then ${preserve.endsWith('warning') ? 'echo "warning: ignoring broken ref" >&2; exit 0' : 'exit 128'}; fi`
        : undefined;
      const result = runWorktreePrune(args, repoDir, {
        GUARDEX_GH_BIN: path.join(fakeBin, 'gh'),
        GUARDEX_PRUNE_NOW_EPOCH: '0'
      }, {
        fetchUrl: ssh ? 'git@github.com:example/sample.git' :
          credentialUrl ? 'https://example:fixture@github.com/example/sample.git' : undefined,
        pushUrl: preserve === 'different push remote' ? 'https://github.com/example/unrelated.git' :
          preserve === 'multiple push remotes' ? 'https://github.com/example/sample.git\nhttps://github.com/example/unrelated.git' :
          ssh ? `ssh://git@github.com${defaultPorts ? ':22' : ''}/example/sample.git` :
          defaultPorts ? 'https://github.com:443/example/sample.git' :
          preserve === 'ambiguous push URL' ? 'https://github.com/example/sample.git?target=other' : undefined,
        sshRoute: preserve === 'rerouted SSH hostname' ? 'hostname unrelated.example' :
          preserve === 'SSH proxy' ? 'proxycommand other-route' : '',
        pinnedSsh: ssh && !preserve,
        localLookup,
        localPaths
      });

      assert.equal(result.status, 0, result.stderr);
      if (preserve === 'different push remote') assert.match(result.stderr, /fetch and push targets do not match/);
      const remote = runHumanCmd('git', ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], repoDir);
      assert.equal(remote.status, 0, remote.stderr);
      assert.equal(remote.stdout.trim(), preserve ? `${branchSha}\trefs/heads/${branch}` : '');
      if (pushRemotes) {
        const pushRef = runHumanCmd('git', ['ls-remote', '--heads', pushRepo, `refs/heads/${branch}`], repoDir);
        assert.equal(pushRef.status, 0, pushRef.stderr);
        assert.equal(pushRef.stdout.trim(), `${branchSha}\trefs/heads/${branch}`);
      }
    });
  }

  // -------------------------------------------------------------------------
  // (a) Merged non-agent branch on origin with matching sha → deleted
  // -------------------------------------------------------------------------
  test('(a) merged non-agent remote branch with matching sha is deleted', () => {
    const baseBranch = 'main';
    const extraBranch = 'perf/swarm-20261206';
    const { repoDir, branchSha } = makeRepoWithRemoteBranch(baseBranch, extraBranch);

    const { fakeBin } = makeFakeGh({
      mergedBranch: extraBranch,
      mergedSha: branchSha
    });

    const res = runWorktreePrune(['--base', baseBranch, '--delete-remote-branches', '--include-pr-merged'], repoDir, {
      GUARDEX_GH_BIN: path.join(fakeBin, 'gh'),
      GUARDEX_PRUNE_NOW_EPOCH: '0'
    });

    assert.equal(res.status, 0, `prune must exit 0:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    assert.match(
      res.stdout,
      /Deleted remote merged-PR branch.*perf\/swarm-20261206/i,
      `should report deletion: ${res.stdout}`
    );

    // Verify the remote branch is gone.
    const lsRemote = runHumanCmd('git', ['ls-remote', '--heads', 'origin', extraBranch], repoDir);
    assert.equal(
      lsRemote.stdout.trim(),
      '',
      `remote branch ${extraBranch} must be gone after deletion`
    );
  });

  // -------------------------------------------------------------------------
  // (b) Origin advanced after merge → preserved
  // -------------------------------------------------------------------------
  test('(b) origin advanced after merge → remote branch preserved', () => {
    const baseBranch = 'main';
    const extraBranch = 'perf/swarm-be-api';
    const { repoDir, branchSha } = makeRepoWithRemoteBranch(baseBranch, extraBranch);

    // Simulate origin advancing: push a new commit to the branch.
    assert.equal(runHumanCmd('git', ['checkout', extraBranch], repoDir).status, 0);
    fs.writeFileSync(path.join(repoDir, 'extra.txt'), 'more work\n');
    assert.equal(runHumanCmd('git', ['add', 'extra.txt'], repoDir).status, 0);
    assert.equal(
      runHumanCmd('git', ['commit', '--no-verify', '-m', 'extra work after merge'], repoDir).status,
      0
    );
    assert.equal(
      runHumanCmd('git', ['push', 'origin', extraBranch], repoDir).status,
      0,
      'push advanced commit to origin'
    );
    assert.equal(runHumanCmd('git', ['checkout', baseBranch], repoDir).status, 0);

    // gh reports the OLD sha as merged — but origin is now ahead.
    const { fakeBin } = makeFakeGh({
      mergedBranch: extraBranch,
      mergedSha: branchSha
    });

    const res = runWorktreePrune(['--base', baseBranch, '--delete-remote-branches', '--include-pr-merged'], repoDir, {
      GUARDEX_GH_BIN: path.join(fakeBin, 'gh'),
      GUARDEX_PRUNE_NOW_EPOCH: '0'
    });

    assert.equal(res.status, 0, `prune must exit 0:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    // Deletion must NOT be reported.
    assert.doesNotMatch(
      res.stdout,
      /Deleted remote merged-PR branch.*perf\/swarm-be-api/i,
      `advanced branch must NOT be deleted: ${res.stdout}`
    );

    // Verify the remote branch still exists.
    const lsRemote = runHumanCmd('git', ['ls-remote', '--heads', 'origin', extraBranch], repoDir);
    assert.ok(
      lsRemote.stdout.includes(extraBranch),
      `remote branch ${extraBranch} must still exist when origin advanced`
    );
  });

  // -------------------------------------------------------------------------
  // (c) Protected names never deleted
  // -------------------------------------------------------------------------
  test('(c) protected branch names (main, dev, staging, release/*) are never deleted', () => {
    const baseBranch = 'main';
    // We test that the prune script skips protected names by pushing them to
    // origin and ensuring they survive even when gh marks them as "merged".
    const repoDir = initRepo({ branch: baseBranch });
    seedCommit(repoDir);
    const originPath = attachOriginRemoteForBranch(repoDir, baseBranch);

    // Push a dev branch and a release branch.
    for (const protectedBranch of ['dev', 'develop', 'release/1.0']) {
      assert.equal(runHumanCmd('git', ['checkout', '-b', protectedBranch], repoDir).status, 0);
      fs.writeFileSync(path.join(repoDir, `${protectedBranch.replace('/', '-')}.txt`), 'x\n');
      assert.equal(runHumanCmd('git', ['add', '.'], repoDir).status, 0);
      assert.equal(
        runHumanCmd('git', ['commit', '--no-verify', '-m', `add ${protectedBranch}`], repoDir)
          .status,
        0
      );
      assert.equal(runHumanCmd('git', ['push', 'origin', protectedBranch], repoDir).status, 0);
      assert.equal(runHumanCmd('git', ['checkout', baseBranch], repoDir).status, 0);
    }

    // Build a fake gh that marks dev as merged (but script must refuse because
    // "dev" is a protected name).
    const devSha = runHumanCmd('git', ['rev-parse', 'origin/dev'], repoDir).stdout.trim();
    const { fakeBin } = makeFakeGh({ mergedBranch: 'dev', mergedSha: devSha });

    const res = runWorktreePrune(['--base', baseBranch, '--delete-remote-branches', '--include-pr-merged'], repoDir, {
      GUARDEX_GH_BIN: path.join(fakeBin, 'gh'),
      GUARDEX_PRUNE_NOW_EPOCH: '0'
    });

    assert.equal(res.status, 0, `prune must exit 0:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);

    // All protected branches must still exist on origin.
    for (const protectedBranch of ['dev', 'develop', 'release/1.0']) {
      const lsRemote = runHumanCmd(
        'git',
        ['ls-remote', '--heads', 'origin', protectedBranch],
        repoDir
      );
      assert.ok(
        lsRemote.stdout.includes(protectedBranch),
        `protected branch ${protectedBranch} must NOT be deleted`
      );
    }
    // main (the base branch) must also survive.
    const mainLs = runHumanCmd('git', ['ls-remote', '--heads', 'origin', 'main'], repoDir);
    assert.ok(mainLs.stdout.includes('main'), 'base branch main must not be deleted');
    void originPath;
  });

  // -------------------------------------------------------------------------
  // (d) Branch checked out in a local worktree → kept
  // -------------------------------------------------------------------------
  test('(d) branch checked out in a local worktree is preserved', () => {
    const baseBranch = 'main';
    const extraBranch = 'feat/active-work';
    const { repoDir, branchSha } = makeRepoWithRemoteBranch(baseBranch, extraBranch);

    // Create a local worktree that checks out the branch.
    const wtPath = path.join(path.dirname(repoDir), 'active-wt');
    assert.equal(
      runHumanCmd('git', ['worktree', 'add', wtPath, extraBranch], repoDir).status,
      0,
      'create local worktree'
    );

    const { fakeBin } = makeFakeGh({
      mergedBranch: extraBranch,
      mergedSha: branchSha
    });

    const res = runWorktreePrune(['--base', baseBranch, '--delete-remote-branches', '--include-pr-merged'], repoDir, {
      GUARDEX_GH_BIN: path.join(fakeBin, 'gh'),
      GUARDEX_PRUNE_NOW_EPOCH: '0'
    });

    assert.equal(res.status, 0, `prune must exit 0:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    assert.doesNotMatch(
      res.stdout,
      /Deleted remote merged-PR branch.*feat\/active-work/i,
      `branch in a worktree must NOT be deleted: ${res.stdout}`
    );

    // Remote branch must still exist.
    const lsRemote = runHumanCmd('git', ['ls-remote', '--heads', 'origin', extraBranch], repoDir);
    assert.ok(
      lsRemote.stdout.includes(extraBranch),
      `remote branch ${extraBranch} must still exist when checked out in a worktree`
    );
  });

  // -------------------------------------------------------------------------
  // (e) Open PR → kept
  // -------------------------------------------------------------------------
  test('(e) branch with an open PR is preserved', () => {
    const baseBranch = 'main';
    const extraBranch = 'fix/open-work';
    const { repoDir, branchSha } = makeRepoWithRemoteBranch(baseBranch, extraBranch);

    // gh reports this branch as BOTH open AND merged (simulates edge case /
    // open PR → open wins, branch preserved).
    const { fakeBin } = makeFakeGh({
      mergedBranch: extraBranch,
      mergedSha: branchSha,
      openBranch: extraBranch
    });

    const res = runWorktreePrune(['--base', baseBranch, '--delete-remote-branches', '--include-pr-merged'], repoDir, {
      GUARDEX_GH_BIN: path.join(fakeBin, 'gh'),
      GUARDEX_PRUNE_NOW_EPOCH: '0'
    });

    assert.equal(res.status, 0, `prune must exit 0:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    assert.doesNotMatch(
      res.stdout,
      /Deleted remote merged-PR branch.*fix\/open-work/i,
      `branch with open PR must NOT be deleted: ${res.stdout}`
    );
    assert.match(
      res.stdout,
      /open.?PR.*fix\/open-work|fix\/open-work.*open.?PR/i,
      `should log open-PR skip: ${res.stdout}`
    );

    // Remote branch must still exist.
    const lsRemote = runHumanCmd('git', ['ls-remote', '--heads', 'origin', extraBranch], repoDir);
    assert.ok(
      lsRemote.stdout.includes(extraBranch),
      `remote branch ${extraBranch} must still exist when it has an open PR`
    );
  });

  // -------------------------------------------------------------------------
  // (f-1) --dry-run: nothing deleted
  // -------------------------------------------------------------------------
  test('(f) --dry-run prints intent but does not delete the remote branch', () => {
    const baseBranch = 'main';
    const extraBranch = 'chore/dry-run-test';
    const { repoDir, branchSha } = makeRepoWithRemoteBranch(baseBranch, extraBranch);

    const { fakeBin } = makeFakeGh({
      mergedBranch: extraBranch,
      mergedSha: branchSha
    });

    const res = runWorktreePrune(
      ['--base', baseBranch, '--delete-remote-branches', '--dry-run', '--include-pr-merged'],
      repoDir,
      { GUARDEX_GH_BIN: path.join(fakeBin, 'gh'), GUARDEX_PRUNE_NOW_EPOCH: '0' }
    );

    assert.equal(res.status, 0, `prune must exit 0:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    assert.match(
      res.stdout,
      /dry.run.*delete.*merged-PR.*chore\/dry-run-test|would delete.*chore\/dry-run-test/i,
      `dry-run must print intent: ${res.stdout}`
    );

    // Remote branch must still exist.
    const lsRemote = runHumanCmd('git', ['ls-remote', '--heads', 'origin', extraBranch], repoDir);
    assert.ok(
      lsRemote.stdout.includes(extraBranch),
      `remote branch ${extraBranch} must NOT be deleted in dry-run mode`
    );
  });

  // -------------------------------------------------------------------------
  // (f-2) Without --delete-remote-branches: nothing deleted
  // -------------------------------------------------------------------------
  test('(f) without --delete-remote-branches the pass does not run', () => {
    const baseBranch = 'main';
    const extraBranch = 'chore/keep-remote-test';
    const { repoDir, branchSha } = makeRepoWithRemoteBranch(baseBranch, extraBranch);

    const { fakeBin } = makeFakeGh({
      mergedBranch: extraBranch,
      mergedSha: branchSha
    });

    // Run WITHOUT --delete-remote-branches (--keep-remote equivalent).
    const res = runWorktreePrune(['--base', baseBranch], repoDir, {
      GUARDEX_GH_BIN: path.join(fakeBin, 'gh'),
      GUARDEX_PRUNE_NOW_EPOCH: '0'
    });

    assert.equal(res.status, 0, `prune must exit 0:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    assert.doesNotMatch(
      res.stdout,
      /Deleted remote merged-PR branch.*chore\/keep-remote-test/i,
      `remote branch must not be deleted when --delete-remote-branches is absent: ${res.stdout}`
    );

    const lsRemote = runHumanCmd('git', ['ls-remote', '--heads', 'origin', extraBranch], repoDir);
    assert.ok(
      lsRemote.stdout.includes(extraBranch),
      `remote branch ${extraBranch} must still exist when --delete-remote-branches is not set`
    );
  });

  // -------------------------------------------------------------------------
  // Also verify: gh unavailable → pass skips entirely (fail closed)
  // -------------------------------------------------------------------------
  test('gh unavailable → remote pass is skipped, no deletion', () => {
    const baseBranch = 'main';
    const extraBranch = 'feat/no-gh';
    const { repoDir } = makeRepoWithRemoteBranch(baseBranch, extraBranch);

    const { fakeBin } = fakeGhUnavailable();

    const res = runWorktreePrune(['--base', baseBranch, '--delete-remote-branches', '--include-pr-merged'], repoDir, {
      GUARDEX_GH_BIN: path.join(fakeBin, 'gh'),
      GUARDEX_PRUNE_NOW_EPOCH: '0'
    });

    assert.equal(res.status, 0, `prune must exit 0:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    assert.doesNotMatch(
      res.stdout,
      /Deleted remote merged-PR branch/i,
      `no branch must be deleted when gh is unavailable: ${res.stdout}`
    );

    const lsRemote = runHumanCmd('git', ['ls-remote', '--heads', 'origin', extraBranch], repoDir);
    assert.ok(
      lsRemote.stdout.includes(extraBranch),
      `remote branch ${extraBranch} must still exist when gh is unavailable`
    );
  });
  test('local branch with unpushed commits survives remote merged-PR deletion', () => {
    const baseBranch = 'main';
    const extraBranch = 'fix/local-ahead';
    const { repoDir, branchSha } = makeRepoWithRemoteBranch(baseBranch, extraBranch);

    // Add a local-only commit on top of the merged head (never pushed).
    assert.equal(runHumanCmd('git', ['checkout', extraBranch], repoDir).status, 0);
    fs.writeFileSync(path.join(repoDir, 'unpushed.txt'), 'local only\n');
    assert.equal(runHumanCmd('git', ['add', 'unpushed.txt'], repoDir).status, 0);
    assert.equal(
      runHumanCmd('git', ['commit', '--no-verify', '-m', 'unpushed work'], repoDir).status,
      0
    );
    const localTip = runHumanCmd('git', ['rev-parse', 'HEAD'], repoDir).stdout.trim();
    assert.equal(runHumanCmd('git', ['checkout', baseBranch], repoDir).status, 0);

    const { fakeBin } = makeFakeGh({ mergedBranch: extraBranch, mergedSha: branchSha });
    const res = runWorktreePrune(['--base', baseBranch, '--delete-remote-branches', '--include-pr-merged'], repoDir, {
      GUARDEX_GH_BIN: path.join(fakeBin, 'gh'),
      GUARDEX_PRUNE_NOW_EPOCH: '0'
    });
    assert.equal(res.status, 0, `prune must exit 0:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);

    const local = runHumanCmd(
      'git',
      ['rev-parse', '--verify', `refs/heads/${extraBranch}`],
      repoDir
    );
    assert.equal(local.status, 0, 'local branch with unpushed commits must be kept');
    assert.equal(local.stdout.trim(), localTip, 'local tip must be unchanged');
  });

  test('remote cleanup keeps a local branch whose tip equals the merged head', () => {
    const extraBranch = 'perf/local-same-tip';
    const { repoDir, branchSha } = makeRepoWithRemoteBranch('main', extraBranch);
    const { fakeBin } = makeFakeGh({ mergedBranch: extraBranch, mergedSha: branchSha });
    const res = runWorktreePrune(['--base', 'main', '--delete-remote-branches', '--include-pr-merged'], repoDir, {
      GUARDEX_GH_BIN: path.join(fakeBin, 'gh'),
      GUARDEX_PRUNE_NOW_EPOCH: '0'
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Deleted remote merged-PR branch/);
    assert.doesNotMatch(res.stdout, /Deleted local merged-PR branch/);
    const local = runHumanCmd('git', ['rev-parse', '--verify', `refs/heads/${extraBranch}`], repoDir);
    assert.equal(local.stdout.trim(), branchSha, 'local branch must survive remote cleanup');
  });

  test('configured protected branch (gx protect add) is never deleted remotely', () => {
    const extraBranch = 'work/integration';
    const { repoDir, originPath, branchSha } = makeRepoWithRemoteBranch('main', extraBranch);
    assert.equal(runHumanCmd('git', ['branch', '-D', extraBranch], repoDir).status, 0);
    assert.equal(runHumanCmd('git', ['config', 'multiagent.protectedBranches', 'dev main master work/integration'], repoDir).status, 0);
    const { fakeBin } = makeFakeGh({ mergedBranch: extraBranch, mergedSha: branchSha });
    const res = runWorktreePrune(['--base', 'main', '--delete-remote-branches', '--include-pr-merged'], repoDir, {
      GUARDEX_GH_BIN: path.join(fakeBin, 'gh'),
      GUARDEX_PRUNE_NOW_EPOCH: '0'
    });
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /Deleted remote merged-PR branch/);
    const refs = runHumanCmd('git', [`--git-dir=${originPath}`, 'for-each-ref', '--format=%(objectname)', `refs/heads/${extraBranch}`], repoDir);
    assert.equal(refs.stdout.trim(), branchSha);
  });

  test('push.recurseSubmodules=only does not stop the remote branch deletion', () => {
    const extraBranch = 'perf/recurse-only';
    const { repoDir, originPath, branchSha } = makeRepoWithRemoteBranch('main', extraBranch);
    assert.equal(runHumanCmd('git', ['config', 'push.recurseSubmodules', 'only'], repoDir).status, 0);
    const { fakeBin } = makeFakeGh({ mergedBranch: extraBranch, mergedSha: branchSha });
    const res = runWorktreePrune(['--base', 'main', '--delete-remote-branches', '--include-pr-merged'], repoDir, {
      GUARDEX_GH_BIN: path.join(fakeBin, 'gh'),
      GUARDEX_PRUNE_NOW_EPOCH: '0'
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Deleted remote merged-PR branch/);
    const refs = runHumanCmd('git', [`--git-dir=${originPath}`, 'for-each-ref', '--format=%(objectname)', `refs/heads/${extraBranch}`], repoDir);
    assert.equal(refs.stdout.trim(), '', 'branch must be gone on the bare remote');
  });
});
