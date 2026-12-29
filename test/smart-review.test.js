const test = require('node:test');
const assert = require('node:assert/strict');
const { parseFinishArgs } = require('../package/gitguardex/src/cli/args');
const { splitGateReviewFlags } = require('../package/gitguardex/src/cli/commands/branch');
const { runReviewGate } = require('../package/gitguardex/src/finish/review-gate');
const { parallel, publicReview, PUBLIC_REPO } = require('../package/gitguardex/src/review/smart');

const bug = { path: 'a.js', line: 4, message: 'wrong count', severity: 'high' };

test('smart finish and ship keep the gate, opt into repairs, respect explicit limits', () => {
  for (const parse of [parseFinishArgs, splitGateReviewFlags]) {
    const options = parse(['--smart']);
    assert.ok(options.gateReview && options.gateAutofix);
    assert.equal(options.gateAutofixRounds, Infinity);
    assert.equal(parse(['--smart', '--gate-autofix-rounds=2']).gateAutofixRounds, 2);
    assert.throws(() => parse(['--no-gate-review', '--smart']));
    assert.throws(() => parse(['--smart', '--fast']));
  }
});

test('a per-run opt-out overrides the smart environment default', (t) => {
  const previous = process.env.GUARDEX_SMART_REVIEW;
  t.after(() => {
    if (previous === undefined) delete process.env.GUARDEX_SMART_REVIEW;
    else process.env.GUARDEX_SMART_REVIEW = previous;
  });
  process.env.GUARDEX_SMART_REVIEW = '1';
  for (const parse of [parseFinishArgs, splitGateReviewFlags]) {
    assert.equal(parse([]).smart, true);
    for (const flag of ['--no-gate-review', '--skip-review-gate', '--no-gate-autofix'])
      assert.ok(!parse([flag]).smart, flag);
    assert.throws(() => parse(['--smart', '--no-gate-review']), /requires review/);
  }
});

test('both local reviewers start together; duplicates retain the highest severity', async () => {
  const started = [];
  let resume;
  const wait = new Promise((resolve) => {
    resume = resolve;
  });
  const result = parallel(
    {
      provider: 'codex',
      repo: 'other/private',
      settings: { previousImpact: [{ id: 'improvement-1', label: 'Keep retries' }] },
      pr: 1,
      diff: 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-old\n+new\n'
    },
    async (_, provider) => {
      started.push(provider);
      if (provider === 'codex') {
        await wait;
        return { findings: [{ ...bug, severity: 'low' }], graph: 'primary' };
      }
      return {
        findings: [bug, { ...bug, message: 'another defect' }],
        followUp: [
          {
            id: 'improvement-1',
            status: 'still-applies',
            observation: 'Missing retry',
            evidence: { path: 'a.js', line: 1 }
          }
        ],
        value: {
          drivers: [
            {
              area: 'product',
              impact: 'neutral',
              magnitude: 0,
              reason: 'Changes text',
              evidence: { path: 'a.js', line: 1 }
            }
          ],
          improvements: ['Verify new text']
        }
      };
    },
    () => assert.fail('private diff sent externally')
  );
  assert.deepEqual(started, ['codex', 'claude']);
  resume();
  const report = await result;
  assert.equal(report.graph, 'primary');
  assert.equal(report.followUp[0].status, 'still-applies');
  assert.deepEqual(report.value.improvements, ['Verify new text']);
  assert.deepEqual(report.findings, [bug, { ...bug, message: 'another defect' }]);
  await assert.rejects(
    parallel({}, async () => {
      throw new Error('offline');
    }),
    /incomplete/
  );
});

test('a duplicate keeps the only suggestion, distinct findings stay apart', () => {
  const { combine } = require('../package/gitguardex/src/review/smart');
  const fix = { ...bug, severity: 'low', suggestion: 'count + 1' };
  for (const pair of [
    [fix, bug],
    [bug, fix]
  ])
    assert.deepEqual(
      combine(
        pair.map((finding) => ({ findings: [finding] })),
        { diff: '' }
      ).findings,
      [{ ...bug, suggestion: 'count + 1' }]
    );
});

test('a completed smart batch persists blockers before a later batch fails', async (t) => {
  const common = gateDirectory(t);
  const store = require('../package/gitguardex/src/review/smart').rejectedTrees(common, 42);
  const tree = 'c'.repeat(40);
  const job = { pr: 42, diff: 'diff', rejection: { common, tree, blockSeverities: ['critical'] } };
  const review = async () => ({ findings: [bug] });
  await parallel(job, review);
  assert.equal(store.has(tree), false);
  job.rejection.blockSeverities = ['high'];
  await parallel(job, async (_, provider) => ({
    findings: [{ ...bug, severity: provider === 'claude' ? 'critical' : 'high' }]
  }));
  assert.equal(store.has(tree), false);
  delete job.rejection.blockSeverities;
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const batch = parallel(job, (_, provider) => (provider === 'claude' ? pending : review()));
  await new Promise((resolve) => setImmediate(resolve));
  const persisted = store.has(tree);
  release({ findings: [] });
  await batch;
  assert.ok(persisted);
  await assert.rejects(
    parallel(job, async () => {
      throw new Error('offline');
    }),
    /incomplete/
  );
  assert.ok(store.has(tree));
});

test('explicit policies retain confirmed blockers when another reviewer fails', async (t) => {
  const common = gateDirectory(t);
  const store = require('../package/gitguardex/src/review/smart').rejectedTrees(common, 42);
  for (const [severity, blockSeverities, expected] of [
    ['high', ['high'], true],
    ['critical', ['high'], false],
    ['high', ['high', 'critical'], true],
    ['critical', ['high', 'critical'], true],
    ['critical', ['medium', 'critical'], true],
    ['medium', ['medium', 'critical'], true]
  ]) {
    const tree = [severity, ...blockSeverities].join('-');
    const job = { pr: 42, diff: 'diff', rejection: { common, tree, blockSeverities } };
    await assert.rejects(
      parallel(job, async (_, provider) => {
        if (provider === 'claude') throw new Error('offline');
        return { findings: [{ ...bug, severity }] };
      }),
      /claude review incomplete: offline/
    );
    assert.equal(store.has(tree), expected, tree);
  }
});

test('external review matches only the eligible repository regardless of case', async (t) => {
  const key = process.env.OPENROUTER_API_KEY;
  t.after(() => {
    if (key === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = key;
  });
  process.env.OPENROUTER_API_KEY = 'test';
  const calls = [];
  for (const [repo, host] of [
    ['OpenCue/GitGuardEx', 'github.com'],
    ['other/GitGuardEx', 'github.com'],
    [PUBLIC_REPO, 'github.example'],
    [PUBLIC_REPO, undefined]
  ]) {
    const prUrl = host && `https://${host}/${repo}/pull/12`;
    await parallel(
      { repo, pr: 12, prUrl, diff: '' },
      async () => ({ findings: [] }),
      async () => {
        calls.push(repo);
        return { findings: [] };
      }
    );
  }
  assert.deepEqual(calls, ['OpenCue/GitGuardEx']);
});

test('external review uses only anonymously verified published source and a free route', async () => {
  let sent = 0;
  const job = {
    repo: PUBLIC_REPO,
    pr: 12,
    base: 'b',
    head: 'h',
    diff: 'public diff',
    timeout: 5000
  };
  let published = job.diff;
  let content = '{"findings":[]}';
  let refusal;
  const request = async (url, opts) => {
    if (url.startsWith('https://api.github.com/')) {
      assert.equal(opts.headers.Authorization, undefined);
      return {
        ok: true,
        text: async () => published,
        json: async () => ({
          base: { sha: 'b', repo: { private: false, full_name: PUBLIC_REPO.toUpperCase() } },
          head: { sha: 'h' }
        })
      };
    }
    sent++;
    const body = JSON.parse(opts.body);
    assert.equal(body.model, 'openrouter/free');
    assert.equal(body.messages[1].content, job.diff);
    return {
      ok: true,
      json: async () => ({
        choices: [{ finish_reason: 'stop', message: { content, refusal } }]
      })
    };
  };
  await assert.rejects(publicReview({ ...job, diff: 'local change' }, request));
  await assert.rejects(publicReview({ ...job, diff: 'public' }, request));
  await assert.rejects(publicReview({ ...job, diff: 'public diff ' }, request));
  await assert.rejects(publicReview({ ...job, pr: null }, request));
  await assert.rejects(publicReview({ ...job, head: 'new' }, request));
  assert.deepEqual(await publicReview(job, request), { findings: [] });
  const first = 'diff --git a/a b/a\n+a\n';
  const last = 'diff --git a/c b/c\n+c\n';
  published = first + 'diff --git a/b b/b\n+generated\n' + last;
  job.diff = first + last;
  await assert.rejects(
    publicReview({ ...job, diff: job.diff + '+private\n' }, request),
    /not verified/
  );
  assert.deepEqual(await publicReview(job, request), { findings: [] });
  assert.equal(sent, 2);
  published = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-old\n+new\n';
  job.diff = published;
  for (const [path, line, valid] of [
    ['a.js', 1, true],
    ['a.js', 2, false],
    ['missing.js', 1, false]
  ]) {
    content = JSON.stringify({ findings: [{ ...bug, path, line }] });
    const review = publicReview(job, request);
    if (valid) assert.equal((await review).findings[0].message, bug.message);
    else await assert.rejects(review, /Invalid OpenRouter review/);
  }
  for (const patch of [{ severity: ['high'] }, { message: ' ' }]) {
    content = JSON.stringify({ findings: [{ ...bug, line: 1, ...patch }] });
    await assert.rejects(publicReview(job, request), /Invalid OpenRouter review/);
  }
  content = '{"findings":[]}';
  refusal = 'no';
  await assert.rejects(publicReview(job, request), /Incomplete OpenRouter review/);
});

function gateDirectory(t) {
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'smart-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function gate(commonDir, { tree, flags = [], clean = false, duringReview } = {}) {
  let n = 0;
  const head = () => 'head-' + n;
  return runReviewGate(
    {
      repoRoot: '/r',
      worktreePath: '/r',
      branch: 'agent/x/y',
      baseBranch: 'main',
      options: parseFinishArgs(['--smart', ...flags])
    },
    {
      openPullRequest: () => ({ pr: { number: 42 } }),
      readHeadSha: head,
      readBaseSha: () => 'base',
      commonGitDirectory: () => commonDir,
      readTreeSha: () => tree || head(),
      waitForPullRequestHead: () => ({ status: 'current' }),
      runPrReview: (opts) => {
        assert.equal(opts.expectedHeadSha, head());
        assert.equal(opts.repairRound, n + 1);
        duringReview?.();
        return { posted: true, findings: !clean && n < 6 ? [bug] : [] };
      },
      runReviewFix: ({ findings }) => {
        assert.deepEqual(findings, [bug]);
        n++;
        return { status: 'fixed', changedFiles: ['a.js'] };
      },
      pushBranch: () => ({ ok: true }),
      markPullRequestReady: () => {},
      resolveOutdatedReviewThreads: () => ({ ok: true, resolved: 0 }),
      waitForGreenCi: () => ({ status: 'green', pr: { mergeStateStatus: 'CLEAN' } })
    }
  );
}

test('fresh heads continue past five repairs; repeated trees never merge', (t) => {
  assert.equal(gate(gateDirectory(t)).reviewedHeadSha, 'head-6');
  assert.throws(() => gate(gateDirectory(t), { tree: 'unchanged' }), /already blocked/);
});

test('smart finish retries a published blocker after evidence publication fails', (t) => {
  const dir = gateDirectory(t);
  const store = require('../package/gitguardex/src/review/smart').rejectedTrees(dir, 42);
  assert.throws(
    () =>
      gate(dir, {
        duringReview() {
          store.add('head-0');
          throw new Error('publication failed');
        }
      }),
    /publication failed/
  );
  assert.throws(() => gate(dir, { clean: true }), /already blocked/);
  assert.equal(gate(dir).reviewedHeadSha, 'head-6');
});

test('smart finish remembers rejected trees across restarts including the last allowed round', (t) => {
  const commonDir = gateDirectory(t);
  assert.throws(() => gate(commonDir, { flags: ['--gate-autofix-rounds=2'] }), /blocking/);
  for (const tree of ['head-0', 'head-2'])
    assert.throws(() => gate(commonDir, { tree, clean: true }), /already blocked/);
  assert.equal(gate(commonDir, { tree: 'changed', clean: true }).reviewedHeadSha, 'head-0');
});

test('smart finish sees concurrent rejections before accepting or pushing a tree', (t) => {
  for (const clean of [true, false]) {
    const dir = gateDirectory(t);
    const duringReview = () => {
      require('node:fs').mkdirSync(
        require('node:path').join(dir, 'guardex/rejected-trees/42', clean ? 'head-0' : 'head-1')
      );
    };
    assert.throws(
      () => gate(dir, { clean, duringReview }),
      clean ? /already blocked/ : /was not pushed/
    );
  }
});

test('repair publication requires the same open revision after the comment write', () => {
  const { mergeEvidence } = require('../package/gitguardex/src/pull-request/evidence');
  const pr = {
    number: 42,
    url: 'https://github.com/opencue/example/pull/42',
    state: 'OPEN',
    headRefOid: 'a'.repeat(40),
    baseRefOid: 'b'.repeat(40),
    baseRefName: 'main',
    statusCheckRollup: []
  };
  const writes = [];
  function publish(change, { existing = false, message = bug.message, count = 1 } = {}) {
    writes.length = 0;
    const json = (value) => ({ status: 0, stdout: JSON.stringify(value) });
    return mergeEvidence('/repo', '42', {
      post: true,
      gatePhase: 'repairing',
      expectedHead: pr.headRefOid,
      expectedBase: pr.baseRefOid,
      expectedBaseBranch: pr.baseRefName,
      repair: { round: 1, total: 1, blockers: Array(count).fill({ ...bug, message }) },
      runner(_, args) {
        if (args[0] === 'rev-parse') return { status: 1 };
        if (args[0] === 'pr') return json(writes.length ? { ...pr, ...change } : pr);
        if (existing && args.some((arg) => arg.includes('/42/comments?'))) return json(1);
        if (args.includes('--paginate')) return { status: 0, stdout: '' };
        if (args.includes('user')) return json('gx-owner');
        assert.ok(args.includes(existing ? 'PATCH' : 'POST'));
        const body = Buffer.from(args.at(-1).slice(5)).toString('utf8');
        writes.push(body);
        return json({ id: 1, body, html_url: pr.url + '#issuecomment-1' });
      }
    });
  }
  assert.equal(publish({}).url, pr.url + '#issuecomment-1');
  assert.doesNotMatch(publish({}).body, /more blocking findings/);
  assert.match(publish({}, { count: 32 }).body, /2 more blocking findings/);
  const prefix = `${bug.path}:${bug.line} — `;
  for (const length of [448, 449]) {
    const message = 'x'.repeat(length - prefix.length) + '😀';
    assert.equal(publish({}, { message }).body.includes('😀'), length === 448);
  }
  for (const change of [
    { headRefOid: 'c'.repeat(40) },
    { baseRefOid: 'd'.repeat(40) },
    { baseRefName: 'dev' },
    { state: 'CLOSED' }
  ]) {
    for (const existing of [false, true]) {
      assert.throws(() => publish(change, { existing }), /revision changed while posting/);
      // Another run can replace the card at any point after the first write.
      assert.equal(writes.length, 1);
      assert.match(writes[0], /revision above only/);
    }
  }
});

test('ordinary repairs update the card; the final review has no inline comments', (t) => {
  const { runPrReview } = require('../package/gitguardex/src/review/pull-request');
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'smart-card-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const head = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  let blocked = true;
  let tree = 'c'.repeat(40);
  const posts = [];
  const opts = {
    pr: 42,
    provider: 'codex',
    smart: true,
    post: true,
    artifact: path.join(dir, 'report.md'),
    prLens: false,
    abide: false,
    baseBranch: 'main',
    expectedBaseSha: base,
    expectedHeadSha: head,
    repairRound: 1
  };
  const deps = {
    commonGitDirectory: () => dir,
    env: { GUARDEX_REVIEW_BUG_HUNTER: '0' },
    smartReview: (job) => {
      assert.equal(job.prUrl, 'https://github.example/example/private/pull/42');
      return { findings: [{ ...bug, line: 1, severity: blocked ? 'high' : 'low' }] };
    },
    publishEvidence: (_, pr, card) => {
      assert.equal(card.expectedHead, head);
      assert.equal(card.expectedBase, base);
      assert.equal(card.repair.blockers.length, 1);
      return { url: 'https://example.test/card' };
    },
    run(cmd, args) {
      if (cmd === 'git' && args.includes(head + '^{tree}')) return { status: 0, stdout: tree };
      if (cmd === 'git') return { status: 1 };
      if (args[0] === 'repo') return { status: 0, stdout: 'example/private' };
      if (args.includes('.url'))
        return { status: 0, stdout: 'https://github.example/example/private/pull/42' };
      if (args[0] === 'auth' || args.includes('--paginate')) return { status: 0, stdout: '' };
      if (args[1] === 'view')
        return {
          status: 0,
          stdout: args.includes('baseRefOid,headRefOid')
            ? JSON.stringify({ headRefOid: head, baseRefOid: base })
            : head
        };
      if (args[1] === 'diff')
        return {
          status: 0,
          stdout: 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-old\n+new\n'
        };
      assert.ok(args.includes('--input'));
      posts.push(JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1], 'utf8')));
      return { status: 0, stdout: JSON.stringify({ id: 9, commit_id: head }) };
    }
  };
  const key = process.env.OPENROUTER_API_KEY;
  t.after(() => {
    if (key === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = key;
  });
  process.env.OPENROUTER_API_KEY = 'test';
  for (const lookup of [
    { status: 1, stdout: 'partial' },
    { status: 0, stdout: '  ' },
    { status: 0, stdout: 'https://github.com/opencue/gitguardex/pull/999' }
  ]) {
    const run = (cmd, args) => {
      if (args[0] === 'repo') return { status: 0, stdout: PUBLIC_REPO.toUpperCase() };
      if (args.includes('.url')) return lookup;
      return deps.run(cmd, args);
    };
    assert.throws(() => runPrReview(opts, { ...deps, run }), /Cannot verify PR URL/);
  }
  assert.throws(() => runPrReview(opts, { ...deps, publishEvidence: () => ({}) }), /publication/);
  assert.throws(() => gate(dir, { tree: 'c'.repeat(40), clean: true }), /already blocked/);
  const other = gateDirectory(t);
  assert.throws(
    () => runPrReview({ ...opts, artifact: other }, { ...deps, commonGitDirectory: () => other }),
    /EISDIR|EPERM/
  );
  assert.throws(() => gate(other, { tree: 'c'.repeat(40), clean: true }), /already blocked/);
  const landingDiff = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-old\n+new\n';
  assert.ok(
    runPrReview(opts, {
      ...deps,
      landingDiff,
      run(cmd, args) {
        if (args.includes('.url')) return { status: 1 };
        if (args[1] === 'diff')
          return { status: 0, stdout: landingDiff + 'diff --git a/gen b/gen\n+generated\n' };
        return deps.run(cmd, args);
      },
      smartReview(job) {
        assert.equal(job.prUrl, undefined);
        assert.equal(job.diff, landingDiff + 'diff --git a/gen b/gen\n+generated\n');
        return { findings: [{ ...bug, line: 1 }] };
      }
    }).posted
  );
  assert.ok(runPrReview(opts, deps).posted);
  assert.equal(posts.length, 0);
  blocked = false;
  assert.throws(() => runPrReview(opts, deps), /previous review rejected/);
  assert.equal(posts.length, 0);
  tree = 'd'.repeat(40);
  assert.equal(runPrReview(opts, deps).reviewId, 9);
  assert.deepEqual(
    posts.map((p) => p.comments),
    [[]]
  );
});

test(
  'real worker boundary uses both read-only CLIs and rejects incomplete output',
  { skip: process.platform === 'win32' },
  (t) => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { smartReview } = require('../package/gitguardex/src/review/smart');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'gx-review-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const name of ['codex', 'claude']) {
      const key = 'GUARDEX_REVIEW_' + name.toUpperCase() + '_BIN';
      const prev = process.env[key];
      t.after(() => {
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
      });
      const file = path.join(dir, name);
      fs.writeFileSync(
        file,
        '#!/bin/sh\ncat > "$0.prompt"\nprintf \'%s\' "$*" > "$0.args"\necho \'' +
          JSON.stringify({ findings: [{ ...bug, message: name }] }) +
          "'\n",
        { mode: 0o700 }
      );
      process.env[key] = file;
    }
    const job = {
      repoRoot: dir,
      provider: 'codex',
      timeout: 10000,
      diff: 'diff',
      settings: { prLens: true, snapshotPath: 'snapshot.json', model: 'only-primary' }
    };
    assert.deepEqual(
      smartReview(job).findings.map((f) => f.message),
      ['codex', 'claude']
    );
    for (const name of ['codex', 'claude']) {
      const prompt = fs.readFileSync(path.join(dir, name + '.prompt'), 'utf8');
      assert.match(prompt, /PR Lens schema/);
      assert.match(prompt, /validated Drizzle snapshot delta/);
      assert.equal(
        fs.readFileSync(path.join(dir, name + '.args'), 'utf8').includes('only-primary'),
        name === 'codex'
      );
    }
    fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\nexit 1\n');
    job.pr = 42;
    job.rejection = { common: dir, tree: 'c'.repeat(40), blockSeverities: ['critical'] };
    const marker = path.join(dir, 'guardex/rejected-trees/42', job.rejection.tree);
    assert.throws(() => smartReview(job), /incomplete/);
    assert.equal(fs.existsSync(marker), false);
    delete job.rejection.blockSeverities;
    assert.throws(() => smartReview(job), /incomplete/);
    assert.ok(fs.existsSync(marker));
  }
);
