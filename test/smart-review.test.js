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

test('both local reviewers start together; duplicates retain the highest severity', async () => {
  const started = [];
  let resume;
  const wait = new Promise((resolve) => {
    resume = resolve;
  });
  const result = parallel(
    { provider: 'codex', repo: 'other/private', pr: 1 },
    async (_, provider) => {
      started.push(provider);
      if (provider === 'codex') {
        await wait;
        return { findings: [{ ...bug, severity: 'low' }], value: 'primary' };
      }
      return { findings: [bug, { ...bug, message: 'another defect' }] };
    },
    () => assert.fail('private diff sent externally')
  );
  assert.deepEqual(started, ['codex', 'claude']);
  resume();
  const report = await result;
  assert.equal(report.value, 'primary');
  assert.deepEqual(report.findings, [bug, { ...bug, message: 'another defect' }]);
  await assert.rejects(
    parallel({}, async () => {
      throw new Error('offline');
    }),
    /incomplete/
  );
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
  const request = async (url, opts) => {
    if (url.startsWith('https://api.github.com/')) {
      assert.equal(opts.headers.Authorization, undefined);
      return {
        ok: true,
        text: async () => 'public diff',
        json: async () => ({
          base: { sha: 'b', repo: { private: false, full_name: PUBLIC_REPO } },
          head: { sha: 'h' }
        })
      };
    }
    sent++;
    const body = JSON.parse(opts.body);
    assert.equal(body.model, 'openrouter/free');
    assert.equal(body.messages[1].content, 'public diff');
    return {
      ok: true,
      json: async () => ({
        choices: [{ finish_reason: 'stop', message: { content: '{"findings":[]}' } }]
      })
    };
  };
  await assert.rejects(publicReview({ ...job, diff: 'local change' }, request));
  await assert.rejects(publicReview({ ...job, head: 'new' }, request));
  assert.deepEqual(await publicReview(job, request), { findings: [] });
  assert.equal(sent, 1);
});

function gate(repeat = false) {
  let n = 0;
  const head = () => 'head-' + n;
  return runReviewGate(
    {
      repoRoot: '/r',
      worktreePath: '/r',
      branch: 'agent/x/y',
      baseBranch: 'main',
      options: parseFinishArgs(['--smart'])
    },
    {
      openPullRequest: () => ({ pr: { number: 42 } }),
      readHeadSha: head,
      readBaseSha: () => 'base',
      readTreeSha: () => (repeat ? 'unchanged' : head()),
      waitForPullRequestHead: () => ({ status: 'current' }),
      runPrReview: (opts) => {
        assert.equal(opts.expectedHeadSha, head());
        assert.equal(opts.repairRound, n + 1);
        return { posted: true, findings: n < 6 ? [bug] : [] };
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

test('fresh heads continue past five repairs; repeated trees never merge', () => {
  assert.equal(gate().reviewedHeadSha, 'head-6');
  assert.throws(() => gate(true), /already blocked/);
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
        "#!/bin/sh\ncat >/dev/null\necho '" +
          JSON.stringify({ findings: [{ ...bug, message: name }] }) +
          "'\n",
        { mode: 0o700 }
      );
      process.env[key] = file;
    }
    const job = { repoRoot: dir, provider: 'codex', timeout: 10000, diff: 'diff', settings: {} };
    assert.deepEqual(
      smartReview(job).findings.map((f) => f.message),
      ['codex', 'claude']
    );
    fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\nexit 1\n');
    assert.throws(() => smartReview(job), /incomplete/);
  }
);
