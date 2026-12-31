'use strict';

// The diff of a pull request GitHub will not render (HTTP 406: more than 300 files, or too many lines),
// made in the local clone: merge base to head, fetched without touching the checkout, a branch or
// FETCH_HEAD. A deleted file keeps its name and status only. Never an empty or partial diff.

const os = require('node:os');
const { GH_BIN } = require('../context');

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const TOO_LARGE = /too_large|diff exceeded the maximum number of (?:files|lines)/i;

// A hook or an outer git may name another repository; undefined takes the name out of the environment.
const NOT_INHERITED = Object.fromEntries(
  ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR'].map((name) => [
    name,
    undefined
  ])
);

const sections = (diff) => diff.split(/(?<=\n)(?=diff --git )/);
/** Without its lines. In a section with lines each of them begins with a sign, so this is never one of them. */
const isBinary = (section) => /\nBinary files [^\n]* differ\n$/.test(section);

const isDiffTooLarge = (stderr) => TOO_LARGE.test(String(stderr || ''));

function localPrDiff(pr, repoRoot, runner) {
  const fail = (reason, result) => {
    const detail = String(result?.stderr || result?.error?.message || '').trim();
    throw new Error(
      `GitHub refused the diff of PR ${pr} for its size and the local diff failed: ${reason}` +
        (detail ? `\n${detail}` : '')
    );
  };
  const exec = (cmd, args, timeout = 120_000) =>
    runner(cmd, args, { cwd: repoRoot, timeout, maxBuffer: 512 * 1024 * 1024, env: NOT_INHERITED });
  const git = (reason, args, timeout) => {
    const result = exec('git', ['--no-replace-objects', ...args], timeout);
    if (result.status !== 0) fail(reason, result);
    return result.stdout || '';
  };
  const has = (sha) => exec('git', ['cat-file', '-e', `${sha}^{commit}`]).status === 0;

  const view = exec(GH_BIN, [
    'pr',
    'view',
    String(pr),
    '--json',
    'number,url,baseRefName,baseRefOid,headRefOid'
  ]);
  if (view.status !== 0)
    fail('cannot read the pull request; check `gh` and the network, then rerun.', view);
  const { number, url, baseRefName, baseRefOid: base, headRefOid: head } = JSON.parse(view.stdout);
  const slug = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/\d+/.exec(url || '')?.[1]?.toLowerCase();
  if (!slug || !Number.isInteger(number) || !baseRefName || !SHA.test(base) || !SHA.test(head)) {
    fail('GitHub did not name the repository, base and head of the pull request.');
  }

  // The configured URL and the rewritten one (url.insteadOf) both count.
  const remotes = git('this is not a git clone; run from a clone of the repository.', ['remote'])
    .split('\n')
    .filter(Boolean);
  const matches = (value) =>
    value
      .trim()
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '')
      .split(/[/:]/)
      .slice(-2)
      .join('/')
      .toLowerCase() === slug;
  const remote = remotes.find((name) =>
    [
      ['config', '--get', `remote.${name}.url`],
      ['remote', 'get-url', name]
    ].some((args) => matches(exec('git', args).stdout || ''))
  );
  if (!remote)
    fail(`this clone has no remote for ${slug}; run from a clone of that repository (--target).`);

  const headRef = `refs/pull/${number}/head`;
  const offline = `cannot fetch from remote "${remote}"; check the network and your access, then rerun.`;
  const listed = git(offline, ['ls-remote', remote, headRef]).split(/\s/)[0];
  if (!listed) fail(`remote "${remote}" has no ${headRef}.`);
  const moved = `the head of the pull request moved (GitHub names ${head}); rerun the review.`;
  if (listed !== head) fail(moved);
  // An empty --refmap keeps remote-tracking branches as they are.
  const fetch = [
    'fetch',
    '--quiet',
    '--no-tags',
    '--no-write-fetch-head',
    '--no-recurse-submodules',
    '--no-prune',
    '--refmap=',
    remote
  ];
  git(offline, [...fetch, `refs/heads/${baseRefName}`, headRef], 600_000);
  if (!has(head)) fail(moved);
  if (!has(base))
    git(`cannot fetch the base commit ${base}; rerun the review.`, [...fetch, base], 600_000);

  const found = exec('git', ['--no-replace-objects', 'merge-base', base, head]);
  const mergeBase = String(found.stdout || '').trim();
  if (found.status !== 0 || !SHA.test(mergeBase)) {
    const shallow = exec('git', ['rev-parse', '--is-shallow-repository']).stdout?.trim() === 'true';
    fail(
      shallow
        ? `this clone is shallow and lacks the merge base; run \`git fetch --unshallow ${remote}\` and rerun.`
        : 'the base and head of the pull request have no common commit in this clone.',
      found
    );
  }

  // Every setting that would change the text is pinned, so the user's git config cannot.
  const render = (...more) =>
    git(
      '`git diff` failed.',
      [
        '-c',
        'core.quotepath=true',
        '-c',
        'diff.noprefix=false',
        '-c',
        'diff.mnemonicPrefix=false',
        '-c',
        'diff.suppressBlankEmpty=false',
        '-c',
        `diff.orderFile=${os.devNull}`,
        '-c',
        `core.attributesFile=${os.devNull}`,
        '-c',
        'core.bigFileThreshold=1g',
        'diff',
        ...more,
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--no-relative',
        '--find-renames',
        '-l100000',
        '--irreversible-delete',
        '--unified=3',
        '--inter-hunk-context=0',
        '--diff-algorithm=myers',
        '--indent-heuristic',
        '--submodule=short',
        '--ignore-submodules=none',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        mergeBase,
        head,
        '--'
      ],
      600_000
    );
  let diff = render();
  // Attributes of the clone or of the tree can call a text file binary. What has no NUL byte is text, as git sees it.
  const shown = sections(diff);
  if (shown.some(isBinary)) {
    const asText = sections(render('--text'));
    if (asText.length !== shown.length) fail('text files that git calls binary cannot be shown.');
    diff = shown
      .map((section, i) => (isBinary(section) && !asText[i].includes('\0') ? asText[i] : section))
      .join('');
  }
  const files = diff.match(/^diff --git /gm)?.length || 0;
  if (!files) fail('the local diff is empty although GitHub found it too large.');
  process.stderr.write(
    `[gitguardex] GitHub refused the diff of PR #${number} for its size; using the local diff of ${files} files.\n`
  );
  return diff;
}

module.exports = { isDiffTooLarge, localPrDiff };
