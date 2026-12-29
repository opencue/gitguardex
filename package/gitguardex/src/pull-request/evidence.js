const { URL } = require('node:url');
const { GH_BIN } = require('../context');
const { run } = require('../core/runtime');
const { reviewReceipt } = require('../finish/review-receipt');
const { MARKER: REVIEW_MARKER } = require('../review/pull-request');
const { evidenceCard, MARKER } = require('./evidence-card');
const { DISMISS_PREFIX, IMPROVEMENT_REVIEW, readPublishedImprovements } = require('./value-history');

const REVISION_FIELDS = 'number,url,headRefOid,baseRefOid,baseRefName';
const SHA = /^[a-f0-9]{40}$/;

function gh(runner, cwd, args, lines = false) {
  const result = runner(GH_BIN, args, { cwd, timeout: 30_000, allowFailure: true });
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || '')
      .trim()
      .split('\n')[0];
    throw new Error(
      `gh ${args.slice(0, args[0] === 'api' ? 1 : 2).join(' ')} failed${detail ? `: ${detail}` : ''}`
    );
  }
  return lines
    ? String(result.stdout || '')
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line))
    : JSON.parse(result.stdout);
}

function readPr(runner, cwd, number, fields = REVISION_FIELDS) {
  const pr = gh(runner, cwd, ['pr', 'view', number, '--json', fields]);
  const url = new URL(pr.url);
  const repo = url.pathname.match(/^\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    repo?.[2] !== number ||
    pr.number !== Number(number) ||
    !SHA.test(pr.headRefOid) ||
    !SHA.test(pr.baseRefOid)
  )
    throw new Error('GitHub did not return a valid PR revision.');
  return { ...pr, host: url.host, slug: repo[1] };
}

function mergeEvidence(
  repoRoot,
  number,
  {
    post = false,
    runner = run,
    expectedHead,
    expectedBase,
    expectedBaseBranch,
    gatePhase,
    repair,
    checkingBody,
    retryOnChange = true
  } = {}
) {
  if (!/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number))) {
    throw new Error('Usage: gx pr evidence <number> [--post] [--target <path>]');
  }
  const pr = readPr(
    runner,
    repoRoot,
    number,
    `${REVISION_FIELDS},state,isDraft,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup`
  );
  const terminalRefresh = post && (gatePhase === 'checked' || gatePhase === 'paused');
  const revisionMismatch =
    (expectedHead !== undefined && pr.headRefOid !== expectedHead) ||
    (expectedBase !== undefined && pr.baseRefOid !== expectedBase) ||
    (expectedBaseBranch !== undefined && pr.baseRefName !== expectedBaseBranch);
  if (
    (gatePhase && (!expectedHead || !expectedBase || !expectedBaseBranch)) ||
    (revisionMismatch && !(terminalRefresh && checkingBody))
  ) {
    throw new Error('The PR revision does not match the gated finish; refusing to publish.');
  }
  const observed = new Date().toISOString();
  const api = (...args) => gh(runner, repoRoot, ['api', '--hostname', pr.host, ...args]);
  const endpoint = `repos/${pr.slug}`;
  // Filter at retrieval; never interpret arbitrary Markdown as a clean verdict.
  const page = (suffix, query) =>
    gh(
      runner,
      repoRoot,
      [
        'api',
        '--hostname',
        pr.host,
        '--paginate',
        `${endpoint}/${suffix}?per_page=100`,
        '--jq',
        `${query} | tojson`
      ],
      true
    );
  const history = page(
    `pulls/${number}/reviews`,
    `.[] | select(.commit_id == "${pr.headRefOid}" or ${IMPROVEMENT_REVIEW}) |
      {id, state, commit_id, author_association, author_type: .user.type, login: .user.login,
        marked: ((.body // "") | startswith("${REVIEW_MARKER}")),
        body: (if ${IMPROVEMENT_REVIEW} then .body else null end)}`
  ).filter(({ id }) => Number.isSafeInteger(id) && id > 0);
  const reviews = history.filter(({ commit_id }) => commit_id === pr.headRefOid);
  const report = reviews.findLast(({ marked, state }) => marked && state === 'COMMENTED');
  const dismissedIds = new Set(
    reviews.filter(({ state }) => state === 'DISMISSED').map(({ id }) => id)
  );
  const dismissals = [];
  if (dismissedIds.size) {
    const events = page(
      `issues/${number}/timeline`,
      '.[] | select(.event == "review_dismissed") | .dismissed_review | {id: (.review_id | tostring), reason: .dismissal_message}'
    );
    for (const id of dismissedIds) {
      dismissals.push({ id, reason: events.findLast((event) => event.id === String(id))?.reason });
    }
  }
  if (
    reviews.some(({ body, state }) => state === 'COMMENTED' && body?.startsWith(DISMISS_PREFIX))
  ) {
    const dismissalEvidence = new Map();
    try {
      readPublishedImprovements(repoRoot, number, runner, {
        head: pr.headRefOid,
        base: pr.baseRefOid,
        dismissalEvidence,
        reviews: history,
        readReviewerPermission: (login) =>
          api(`${endpoint}/collaborators/${encodeURIComponent(login)}/permission`, '--jq', '.permission | tojson')
      });
    } catch {
      // Replay clears unverified dismissals. Keep rendering the other evidence.
    }
    for (const { reviewId: id, label, reason } of dismissalEvidence.values()) {
      if (Number.isSafeInteger(id) && id > 0) dismissals.push({ id, label, reason });
    }
  }
  const receipt =
    report &&
    reviewReceipt(
      repoRoot,
      {
        prNumber: pr.number,
        prUrl: pr.url,
        baseBranch: pr.baseRefName,
        head: pr.headRefOid,
        base: pr.baseRefOid
      },
      {},
      runner
    )?.read();
  // The receipt verifies its own review ID and body on GitHub; the display-only
  // report fetched earlier may be from a different observation.
  // Clear a stale in-progress status using current evidence without carrying over the gate result.
  let body = evidenceCard(
    pr,
    report,
    receipt,
    dismissals,
    observed,
    revisionMismatch ? undefined : gatePhase
  );
  if (gatePhase === 'repairing') {
    if (revisionMismatch || !repair?.blockers?.length || pr.state !== 'OPEN')
      throw new Error('Cannot publish a repair report for this PR revision.');
    const items = repair.blockers.slice(0, 30).map(f =>
      `- \`${(f.path + ':' + f.line + ' — ' + f.message).replace(/[\x00-\x1f`]/g, ' ').slice(0, 450).replace(/[\uD800-\uDBFF]$/, '')}\``);
    body += `\n\n**Smart review · round ${repair.round}** — ${repair.total} findings · ${repair.blockers.length} blocking. Repair required before merge.\n` + items.join('\n');
  }
  if (!post) return { body };

  // A failed lookup is not "no comment"; abort instead of creating a duplicate.
  const viewer = api('user', '--jq', '.login | tojson');
  if (!/^[\w-]+$/.test(viewer))
    throw new Error('GitHub did not identify the authenticated comment author.');
  const comments = page(
    `issues/${number}/comments`,
    `.[] | select(.user.login == "${viewer}" and ((.body // "") | startswith("${MARKER}"))) | .id`
  );
  const comment = comments[0];
  if (comments.length && (!Number.isSafeInteger(comment) || comment <= 0)) {
    throw new Error('GitHub did not return a valid evidence comment ID.');
  }
  const revisionChanged = (current) =>
    current.url !== pr.url ||
    current.headRefOid !== pr.headRefOid ||
    current.baseRefOid !== pr.baseRefOid ||
    current.baseRefName !== pr.baseRefName ||
    (gatePhase === 'repairing' && current.state !== 'OPEN');
  const fields = gatePhase === 'repairing' ? `${REVISION_FIELDS},state` : REVISION_FIELDS;
  const current = readPr(runner, repoRoot, number, fields);
  if (revisionChanged(current)) {
    if (terminalRefresh && checkingBody && retryOnChange && current.url === pr.url) {
      return mergeEvidence(repoRoot, number, {
        post,
        runner,
        expectedHead,
        expectedBase,
        expectedBaseBranch,
        gatePhase,
        checkingBody,
        retryOnChange: false
      });
    }
    throw new Error('The PR revision changed; rerun evidence before posting.');
  }
  // Re-read the comment at the point of replacement in case a newer run updated it.
  if (
    revisionMismatch &&
    (!comment || api(`${endpoint}/issues/comments/${comment}`, '--jq', '.body | tojson') !== checkingBody)
  ) {
    throw new Error('The checking comment no longer belongs to this gate; refusing to publish.');
  }
  const result = api(
    '--method',
    comment ? 'PATCH' : 'POST',
    comment ? `${endpoint}/issues/comments/${comment}` : `${endpoint}/issues/${number}/comments`,
    '-f',
    `body=${body}`
  );
  if (gatePhase === 'repairing') {
    if (result.body !== body) throw new Error('GitHub did not confirm the repair evidence.');
    if (revisionChanged(readPr(runner, repoRoot, number, fields))) {
      // Withdraw only our own report. A newer run may already have replaced it.
      const id = comment || result.id;
      const target = `${endpoint}/issues/comments/${id}`;
      if (Number.isSafeInteger(id) && id > 0 && api(target, '--jq', '.body | tojson') === body) {
        api('--method', 'PATCH', target, '-f',
          `body=${MARKER}\n\nPR changed during review. Rerun evidence for the current revision.`);
      }
      throw new Error('The PR revision changed while posting repair evidence.');
    }
  }
  return { body, url: result.html_url };
}

module.exports = { mergeEvidence };
