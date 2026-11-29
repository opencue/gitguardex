const assert = require('node:assert/strict');
const test = require('node:test');
const { mergeEvidence } = require('../package/gitguardex/src/pull-request/evidence');
const {
  improvementItems,
  improvementMarker,
  readPublishedImprovements
} = require('../package/gitguardex/src/pull-request/value-history');

const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const url = 'https://github.com/opencue/example/pull/42';
const pr = {
  number: 42,
  url,
  headRefOid: head,
  baseRefOid: base,
  baseRefName: 'main',
  isDraft: false,
  state: 'OPEN',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: '',
  statusCheckRollup: []
};

function fixture({
  snapshot = pr,
  current = snapshot,
  reviews = [],
  comments = [],
  commentBody,
  createdId = 888,
  events = []
} = {}) {
  const writes = [];
  let reads = 0;
  const runner = (_bin, args) => {
    const json = (data) => ({ status: 0, stdout: JSON.stringify(data) });
    const lines = (values) => ({
      status: 0,
      stdout: values.map((value) => JSON.stringify(value)).join('\n')
    });
    if (args[0] === 'pr') return json(reads++ === 0 ? snapshot : current);
    if (args[0] === 'rev-parse') return { status: 1 }; // No local gate receipt.
    assert.equal(args[0], 'api');
    assert.equal(args[2], 'github.com');
    if (args.includes('--method')) {
      writes.push(args);
      if (args.includes('DELETE')) return { status: 0, stdout: '' };
      const id = args.includes('POST') ? createdId : 888;
      return json({ id, html_url: `${url}#issuecomment-${id}` });
    }
    if (args.includes('user')) return json('gx-owner');
    if (args.includes('repos/opencue/example/issues/comments/888')) return json(commentBody);
    if (args.includes('repos/opencue/example/pulls/42/reviews?per_page=100')) {
      const revision = reads === 1 ? snapshot : current;
      assert.ok(args.at(-1).includes(`.commit_id == "${revision.headRefOid}"`));
      return lines(reviews);
    }
    if (args.includes('repos/opencue/example/issues/42/timeline?per_page=100'))
      return lines(events);
    if (args.includes('repos/opencue/example/issues/42/comments?per_page=100')) {
      assert.match(args.at(-1), /\.user\.login == "gx-owner".*gitguardex:merge-evidence/);
      if (comments === null) return { status: 1, stderr: 'rate limit exceeded' };
      return lines(comments);
    }
    assert.fail(`Unexpected gh args: ${JSON.stringify(args)}`);
  };
  return { runner, writes };
}

test('read-only card records exact revisions, check reruns, a report link and a GitHub dismissal reason', () => {
  const { runner, writes } = fixture({
    snapshot: {
      ...pr,
      statusCheckRollup: [
        { name: 'ci', workflowName: 'Build', conclusion: 'CANCELLED', startedAt: '2026-01-01' },
        { name: 'ci', workflowName: 'Build', conclusion: 'SUCCESS', startedAt: '2026-01-02' },
        { name: 'lint', workflowName: 'Build', conclusion: 'FAILURE' }
      ]
    },
    reviews: [
      { id: 21, marked: true, state: 'COMMENTED', commit_id: head },
      { id: 22, state: 'DISMISSED', commit_id: head },
      { id: 23, marked: true, state: 'COMMENTED', commit_id: base }
    ],
    events: [{ id: '22', reason: 'Duplicate review; replaced by #21.' }]
  });
  const { body } = mergeEvidence('/repo', '42', { runner });
  assert.ok(body.includes(head) && body.includes(base));
  assert.match(body, /1 passed · 1 failed\/cancelled/);
  assert.match(body, /\/checks\)/);
  assert.match(body, /Investigate failed or cancelled checks: `lint`/);
  assert.match(body, /pullrequestreview-21\).*not independently verified/);
  assert.doesNotMatch(body, /pullrequestreview-23/);
  assert.match(body, /pullrequestreview-22\).*Duplicate review/);
  assert.match(body, /not approval or merge authorization/);
  assert.deepEqual(writes, []);
});

test('missing CI does not turn a clean GitHub merge state into a passing verdict', () => {
  const { runner } = fixture();
  const { body } = mergeEvidence('/repo', '42', { runner });
  assert.match(body, /None reported \(not a pass\)/);
  assert.match(body, /CI not confirmed/);
  assert.match(body, /No GitGuardex review reported for this head/);
});

test('only revision-scoped, authorized GitGuardex dismissals are rendered with a reason', () => {
  const [item] = improvementItems(['Cover retry'], 'c'.repeat(64));
  const review = {
    state: 'COMMENTED',
    author_association: 'MEMBER',
    author_type: 'User',
    login: 'writer',
    commit_id: head
  };
  const { runner } = fixture({
    snapshot: { ...pr, statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }] },
    events: [{ id: '24', reason: 'Replaced review.' }]
  });
  const render = (
    permission, targetBase, reissuedHead = head, reissuedBase = base, reissuedDismissal,
    dismissalBase = targetBase
  ) => {
    let reviewFetches = 0;
    const { body } = mergeEvidence('/repo', '42', {
      runner: (bin, args) => {
        if (args.some((arg) => arg.endsWith('/pulls/42/reviews?per_page=100'))) reviewFetches++;
        if (args.includes('repos/opencue/example/collaborators/writer/permission')) {
          assert.equal(args[2], 'github.com');
          if (permission === null) return { status: 1, stderr: 'permission lookup failed' };
          return { status: 0, stdout: JSON.stringify(permission) };
        }
        if (args.includes('repos/opencue/example/pulls/42/reviews?per_page=100')) {
          return {
            status: 0,
            stdout: [
              {
                ...review,
                id: 20,
                body: `<!-- gitguardex:pr-review -->\n${improvementMarker([item], [], targetBase)}`
              },
              ...(dismissalBase ? [{
                ...review,
                id: 21,
                body: `/gx-dismiss-improvement 20 ${item.id} ${head} ${dismissalBase} Covered by integration tests.`
              }] : []),
              {
                ...review,
                id: 22,
                commit_id: reissuedHead,
                body: `<!-- gitguardex:pr-review -->\n${improvementMarker([item], [], reissuedBase)}`
              },
              ...(reissuedDismissal ? [{ ...review, id: 23, body: reissuedDismissal }] : []),
              { id: 24, state: 'DISMISSED', commit_id: head }
            ]
              .map((entry) => JSON.stringify(entry))
              .join('\n')
          };
        }
        return runner(bin, args);
      }
    });
    assert.equal(reviewFetches, 1, 'the card and waiver replay share a review snapshot');
    return body;
  };
  const reason = /GitGuardex dismissed improvement.*pullrequestreview-21\): `Cover retry` — `Covered by integration tests\.`/;
  assert.match(render('write', base, 'd'.repeat(40)), reason);
  assert.match(render('write', base, head, 'd'.repeat(40)), reason);
  assert.doesNotMatch(render('write', base), reason);
  assert.doesNotMatch(render('read', base, 'd'.repeat(40)), reason);
  const unavailableCard = render(null, base, 'd'.repeat(40));
  assert.ok(unavailableCard.includes(head) && unavailableCard.includes(base));
  assert.match(unavailableCard, /1 passed/);
  assert.match(unavailableCard, /pullrequestreview-24\).*Replaced review/);
  assert.doesNotMatch(unavailableCard, reason);
  assert.doesNotMatch(render('write', head, 'd'.repeat(40)), reason);
  const currentReason = /pullrequestreview-23\): `Cover retry` — `Covered on the new base\.`/;
  const currentDismissal = `/gx-dismiss-improvement 22 ${item.id} ${head} ${base} Covered on the new base.`;
  const currentCard = render('write', 'd'.repeat(40), head, base, currentDismissal);
  assert.match(currentCard, currentReason);
  assert.doesNotMatch(currentCard, reason);
  assert.match(render('write', 'd'.repeat(40), head, base, currentDismissal, null), currentReason);
  const cardAfterTwoBaseChanges = render(
    'write', 'd'.repeat(40), head, base, currentDismissal, 'e'.repeat(40)
  );
  assert.match(cardAfterTwoBaseChanges, currentReason);
  assert.doesNotMatch(cardAfterTwoBaseChanges, reason);
  assert.doesNotMatch(
    render('write', 'd'.repeat(40), head, base, currentDismissal.replace(' 22 ', ' 20 ')),
    currentReason
  );
});

test('failed reissue permission lookup discards partial dismissal evidence', () => {
  const [item] = improvementItems(['Cover retry'], 'c'.repeat(64));
  const review = {
    state: 'COMMENTED',
    author_association: 'MEMBER',
    author_type: 'User',
    login: 'writer',
    commit_id: head
  };
  const issuance = {
    ...review,
    id: 20,
    body: `<!-- gitguardex:pr-review -->\n${improvementMarker([item], [], base)}`
  };
  const dismissalEvidence = new Map();
  assert.throws(
    () => readPublishedImprovements('/repo', '42', undefined, {
      head,
      base,
      dismissalEvidence,
      reviews: [
        issuance,
        {
          ...review,
          id: 21,
          body: `/gx-dismiss-improvement 20 ${item.id} ${head} ${base} Covered.`
        },
        { ...issuance, id: 22, login: 'reissuer' }
      ],
      readReviewerPermission: (login) => (login === 'writer' ? 'write' : '')
    }),
    /Cannot verify published required PR improvement history/
  );
  assert.equal(dismissalEvidence.size, 0);
});

test('history skips permission lookup for an older-base dismissal', () => {
  const oldBase = 'd'.repeat(40);
  const [item] = improvementItems(['Cover retry'], 'c'.repeat(64));
  const issuance = {
    id: 20, state: 'COMMENTED', author_association: 'MEMBER', author_type: 'User',
    login: 'issuer', commit_id: head,
    body: `<!-- gitguardex:pr-review -->\n${improvementMarker([item], [], oldBase)}`
  };
  const pending = readPublishedImprovements('/repo', '42', undefined, {
    head,
    base,
    reviews: [issuance, {
      ...issuance, id: 21, login: 'unavailable',
      body: `/gx-dismiss-improvement 20 ${item.id} ${head} ${oldBase} Covered.`
    }],
    readReviewerPermission: (login) => (login === 'issuer' ? 'write' : '')
  });
  assert.deepEqual(pending.map(({ reviewId }) => reviewId), [20]);
});

test('posting updates only the viewer’s matching evidence comment or creates the first one', () => {
  for (const [comments, method, endpoint] of [
    [[888], 'PATCH', 'repos/opencue/example/issues/comments/888'],
    [[], 'POST', 'repos/opencue/example/issues/42/comments']
  ]) {
    const { runner, writes } = fixture({ comments });
    const result = mergeEvidence('/repo', '42', { post: true, runner });
    assert.equal(result.url, `${url}#issuecomment-888`);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].slice(3, 6), ['--method', method, endpoint]);
    assert.match(writes[0].at(-1), /^body=<!-- gitguardex:merge-evidence -->/);
  }
});

test('gated finish replaces the evidence comment only for the expected head and base', () => {
  const { runner, writes } = fixture({ comments: [888], createdId: 889 });
  const options = {
    runner, post: true, expectedHead: head, expectedBase: base,
    expectedBaseBranch: 'main', gatePhase: 'checking'
  };
  for (const mismatch of [
    { expectedHead: base },
    { expectedBase: head },
    { expectedBase: undefined },
    { expectedBaseBranch: 'release' },
    { expectedBaseBranch: undefined }
  ]) {
    assert.throws(() => mergeEvidence('/repo', '42', { ...options, ...mismatch }), /revision does not match/);
  }
  assert.deepEqual(writes, []);

  const { body, commentId } = mergeEvidence('/repo', '42', options);
  assert.match(body, /Checking CI and local verification/);
  assert.equal(commentId, 889);
  assert.deepEqual(writes.map((write) => write.slice(4, 6)), [
    ['POST', 'repos/opencue/example/issues/42/comments'],
    ['DELETE', 'repos/opencue/example/issues/comments/888']
  ]);
});

test('failed lookup or a changed head or base refuses to post', () => {
  for (const [options, error] of [
    [{ comments: null }, /rate limit exceeded/],
    [{ current: { ...pr, baseRefOid: 'c'.repeat(40) } }, /revision changed/],
    [{ current: { ...pr, headRefOid: 'd'.repeat(40) } }, /revision changed/]
  ]) {
    const { runner, writes } = fixture(options);
    assert.throws(() => mergeEvidence('/repo', '42', { post: true, runner }), error);
    assert.deepEqual(writes, []);
  }
});

test('a terminal gate refresh replaces checking status when the PR revision moves', () => {
  const checking = mergeEvidence('/repo', '42', {
    runner: fixture().runner, post: true, expectedHead: head, expectedBase: base,
    expectedBaseBranch: 'main', gatePhase: 'checking'
  }).body;
  for (const [gatePhase, current] of [
    ['paused', { ...pr, headRefOid: 'd'.repeat(40) }],
    ['checked', { ...pr, baseRefOid: 'c'.repeat(40) }],
    ['checked', {
      ...pr,
      baseRefName: 'release',
      statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }]
    }]
  ]) {
    for (const snapshot of [current, pr]) {
      const { runner, writes } = fixture({ snapshot, current, comments: [888], commentBody: checking });
      const { body } = mergeEvidence('/repo', '42', {
        runner,
        post: true,
        expectedHead: head,
        expectedBase: base,
        expectedBaseBranch: 'main',
        checkingBody: checking,
        checkingCommentId: 888,
        gatePhase
      });
      assert.ok(body.includes(current.headRefOid) && body.includes(current.baseRefOid));
      assert.doesNotMatch(body, /Checking CI|Gate completed|Finish stopped/);
      assert.equal(writes.length, 1);
      assert.deepEqual(writes[0].slice(3, 6), [
        '--method',
        'PATCH',
        'repos/opencue/example/issues/comments/888'
      ]);
      assert.equal(writes[0].at(-1), `body=${body}`);
    }
  }
});

test('a stale terminal gate refresh leaves a newer revision’s checking status intact', () => {
  const options = { post: true, expectedBase: base, expectedBaseBranch: 'main' };
  const checkingBody = (snapshot) => mergeEvidence('/repo', '42', {
    ...options,
    runner: fixture({ snapshot }).runner,
    expectedHead: snapshot.headRefOid,
    expectedBaseBranch: snapshot.baseRefName,
    gatePhase: 'checking'
  }).body;
  const original = checkingBody(pr);
  for (const current of [
    { ...pr, headRefOid: 'd'.repeat(40) },
    { ...pr, baseRefName: 'release' }
  ]) {
    const newer = checkingBody(current);
    for (const snapshot of [current, pr]) {
      const { runner, writes } = fixture({ snapshot, current, comments: [888], commentBody: newer });
      assert.throws(() => mergeEvidence('/repo', '42', {
        ...options, runner, expectedHead: head, gatePhase: 'paused', checkingBody: original,
        checkingCommentId: 888
      }), /refusing to publish/);
      assert.deepEqual(writes, []);
    }
  }
});

test('an older gate cannot refresh a newer checking comment on the same revision', () => {
  const options = {
    post: true, expectedHead: head, expectedBase: base, expectedBaseBranch: 'main',
    gatePhase: 'paused', checkingBody: 'old checking status', checkingCommentId: 888
  };
  const newer = fixture({ comments: [888, 889], commentBody: options.checkingBody });
  assert.throws(
    () => mergeEvidence('/repo', '42', { ...options, runner: newer.runner }),
    /no longer belongs/
  );
  assert.deepEqual(newer.writes, []);

  const owned = fixture({ comments: [888], commentBody: options.checkingBody });
  const { body } = mergeEvidence('/repo', '42', { ...options, runner: owned.runner });
  assert.match(body, /Finish stopped without merging/);
  assert.deepEqual(owned.writes[0].slice(4, 6), [
    'PATCH', 'repos/opencue/example/issues/comments/888'
  ]);
});

test('a newer checking publication during a stale terminal PATCH gets a separate comment', () => {
  const options = {
    post: true, expectedHead: head, expectedBase: base, expectedBaseBranch: 'main'
  };
  const checkingBody = 'old checking status';
  const old = fixture({
    snapshot: { ...pr, headRefOid: 'd'.repeat(40) }, comments: [888], commentBody: checkingBody
  });
  const newer = fixture({
    snapshot: { ...pr, headRefOid: 'd'.repeat(40) }, comments: [888], createdId: 889
  });
  assert.throws(() => mergeEvidence('/repo', '42', {
    ...options,
    gatePhase: 'paused',
    checkingBody,
    checkingCommentId: 888,
    runner: (bin, args) => {
      if (!args.includes('PATCH')) return old.runner(bin, args);
      const published = mergeEvidence('/repo', '42', {
        ...options, expectedHead: 'd'.repeat(40), gatePhase: 'checking', runner: newer.runner
      });
      assert.equal(published.commentId, 889);
      assert.deepEqual(newer.writes.map((write) => write.slice(4, 6)), [
        ['POST', 'repos/opencue/example/issues/42/comments'],
        ['DELETE', 'repos/opencue/example/issues/comments/888']
      ]);
      assert.ok(args.includes('repos/opencue/example/issues/comments/888'));
      return { status: 1, stderr: 'HTTP 404' };
    }
  }), /HTTP 404/);
});
