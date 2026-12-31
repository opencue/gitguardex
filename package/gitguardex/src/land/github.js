'use strict';

// What `gx land` asks of GitHub, in two ways with the same answers. The porcelain of gh (`gh pr ...`)
// speaks GraphQL, and a Claude Code cloud session refuses that: there the same goes over REST.

const { execFile, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { promisify } = require('node:util');
const { GH_BIN } = require('../context');

const PAGE = 100;

function gh(root, args, { allowFailure = false, input } = {}) {
  const result = spawnSync(GH_BIN, args, {
    cwd: root,
    encoding: 'utf8',
    input,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
  });
  const ok = result.status === 0;
  const err = String(result.stderr || result.error?.message || '').trim();
  if (!ok && !allowFailure) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${err}`);
  return { ok, code: result.status, out: String(result.stdout || '').trim(), err };
}

function porcelain(root, slug) {
  const pr = (args, options) => gh(root, ['pr', ...args, '--repo', slug], options);
  return {
    /** The pull requests of a branch in the state `open` or `merged`. */
    list: (branch, state) =>
      JSON.parse(
        pr([
          ...['list', '--head', branch, '--state', state],
          ...[
            '--json',
            'number,headRefOid,baseRefName,url,isDraft,body,autoMergeRequest,isCrossRepository,reviewDecision'
          ]
        ]).out || '[]'
      ),
    create({ base, branch, title, bodyFile, draft }) {
      const body = bodyFile ? ['--body-file', bodyFile] : ['--body', ''];
      const text = title ? ['--title', title, ...body] : ['--fill'];
      pr(['create', '--base', base, '--head', branch, ...(draft ? ['--draft'] : []), ...text]);
    },
    // Not over REST: only GraphQL takes a pull request out of draft.
    ready: (number) => pr(['ready', String(number)]),
    comment: (number, body) => pr(['comment', String(number), '--body', body]),
    disableAutoMerge: (number) => pr(['merge', String(number), '--disable-auto']),
    merge: (number, head) =>
      pr(['merge', String(number), '--squash', '--match-head-commit', head], {
        allowFailure: true
      }),
    view(number) {
      const now = JSON.parse(
        pr(['view', String(number), '--json', 'state,mergeCommit,headRefOid']).out
      );
      return { state: now.state, headRefOid: now.headRefOid, commit: now.mergeCommit?.oid };
    },
    // gh ends with 8 while some run. Not asked with --required: a required one that waits for the others
    // does not exist yet.
    checksRun: (number) => pr(['checks', String(number)], { allowFailure: true }).code === 8
  };
}

function rest(root, slug, worker) {
  const repo = `repos/${slug}`;
  const get = (route) => JSON.parse(gh(root, ['api', `${repo}/${route}`]).out);
  const send = (method, route, body, options) =>
    gh(root, ['api', '-X', method, `${repo}/${route}`, '--input', '-'], {
      ...options,
      input: JSON.stringify(body)
    });
  const pull = (number) => get(`pulls/${number}`);
  function reviewDecision(number) {
    const decisions = new Map();
    for (let page = 1; ; page++) {
      const reviews = get(`pulls/${number}/reviews?per_page=${PAGE}&page=${page}`);
      for (const review of reviews) {
        if (['APPROVED', 'CHANGES_REQUESTED'].includes(review.state))
          decisions.set(review.user?.id ?? review.id, review.state);
      }
      if (reviews.length < PAGE) break;
    }
    return [...decisions.values()].includes('CHANGES_REQUESTED') ? 'CHANGES_REQUESTED' : undefined;
  }
  return {
    list(branch, state) {
      // The owner in `head` leaves out the forks. A merged one counts as closed here.
      const head = encodeURIComponent(`${slug.split('/')[0]}:${branch}`);
      const asked = state === 'merged' ? 'closed' : state;
      const found = [];
      for (let page = 1; ; page += 1) {
        const some = get(`pulls?head=${head}&state=${asked}&per_page=${PAGE}&page=${page}`);
        found.push(...some);
        if (some.length < PAGE) break;
      }
      return found
        .filter((pr) => state !== 'merged' || pr.merged_at)
        .map((pr) => ({
          number: pr.number,
          headRefOid: pr.head.sha,
          baseRefName: pr.base.ref,
          url: pr.html_url,
          isDraft: pr.draft,
          body: pr.body,
          autoMergeRequest: pr.auto_merge,
          reviewDecision: worker && state === 'open' ? reviewDecision(pr.number) : undefined,
          isCrossRepository: pr.head.repo?.full_name !== pr.base.repo.full_name
        }));
    },
    create({ base, branch, title, bodyFile, fill, draft }) {
      const text = title
        ? { title, body: bodyFile ? fs.readFileSync(bodyFile, 'utf8') : '' }
        : fill();
      send('POST', 'pulls', { base, head: branch, ...text, ...(draft ? { draft: true } : {}) });
    },
    ready: worker
      ? (number) => send('POST', `pulls/${number}/ccr/ready_for_review`, {})
      : undefined,
    comment: (number, body) => send('POST', `issues/${number}/comments`, { body }),
    disableAutoMerge: (number) =>
      gh(root, ['api', '-X', 'DELETE', `${repo}/pulls/${number}/ccr/auto_merge`]),
    // As fields: gx merge-guard reads the commit from them, not from an input.
    merge: (number, head) =>
      gh(
        root,
        [
          ...['api', '-X', 'PUT', `${repo}/pulls/${number}/merge`],
          ...['-f', 'merge_method=squash', '-f', `sha=${head}`]
        ],
        { allowFailure: true }
      ),
    view(number) {
      const pr = pull(number);
      return {
        state: pr.merged ? 'MERGED' : pr.state.toUpperCase(),
        headRefOid: pr.head.sha,
        // Before the merge this field names a trial merge.
        commit: pr.merged ? pr.merge_commit_sha : undefined
      };
    },
    checksRun(number) {
      const { sha } = pull(number).head;
      // Without any status GitHub still says "pending".
      const status = get(`commits/${sha}/status`);
      if (status.total_count && status.state === 'pending') return true;
      for (let page = 1; ; page += 1) {
        const runs = get(`commits/${sha}/check-runs?per_page=${PAGE}&page=${page}`).check_runs;
        if (runs.some((run) => run.status !== 'completed')) return true;
        if (runs.length < PAGE) return false;
      }
    }
  };
}

const inCloudSession = () => process.env.CLAUDE_CODE_REMOTE === 'true';

/** The GitHub of one repository, by the way that works where this runs. */
const github = (root, slug, worker) => ({
  ...(inCloudSession() ? rest : porcelain)(root, slug, worker),
  api: (args, input) => gh(root, ['api', ...args], { input }).out,
  /** Like `view`, but without holding up the process: for a look while the checks run. */
  async look(number, signal) {
    const args = ['api', `repos/${slug}/pulls/${number}`];
    const options = { cwd: root, signal, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 };
    const { stdout } = await promisify(execFile)(GH_BIN, args, options);
    const pr = JSON.parse(stdout);
    if (!pr.head?.sha || !['open', 'closed'].includes(pr.state)) throw new Error('no pull request');
    return {
      merged: Boolean(pr.merged),
      closed: pr.state === 'closed',
      headRefOid: pr.head.sha,
      url: pr.html_url,
      commit: pr.merge_commit_sha
    };
  }
});

module.exports = { github, inCloudSession };
