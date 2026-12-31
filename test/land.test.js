const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cli = path.resolve(__dirname, '../package/gitguardex/bin/multiagent-safety.js');
const { parseArgs, repoSlug } = require('../package/gitguardex/src/land');
const { readTickets, takeTicket } = require('../package/gitguardex/src/land/queue');
const { MAX_BATCH_CHARS, reviewDiff } = require('../package/gitguardex/src/land/review');
const { compactReviewPrompt } = require('../package/gitguardex/src/review/pull-request');

// A GitHub of one JSON file: it squashes the branch onto main like the real one.
const GH = `#!/usr/bin/env node
const fs = require('fs'); const { execFileSync } = require('child_process');
const args = process.argv.slice(2); const file = process.env.FAKE_GH;
const lock = file + '.lock';
const delay = new Int32Array(new SharedArrayBuffer(4));
for (let i = 0; ; i++) {
  try { fs.mkdirSync(lock); break; }
  catch (error) {
    if (error.code !== 'EEXIST' || i >= 1000) throw error;
    Atomics.wait(delay, 0, 0, 10);
  }
}
process.on('exit', () => fs.rmdirSync(lock));
const all = JSON.parse(fs.readFileSync(file, 'utf8')); all.calls ??= []; const save = () => {
  const tmp = file + '.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(all));
  fs.renameSync(tmp, file);
};
const value = (name) => args[args.indexOf(name) + 1];
const git = (...a) => execFileSync('git', ['-C', process.env.FAKE_ORIGIN, ...a], { encoding: 'utf8' }).trim();
all.calls.push(args.join(' ')); save();
if (process.env.CLAUDE_CODE_REMOTE === 'true') {
  if (args[0] !== 'api') { console.error('HTTP 403: GraphQL is not available'); process.exit(1); }
  const method = args.includes('-X') ? value('-X') : 'GET';
  const url = new URL('https://x/' + args.find((a) => a.startsWith('repos/')));
  const route = method + ' ' + url.pathname.replace('/repos/acme/shop/', '');
  const body = args.includes('--input') ? JSON.parse(fs.readFileSync(0, 'utf8')) : {};
  const page = Number(url.searchParams.get('page') || 1);
  const show = (p) => ({
    number: p.number, state: p.state === 'OPEN' ? 'open' : 'closed', merged: p.state === 'MERGED',
    merged_at: p.state === 'MERGED' ? 'now' : null, merge_commit_sha: p.mergeCommit?.oid ?? 'trial', body: p.body ?? null,
    html_url: p.url, draft: p.isDraft ?? false, auto_merge: p.autoMergeRequest ?? null,
    head: { sha: p.state === 'MERGED' ? p.headRefOid : git('rev-parse', p.branch), repo: { full_name: 'acme/shop' } },
    base: { ref: p.baseRefName, repo: { full_name: 'acme/shop' } }
  });
  const number = /pulls\\/(\\d+)/.exec(route)?.[1];
  const pr = all.prs.find((p) => String(p.number) === number);
  let answer;
  if (route === 'GET pulls') answer = all.prs.filter((p) => url.searchParams.get('head') === 'acme:' + p.branch && (p.state === 'OPEN') === (url.searchParams.get('state') === 'open')).map(show);
  else if (route === 'POST pulls') { all.prs.push({ number: all.prs.length + 1, branch: body.head, state: 'OPEN', isDraft: body.draft, baseRefName: body.base, title: body.title, body: body.body, url: 'u' }); save(); answer = {}; }
  else if (route === 'GET pulls/' + number) answer = show(pr);
  else if (route === 'DELETE pulls/' + number + '/ccr/auto_merge') { pr.autoMergeRequest = null; save(); answer = {}; }
  else if (/^GET commits\\/\\w+\\/status$/.test(route)) answer = { state: 'pending', total_count: 0 };
  else if (/^GET commits\\/\\w+\\/check-runs$/.test(route)) answer = { check_runs: page === 1 ? [...Array(99).fill({ status: 'completed' }), { status: 'completed' }] : [{ status: all.pending ? 'queued' : 'completed' }] };
  else if (route === 'PUT pulls/' + number + '/merge') {
    if (all.pending) { all.pending -= 1; save(); console.error('HTTP 405: required status check'); process.exit(1); }
    const head = git('rev-parse', pr.branch);
    if (body.merge_method !== 'squash' || body.sha !== head) { console.error('HTTP 409: head moved'); process.exit(1); }
    const oid = git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', head + '^{tree}', '-p', 'main', '-m', 'squash');
    git('update-ref', 'refs/heads/main', oid);
    Object.assign(pr, { state: 'MERGED', headRefOid: head, mergeCommit: { oid } }); save(); answer = { merged: true };
  } else { console.error('HTTP 404: ' + route); process.exit(1); }
  console.log(JSON.stringify(answer));
  process.exit(0);
}
if (value('--repo') !== 'acme/shop') { console.error('wrong repository'); process.exit(1); }
const pr = all.prs.find((p) => String(p.number) === args[2]);
if (all.headLag && args[1] === 'list' && all.prs.some((p) => p.state === 'OPEN' && p.headRefOid !== git('rev-parse', p.branch))) {
  all.headLag -= 1;
  save();
} else if (all.liveHeads && args[1] === 'list') {
  for (const p of all.prs) if (p.state === 'OPEN') p.headRefOid = git('rev-parse', p.branch);
}
if (args[1] === 'list') console.log(JSON.stringify(all.prs.filter((p) => p.branch === value('--head') && p.state === value('--state').toUpperCase())));
if (all.closeAfterLookup && args[1] === 'list' && value('--state') === 'open') {
  all.prs[0].state = 'CLOSED';
  save();
}
if (args[1] === 'create') { const branch = value('--head'); all.prs.push({ number: all.prs.length + 1, branch, state: 'OPEN', headRefOid: git('rev-parse', branch), baseRefName: value('--base'), isDraft: args.includes('--draft'), url: 'https://github.com/acme/shop/pull/' + (all.prs.length + 1) }); save(); }
if (args[1] === 'ready') {
  pr.isDraft = false;
  if (all.advanceBaseOnReady) {
    const next = git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'advance');
    git('update-ref', 'refs/heads/main', next);
  }
  if (all.requestChangesOnReady) pr.reviewDecision = 'CHANGES_REQUESTED';
  save();
}
if (args[1] === 'comment') { if (all.noComments) process.exit(1); pr.comment = value('--body'); save(); }
if (args[1] === 'checks') { if (all.hold) { pr.body = 'guardex:merge-hold'; save(); } process.exit(all.pending ? 8 : 0); }
if (args[1] === 'merge') {
  if (all.pending) { all.pending -= 1; save(); console.error('the base branch policy prohibits the merge'); process.exit(1); }
  if (args.includes('--disable-auto')) { pr.autoMergeRequest = null; save(); process.exit(0); }
  if (pr.isDraft) { console.error('Pull Request is still a draft'); process.exit(1); }
  const head = git('rev-parse', pr.branch);
  if (head !== value('--match-head-commit')) { console.error('head moved'); process.exit(1); }
  const oid = git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', head + '^{tree}', '-p', 'main', '-m', 'squash ' + pr.branch);
  git('update-ref', 'refs/heads/main', oid);
  Object.assign(pr, { state: 'MERGED', headRefOid: head, mergeCommit: { oid } }); save();
}
if (args[1] === 'view') console.log(JSON.stringify(pr));
`;
// The reviewer answers with what the test wrote for it.
const CLAUDE = `#!/usr/bin/env node
const fs = require('fs');
const base = process.env.FAKE_REVIEW;
const prompt = fs.readFileSync(0, 'utf8') + process.argv.join(' ');
if (prompt.includes('GX REPAIR REQUEST')) {
  if (fs.existsSync('.git') || !process.argv.includes('--tools') || !process.argv.includes('')) process.exit(1);
  const file = fs.existsSync(base + '.foreign') ? 'a.txt' : 'src/latest.js';
  let suggestion = 'fixed';
  if (fs.existsSync(base + '.steps')) {
    fs.appendFileSync(base + '.steps', 'x');
    suggestion = 'step' + fs.statSync(base + '.steps').size;
  }
  process.stdout.write(JSON.stringify({ findings: [
    { path: file, line: 1, severity: 'high', message: 'bug', suggestion }
  ] }));
  process.exit(0);
}
const hunter = prompt.includes('independent GitGuardex BugHunter');
fs.writeFileSync(base + (hunter ? '.hunter-prompt' : '.prompt'), prompt);
fs.appendFileSync(base + '.calls', 'x');
if (fs.existsSync(base + '.overlap')) {
  const peer = base + (hunter ? '.prompt' : '.hunter-prompt');
  const lock = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 500 && !fs.existsSync(peer); i++) Atomics.wait(lock, 0, 0, 10);
  if (!fs.existsSync(peer)) process.exit(1);
}
const extra = process.env.FAKE_REVIEW + '.hunter';
if (prompt.includes('src/latest.js') && prompt.includes('+fixed')) process.stdout.write('{"findings":[]}');
else process.stdout.write(fs.readFileSync(hunter && fs.existsSync(extra) ? extra : process.env.FAKE_REVIEW, 'utf8'));
`;

function fixture(t, { cloud = false, remoteOnly = false, poll = '50' } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gx-land-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = (...parts) => path.join(dir, ...parts);
  const origin = at('origin.git');
  fs.mkdirSync(at('bin'));
  fs.writeFileSync(at('bin/gh'), GH, { mode: 0o755 });
  fs.writeFileSync(at('bin/claude'), CLAUDE, { mode: 0o755 });
  fs.writeFileSync(at('gh.json'), JSON.stringify({ prs: [], calls: [] }));
  fs.writeFileSync(at('review.json'), '{"findings":[]}');
  fs.writeFileSync(at('review.json.calls'), '');
  const env = {
    ...process.env,
    PATH: at('bin') + path.delimiter + process.env.PATH,
    FAKE_GH: at('gh.json'),
    XDG_CONFIG_HOME: at('config'),
    GUARDEX_HEAVY_LOCAL: remoteOnly ? '0' : '1',
    FAKE_ORIGIN: origin,
    FAKE_REVIEW: at('review.json'),
    GUARDEX_REVIEW_BUG_HUNTER: '0',
    GUARDEX_GH_BIN: at('bin/gh'),
    GUARDEX_REVIEW_CLAUDE_BIN: at('bin/claude'),
    GUARDEX_LAND_POLL_MS: poll,
    CLAUDE_CODE_REMOTE: cloud ? 'true' : '',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t'
  };
  const repo = at('repo');
  const run = (cwd, command, args) => spawnSync(command, args, { cwd, env, encoding: 'utf8' });
  const git = (cwd, ...args) => {
    const result = run(cwd, 'git', args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'init', '-q', '-b', 'main', repo);
  // The address is GitHub's, the way there is a folder.
  git(repo, 'config', `url.${origin}.insteadOf`, 'https://github.com/acme/shop.git');
  git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/shop.git');
  git(repo, 'config', 'guardex.landReviewer', 'claude');
  git(repo, 'config', 'guardex.landCheck', 'test ! -e broken');
  const commit = (cwd, files, title) => {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      fs.writeFileSync(path.join(cwd, file), text);
    }
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-qm', title);
  };
  commit(repo, { 'a.txt': 'a\n' }, 'first');
  git(repo, 'push', '-q', 'origin', 'main');
  const branch = (name, files) => {
    const worktree = at(name);
    git(repo, 'worktree', 'add', '-q', '-b', name, worktree, 'origin/main');
    commit(worktree, files, `work of ${name}`);
    return worktree;
  };
  const pushMain = (files) => {
    git(repo, 'pull', '-q', 'origin', 'main');
    commit(repo, files, 'main moves');
    git(repo, 'push', '-q', 'origin', 'main');
  };
  const land = (cwd, ...args) => run(cwd, process.execPath, [cli, 'land', ...args]);
  const start = (cwd) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [cli, 'land'], { cwd, env });
      let out = '';
      child.stdout.on('data', (data) => (out += data));
      child.stderr.on('data', (data) => (out += data));
      child.on('close', (status) => resolve({ status, out }));
    });
  return {
    at,
    env,
    gx: (cwd, ...args) => run(cwd, process.execPath, [cli, ...args]),
    dispatch: (cwd, gib, mode = '--dispatch') => {
      const stub = at('memory.cjs');
      fs.writeFileSync(stub, `const fs = require('node:fs');
        const read = fs.readFileSync;
        fs.readFileSync = (name, ...args) => name === '/proc/meminfo'
          ? 'MemAvailable: ${gib * 2 ** 20} kB' : read(name, ...args);
        require('node:os').freemem = () => ${gib * 2 ** 30};`);
      return spawnSync(process.execPath, [cli, 'land', mode], {
        cwd, encoding: 'utf8', env: { ...env, NODE_OPTIONS: '--require=' + stub }
      });
    },
    repo,
    git,
    branch,
    commit,
    pushMain,
    land,
    start,
    github: () => JSON.parse(fs.readFileSync(at('gh.json'), 'utf8')),
    reviews: () => fs.readFileSync(at('review.json.calls'), 'utf8').length,
    main: (...args) => git(origin, ...args)
  };
}

function cloudFixture(t, files = { 'b.txt': 'b' }) {
  const f = fixture(t);
  const server = f.at('server');
  f.git(f.repo, 'clone', '-q', f.at('origin.git'), server);
  f.git(server, 'config', 'remote.origin.url', 'https://github.com/acme/shop.git');
  f.git(server, 'config', 'url.' + f.at('origin.git') + '.insteadOf', 'https://github.com/acme/shop.git');
  f.git(server, 'config', 'guardex.landReviewer', 'claude');
  f.git(server, 'config', 'guardex.landCheck', 'echo checked >> ' + f.at('cloud-runs'));
  f.git(f.repo, 'config', 'guardex.landCloud', 'worker:' + server);
  f.git(f.repo, 'config', 'guardex.landCheck', 'exit 1');
  fs.writeFileSync(f.at('bin/ssh'), '#!/bin/sh\n' +
    '[ "$1 $2 $3 $4 $5 $6" = "-T -o BatchMode=yes -o StrictHostKeyChecking=yes worker" ] || exit 1\n' +
    'cd "' + server + '" || exit 1\n' +
    'case "$7" in "cd ' + server + ' && PATH="*" gx land --receive") set -- land --receive;;\n' +
    '"cd ' + server + ' && PATH="*" gx jobs --local --json") set -- jobs --local --json;; *) exit 1;; esac\n' +
    'exec "' + process.execPath + '" "' + cli + '" "$@"\n', { mode: 0o755 });
  const work = f.branch('agent/cloud', files);
  const submit = () => f.land(work, '--cloud');
  const result = submit();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const queue = path.join(server, '.git/guardex/land/cloud');
  const record = () => path.join(queue, fs.readdirSync(queue).find((name) => name.endsWith('.json')));
  return { ...f, submit, work, server, record, watch: () => f.dispatch(server, 8, '--watch') };
}

for (const isDraft of [true, false]) {
  test('a rejected cloud submission preserves the existing PR and remote head: draft=' + isDraft, (t) => {
    const f = fixture(t);
    const work = f.branch('agent/existing', { 'b.txt': 'b' });
    f.git(work, 'config', 'guardex.landCloud', 'worker:/server');
    f.git(work, 'push', '-q', 'origin', 'HEAD');
    const head = f.main('rev-parse', 'agent/existing');
    const pr = { number: 1, branch: 'agent/existing', state: 'OPEN', baseRefName: 'main',
      headRefOid: head, isDraft, autoMergeRequest: isDraft ? {} : null };
    fs.writeFileSync(f.at('gh.json'), JSON.stringify({ prs: [pr], calls: [] }));
    f.commit(work, { 'b.txt': 'changed' }, 'new work');
    assert.equal(f.land(work, '--cloud').status, 3);
    assert.deepEqual(f.github().prs[0], pr);
    assert.equal(f.main('rev-parse', 'agent/existing'), head);
  });
}

test('a rejected update never pushes over an existing cloud draft', (t) => {
  const f = cloudFixture(t);
  const head = f.main('rev-parse', 'agent/cloud');
  f.commit(f.work, { 'b.txt': 'unsubmitted' }, 'more changes');
  assert.equal(f.submit().status, 3);
  assert.equal(f.main('rev-parse', 'agent/cloud'), head);
});

test('a submitted draft survives the client, deduplicates and lands with server gates and BugHunter', (t) => {
  const f = cloudFixture(t);
  assert.equal(f.github().prs[0].isDraft, true);
  assert.equal(f.submit().status, 0);
  assert.equal(f.reviews(), 0);
  const result = f.watch();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(f.github().prs[0].state, 'MERGED');
  assert.equal(f.watch().status, 0);
  assert.equal(f.reviews(), 2);
  assert.equal(fs.readFileSync(f.at('cloud-runs'), 'utf8'), 'checked\n');
});

test('a later submission replaces a dirty retry checkout even after a rebase', (t) => {
  const f = cloudFixture(t);
  f.git(f.server, 'config', 'guardex.landCheck', 'touch generated; exit 96');
  assert.equal(f.watch().status, 96);
  fs.writeFileSync(path.join(f.work, 'b.txt'), 'next');
  f.git(f.work, 'commit', '-qam', 'replace draft', '--amend');
  f.git(f.work, 'push', '-q', '--force-with-lease', 'origin', 'HEAD:refs/heads/agent/cloud');
  const data = f.github();
  data.prs[0].headRefOid = f.git(f.work, 'rev-parse', 'HEAD');
  fs.writeFileSync(f.at('gh.json'), JSON.stringify(data));
  assert.equal(f.submit().status, 0);
  f.git(f.server, 'config', 'guardex.landCheck', 'test ! -e generated && grep next b.txt');
  const result = f.watch();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(f.main('show', 'main:b.txt'), 'next');
});

for (const mode of ['named', 'detached', 'unregistered']) {
  test('missing worker checkout cleanup: ' + mode, (t) => {
    const f = cloudFixture(t);
    const file = f.record();
    const checkout = path.join(file.slice(0, -5), 'checkout');
    const job = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...job, finished: true }));
    if (mode !== 'unregistered') {
      const args = mode === 'named' ? ['-b', 'user-kept'] : ['--detach'];
      f.git(f.server, 'worktree', 'add', '-q', ...args, checkout, 'HEAD');
      fs.renameSync(checkout, f.at('removed-checkout'));
    }
    const result = f.watch();
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const listed = f.git(f.server, 'worktree', 'list', '--porcelain', '-z').split('\0');
    assert.equal(listed.includes('worktree ' + checkout), mode === 'named');
    assert.equal(fs.existsSync(file), mode === 'named');
    assert.equal(f.reviews(), 0);
  });
}

test('retry removes generated files; locked terminal cleanup retries without merging twice', (t) => {
  const f = cloudFixture(t);
  const file = f.record();
  const checkout = path.join(file.slice(0, -5), 'checkout');
  f.git(f.server, 'config', 'guardex.landCheck', 'touch generated; exit 96');
  assert.equal(f.watch().status, 96);
  f.git(f.server, 'config', 'guardex.landCheck', 'test ! -e generated && git worktree lock "$PWD"');
  const result = f.watch();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(f.github().prs[0].state, 'MERGED');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).finished, true);
  for (let i = 0; i < 3; i++) assert.equal(f.watch().status, 0);
  f.git(f.server, 'worktree', 'unlock', checkout);
  assert.equal(f.watch().status, 0);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(checkout), false);
});

test('a stale draft response after promotion waits for confirmation without promoting twice', (t) => {
  const f = cloudFixture(t);
  const file = f.record();
  const job = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...job, promoting: true }));
  assert.equal(f.watch().status, 96);
  const data = f.github();
  assert.equal(data.prs[0].isDraft, true);
  data.prs[0].isDraft = false;
  fs.writeFileSync(f.at('gh.json'), JSON.stringify(data));
  const result = f.watch();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(f.github().prs[0].state, 'MERGED');
});

test('explicit draft resubmission reconciles an unconfirmed push without resetting attempts', (t) => {
  const f = cloudFixture(t);
  const file = f.record();
  const job = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...job, head: f.main('rev-parse', 'main'),
    pushing: job.head, attempts: 4 }));
  assert.equal(f.submit().status, 0);
  const confirmed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(confirmed.head, job.head);
  assert.equal(confirmed.attempts, 4);
  assert.equal(confirmed.pushing, undefined);
  fs.writeFileSync(file, JSON.stringify({ ...confirmed, promoting: true }));
  assert.equal(f.submit().status, 0);
  const renewed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(renewed.promoting, undefined);
  assert.equal(renewed.attempts, 4);
  fs.writeFileSync(file, JSON.stringify({ ...renewed, pushing: 'a'.repeat(40), autofix: true }));
  assert.equal(f.submit().status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), renewed);
});

test('a change request during the last attempt pauses without consuming that attempt', (t) => {
  const f = cloudFixture(t);
  const file = f.record();
  const job = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...job, attempts: 11 }));
  const hold = f.at('pause.js');
  fs.writeFileSync(hold, "const fs = require('fs'); const file = process.env.FAKE_GH; " +
    "const data = JSON.parse(fs.readFileSync(file)); data.prs[0].reviewDecision = 'CHANGES_REQUESTED'; " +
    "fs.writeFileSync(file, JSON.stringify(data));");
  f.git(f.server, 'config', 'guardex.landCheck', 'node ' + hold);
  assert.equal(f.watch().status, 96);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).attempts, 11);
  const data = f.github();
  delete data.prs[0].reviewDecision;
  fs.writeFileSync(f.at('gh.json'), JSON.stringify(data));
  f.git(f.server, 'config', 'guardex.landCheck', 'true');
  const result = f.watch();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(f.github().prs[0].state, 'MERGED');
});

test('a stale PR after a worker push waits for the Git ref and PR to agree', (t) => {
  const f = cloudFixture(t);
  const file = f.record();
  const job = JSON.parse(fs.readFileSync(file, 'utf8'));
  const prior = f.main('rev-parse', 'main');
  fs.writeFileSync(file, JSON.stringify({ ...job, head: prior, pushing: job.head }));
  const data = f.github();
  data.prs[0].headRefOid = prior;
  fs.writeFileSync(f.at('gh.json'), JSON.stringify(data));
  assert.equal(f.watch().status, 96);
  assert.equal(f.reviews(), 0);
  data.prs[0].headRefOid = job.head;
  fs.writeFileSync(f.at('gh.json'), JSON.stringify(data));
  const result = f.watch();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(f.github().prs[0].state, 'MERGED');
});

test('a submitted worker publishes an updated base from its detached checkout', (t) => {
  const f = cloudFixture(t);
  const original = f.github().prs[0].headRefOid;
  f.pushMain({ 'upstream.txt': 'base' });
  fs.writeFileSync(f.at('gh.json'), JSON.stringify({ ...f.github(), liveHeads: true }));
  const result = f.watch();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.notEqual(f.github().prs[0].headRefOid, original);
  assert.equal(f.main('show', 'main:upstream.txt'), 'base');
  assert.equal(f.main('show', 'main:b.txt'), 'b');
});

test('explicit resubmission preserves promoted job attempts and selects the requested base', (t) => {
  const f = cloudFixture(t);
  const file = f.record();
  const job = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...job, promoted: true, attempts: 7 }));
  const data = f.github();
  data.prs.unshift({ ...data.prs[0], number: 7, baseRefName: 'other' });
  fs.writeFileSync(f.at('gh.json'), JSON.stringify(data));
  assert.equal(f.submit().status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ...job, attempts: 7 });
  fs.writeFileSync(file, JSON.stringify({ ...job, base: 'old' }));
  const rejected = f.submit();
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /worker target changed/);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).base, 'old');
});

test('a worker never re-promotes a draft withdrawn after readiness', (t) => {
  const f = cloudFixture(t);
  const file = f.record();
  const job = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...job, promoted: true }));
  assert.equal(f.watch().status, 3);
  assert.equal(f.github().prs[0].isDraft, true);
  assert.equal(f.reviews(), 0);
});

test('a duplicate preserves the retry budget and exhaustion notifies the PR', (t) => {
  const f = cloudFixture(t);
  const file = f.record();
  const job = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...job, autofix: true, attempts: 12 }));
  assert.equal(f.submit().status, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).autofix, false);
  const data = f.github();
  data.prs[0].body = 'guardex:merge-hold';
  fs.writeFileSync(f.at('gh.json'), JSON.stringify(data));
  assert.equal(f.watch().status, 0);
  data.prs[0].body = '';
  fs.writeFileSync(f.at('gh.json'), JSON.stringify(data));
  assert.equal(f.watch().status, 3);
  assert.match(f.github().prs[0].comment, /retries exhausted/);
  assert.equal(f.reviews(), 0);
});

test('a failed notification leaves a local receipt without blocking another submission', (t) => {
  const f = cloudFixture(t);
  const file = f.record();
  const job = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...job, attempts: 12 }));
  fs.writeFileSync(f.at('gh.json'), JSON.stringify({ ...f.github(), noComments: true }));
  assert.equal(f.watch().status, 3);
  const receipt = fs.readdirSync(path.dirname(file)).find((name) => name.includes('.notice-'));
  const saved = JSON.parse(fs.readFileSync(path.join(path.dirname(file), receipt), 'utf8'));
  assert.equal(saved.notification, 'retries exhausted');
  assert.equal(f.submit().status, 0);
});

test('batch status preserves definitive failures, unknown results and temporary capacity', () => {
  const { batchStatus } = require('../package/gitguardex/src/land/cloud');
  assert.equal(batchStatus([]), 0);
  assert.equal(batchStatus([0, 75]), 75);
  assert.equal(batchStatus([75, 96]), 96);
  assert.equal(batchStatus([96, 1, 0, 75]), 1);
});

test('cloud repair allowance survives discarded worktrees after inconclusive checks', (t) => {
  const f = cloudFixture(t, { 'src/latest.js': 'b' });
  fs.writeFileSync(f.at('gh.json'), JSON.stringify({ ...f.github(), liveHeads: true }));
  fs.writeFileSync(f.at('review.json.steps'), '');
  f.git(f.server, 'config', 'guardex.landFixLimit', '2');
  assert.equal(f.gx(f.work, 'ship', '--autofix', '--cloud').status, 0);
  for (const count of [1, 2]) {
    // The worker publishes each repair before its checks. On restart
    // fail that published head, then simulate an outage on the next fix.
    f.git(f.server, 'config', 'guardex.landCheck',
      'if grep -q step' + count + ' src/latest.js; then exit 96; else exit 1; fi');
    const result = f.watch();
    assert.equal(result.status, 96, result.stderr + result.stdout);
    assert.equal(JSON.parse(fs.readFileSync(f.record(), 'utf8')).repairs, count, result.stderr + result.stdout);
  }
  f.git(f.server, 'config', 'guardex.landCheck', 'false');
  assert.equal(f.watch().status, 1);
  assert.equal(fs.readFileSync(f.at('review.json.steps'), 'utf8'), 'xx');
  assert.equal(f.github().prs[0].isDraft, true);
});

test('a completed receipt stays visible during cleanup even with all slots occupied', (t) => {
  const f = cloudFixture(t);
  const file = f.record();
  const job = { ...JSON.parse(fs.readFileSync(file, 'utf8')), finished: true, outcome: 'merged' };
  fs.writeFileSync(file, JSON.stringify(job));
  fs.writeFileSync(file.slice(0, -5) + '.last', JSON.stringify(job));
  const jobs = () => JSON.parse(f.gx(f.server, 'jobs', '--local', '--json').stdout);
  const rows = jobs();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'cleanup');
  assert.equal(rows[0].outcome, 'merged');
  const occupied = takeTicket(path.join(path.dirname(file), 'slots'), 'other');
  try {
    assert.equal(f.dispatch(f.server, 8).status, 0);
    assert.equal(fs.existsSync(file), false);
    assert.equal(jobs()[0].state, 'merged');
    assert.equal(f.reviews(), 0);
  } finally {
    occupied.release();
  }
});

test('jobs ignores incomplete receipts and distinguishes cleanup locks from workers', (t) => {
  const f = cloudFixture(t);
  const file = f.record();
  const key = file.slice(0, -5);
  const job = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const invalid of [{ id: undefined }, { repairs: -1 }, { repairs: '1' }, { finished: undefined }, { finished: false }]) {
    fs.writeFileSync(key + '.last', JSON.stringify({ ...job, id: 'other', finished: true, outcome: 'merged', ...invalid }));
    assert.equal(JSON.parse(f.gx(f.server, 'jobs', '--local', '--json').stdout).length, 1);
  }
  fs.copyFileSync(file, key + '.last');
  const remote = f.gx(f.work, 'jobs', '--json');
  assert.match(remote.stderr, /Skipping malformed cloud status/);
  assert.equal(JSON.parse(remote.stdout).length, 1);
  for (const [purpose, state] of [['cleanup', 'queued'], ['worker', 'running']]) {
    const ticket = takeTicket(key, purpose);
    try {
      const rows = JSON.parse(f.gx(f.server, 'jobs', '--local', '--json').stdout);
      assert.deepEqual(rows.map((row) => row.state), [state]);
      assert.equal(f.dispatch(f.server, 1).status, 0);
    } finally {
      ticket.release();
    }
  }
});

test('low memory skips malformed jobs and finishes terminal cleanup without checks', (t) => {
  const f = cloudFixture(t);
  const file = f.record();
  const bad = path.join(path.dirname(file), '0'.repeat(64) + '.json');
  fs.writeFileSync(bad, '{');
  fs.writeFileSync(bad.slice(0, -5) + '.last', JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), outcome: 'merged', id: {} }));
  assert.equal(JSON.parse(f.gx(f.server, 'jobs', '--local', '--json').stdout).length, 1);
  fs.utimesSync(bad, 1, 1);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), finished: true }));
  const result = f.dispatch(f.server, 1);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(fs.existsSync(bad), false);
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(bad, '{');
  assert.equal(f.dispatch(f.server, 1).status, 0);
  assert.equal(fs.existsSync(bad), false);
  assert.equal(f.reviews(), 0);
});

test('dispatch capacity leaves headroom and obeys the configured ceiling', () => {
  const { capacity } = require('../package/gitguardex/src/land/cloud');
  assert.equal(capacity(5, 2 ** 31), 0);
  assert.equal(capacity(5, 5 * 2 ** 30), 2);
  assert.equal(capacity(2, 16 * 2 ** 30), 2);
});

test('ship hands off a draft and jobs reports a hold, then the final result', (t) => {
  const f = cloudFixture(t);
  const ship = f.gx(f.work, 'ship', '--cloud');
  assert.equal(ship.status, 0, ship.stderr + ship.stdout);
  assert.equal(f.github().prs.length, 1);
  assert.equal(f.reviews(), 0);
  const jobs = () => JSON.parse(f.gx(f.server, 'jobs', '--local', '--json').stdout);
  assert.equal(jobs()[0].state, 'queued');
  assert.deepEqual(JSON.parse(f.gx(f.work, 'jobs', '--json').stdout), jobs());
  const data = f.github();
  data.prs[0].reviewDecision = 'CHANGES_REQUESTED';
  fs.writeFileSync(f.at('gh.json'), JSON.stringify(data));
  assert.equal(f.watch().status, 0);
  assert.equal(jobs()[0].state, 'held');
  fs.writeFileSync(f.at('gh.json'), '{');
  assert.notEqual(f.watch().status, 0);
  assert.equal(jobs()[0].state, 'held');
  assert.equal(jobs()[0].attempts, 0);
  delete data.prs[0].reviewDecision;
  fs.writeFileSync(f.at('gh.json'), JSON.stringify(data));
  f.git(f.server, 'config', 'guardex.landWorkers', '21');
  assert.notEqual(f.land(f.server, '--dispatch').status, 0);
  f.git(f.server, 'config', 'guardex.landWorkers', '2');
  assert.equal(f.dispatch(f.server, 2).status, 96);
  assert.equal(f.dispatch(f.server, 2, '--watch').status, 96);
  assert.equal(jobs()[0].attempts, 0);
  const occupied = takeTicket(path.join(path.dirname(f.record()), 'slots'), 'busy');
  try {
    assert.equal(f.dispatch(f.server, 3).status, 0);
    assert.equal(jobs()[0].attempts, 0);
  } finally {
    occupied.release();
  }
  const result = f.dispatch(f.server, 8);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(jobs()[0].state, 'merged');
  assert.equal(f.dispatch(f.server, 1).status, 0);
  assert.equal(f.dispatch(f.server, 1, '--watch').status, 0);
  assert.match(f.gx(f.server, 'dashboard', '--local').stdout, /merged/);
});

test('dispatch starts two distinct checks before either finishes', (t) => {
  const f = cloudFixture(t);
  const other = f.branch('agent/other', { 'c.txt': 'c' });
  assert.equal(f.land(other, '--cloud').status, 0);
  f.git(f.server, 'config', 'guardex.landWorkers', '2');
  const barrier = f.at('barrier');
  f.git(f.server, 'config', 'guardex.landCheck',
    'if test -e c.txt; then a=c; b=b; else a=b; b=c; fi; touch ' + barrier + '.$a; ' +
    'for i in $(seq 1 100); do if test -f ' + barrier + '.$b; then touch ' + barrier +
    '.passed-$a; break; fi; sleep .1; done; exit 1');
  const result = f.dispatch(f.server, 8);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  for (const suffix of ['b', 'c']) assert.ok(fs.existsSync(barrier + '.passed-' + suffix), result.stdout + result.stderr);
  assert.ok(f.github().prs.every((pr) => pr.isDraft));
});

test('the watcher skips a claimed job and processes the next submitted draft', (t) => {
  const f = cloudFixture(t);
  const ticket = takeTicket(f.record().slice(0, -5), 'busy');
  try {
    const other = f.branch('agent/other', { 'c.txt': 'c' });
    assert.equal(f.land(other, '--cloud').status, 0);
    const result = f.watch();
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.deepEqual(f.github().prs.map((pr) => pr.state), ['OPEN', 'MERGED']);
  } finally {
    ticket.release();
  }
});

test('a worker waits on requested changes and refuses a different PR head', (t) => {
  const f = cloudFixture(t);
  const data = f.github();
  data.prs[0].reviewDecision = 'CHANGES_REQUESTED';
  fs.writeFileSync(f.at('gh.json'), JSON.stringify(data));
  assert.equal(f.watch().status, 0);
  delete data.prs[0].reviewDecision;
  data.prs[0].headRefOid = 'a'.repeat(40);
  fs.writeFileSync(f.at('gh.json'), JSON.stringify(data));
  assert.equal(f.watch().status, 3);
  assert.equal(f.reviews(), 0);
  assert.equal(f.github().prs[0].state, 'OPEN');
});

test('a green branch is merged on top of the newest main, and only its own pull request is opened', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'b.txt': 'b\n' });
  f.pushMain({ 'c.txt': 'c\n' });
  const result = f.land(work, '--title', 'Work');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(f.main('ls-tree', '--name-only', 'main').split('\n'), [
    'a.txt',
    'b.txt',
    'c.txt'
  ]);
  assert.equal(f.github().prs.length, 1);
  assert.equal(f.reviews(), 1);
  // A second time: the branch is done.
  assert.match(f.land(work).stdout, /merged already/);
  f.commit(work, { 'd.txt': 'd\n' }, 'late');
  const again = f.land(work);
  assert.equal(again.status, 3);
  assert.match(again.stderr, /merged already/);
});

test('a red check opens no pull request and merges nothing', (t) => {
  const f = fixture(t);
  const before = f.main('rev-parse', 'main');
  const work = f.branch('work', { broken: '1\n' });
  const result = f.land(work);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /test ! -e broken \(exit 1/);
  assert.equal(f.main('rev-parse', 'main'), before);
  assert.deepEqual(f.github().prs, []);
});

test('a high finding blocks, a medium one does not, and an unreadable review is no result', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'b.txt': 'b\n' });
  const answer = (severity) =>
    fs.writeFileSync(
      f.at('review.json'),
      JSON.stringify({ findings: [{ path: 'b.txt', line: 1, severity, message: 'It is wrong.' }] })
    );
  fs.writeFileSync(f.at('review.json'), 'sorry');
  assert.equal(f.land(work).status, 96);
  answer('high');
  const blocked = f.land(work);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stdout, /high b\.txt:1 It is wrong/);
  assert.deepEqual(f.github().prs, []);
  answer('medium');
  const landed = f.land(work);
  assert.equal(landed.status, 0, landed.stderr);
});

test('a check without a result is asked again', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'b.txt': 'b\n' });
  const mark = f.at('mark');
  const result = f.land(work, '--check', `test -e ${mark} || { touch ${mark}; exit 96; }`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no result yet \(exit 96\)/);
});

test('a conflict is left to the session, with a clean worktree', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'a.txt': 'mine\n' });
  f.pushMain({ 'a.txt': 'theirs\n' });
  const result = f.land(work);
  assert.equal(result.status, 3);
  assert.match(result.stderr, /does not merge into work: a\.txt/);
  assert.equal(f.git(work, 'status', '--porcelain'), '');
});

test('main changing the same path during the checks means one more round', (t) => {
  const f = fixture(t);
  f.pushMain({ 'list.txt': '1\n2\n3\n4\n5\n6\n7\n8\n9\n' });
  const work = f.branch('work', { 'list.txt': 'one\n2\n3\n4\n5\n6\n7\n8\n9\n' });
  // The check itself moves main, the first time it runs.
  const other = f.at('other');
  f.git(f.repo, 'worktree', 'add', '-q', '--detach', other, 'origin/main');
  f.commit(other, { 'list.txt': '1\n2\n3\n4\n5\n6\n7\n8\nnine\n' }, 'other end');
  const check = `test -e ${f.at('moved')} || { touch ${f.at('moved')}; git -C ${other} push -q origin HEAD:main; }`;
  const result = f.land(work, '--check', check);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /changed the same files meanwhile \(list\.txt\), once more/);
  assert.equal(f.main('show', 'main:list.txt'), 'one\n2\n3\n4\n5\n6\n7\n8\nnine');
});

test('two branches with a migration take turns, and the second gets the next number', async (t) => {
  const f = fixture(t);
  const renumber = f.at('renumber.sh');
  fs.writeFileSync(
    renumber,
    `new=$(git diff --name-only --diff-filter=A origin/main...HEAD -- db)
git ls-tree -r --name-only origin/main db | grep -q "^db/1_" || exit 0
git merge -q --no-commit --no-ff origin/main && git mv "$new" "db/2_\${new#db/1_}"\n`
  );
  f.git(f.repo, 'config', 'guardex.landSerial', 'db');
  f.git(f.repo, 'config', 'guardex.landPrepare', `bash ${renumber}`);
  f.git(
    f.repo,
    'config',
    'guardex.landCheck',
    'sleep 0.5; test "$(ls db | cut -c1 | sort | uniq -d)" = ""'
  );
  const results = await Promise.all(
    ['x', 'y'].map((name) => f.start(f.branch(name, { [`db/1_${name}.sql`]: `${name}\n` })))
  );
  for (const { status, out } of results) assert.equal(status, 0, out);
  assert.equal(results.filter(({ out }) => /waiting for the turn/.test(out)).length, 1);
  // One round each: nothing was checked twice.
  assert.equal(f.reviews(), 2);
  assert.match(
    f.main('ls-tree', '-r', '--name-only', 'main', 'db'),
    /^db\/1_[xy]\.sql\ndb\/2_[xy]\.sql$/
  );
  assert.match(f.land(f.repo, '--queue').stdout, /nobody holds the turn/);
});

test('focus checks select matching paths once, before the mandatory gate', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'web app/a.js': 'a' });
  const mark = f.at('order');
  for (const spec of ['"web app"', '"web app/*.js"'])
    f.git(work, 'config', '--add', 'guardex.landFocus', spec + ' echo focus >> ' + mark);
  f.git(work, 'config', '--add', 'guardex.landFocus', 'api exit 12');
  f.git(work, 'config', 'guardex.landCheck', 'echo gate >> ' + mark);
  const result = f.land(work);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(mark, 'utf8'), 'focus\ngate\n');
});

test('a cleanup error after a confirmed merge is a warning, not a failed landing', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'b.txt': 'b' });
  const key = require('node:crypto').createHash('sha256').update('work').digest('hex').slice(0, 16);
  const marker = path.join(f.repo, '.git/guardex/land', key, 'fix.log');
  const result = f.land(work, '--check', 'mkdir "' + marker + '"');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /could not remove repair marker/);
  assert.equal(f.github().prs[0].state, 'MERGED');
});

test('a successful mandatory focus runs once before the remaining checks', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'b.txt': 'b' });
  const mark = f.at('count');
  const command = 'sleep 0.3; echo x >> ' + mark;
  f.git(work, 'config', 'guardex.landFocus', 'b.txt ' + command);
  f.git(work, 'config', 'guardex.landCheck', 'test -s ' + mark);
  f.git(work, 'config', '--add', 'guardex.landCheck', command);
  const result = f.land(work);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(mark, 'utf8'), 'x\n');
});

test('a local exit 78 from a mandatory focus fails before review', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'b.txt': 'b' });
  const mark = f.at('count');
  const command = 'echo x >> ' + mark + '; exit 78';
  f.git(work, 'config', 'guardex.landFocus', 'b.txt ' + command);
  f.git(work, 'config', 'guardex.landCheck', command);
  const result = f.land(work);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(f.reviews(), 0);
  assert.equal(fs.readFileSync(mark, 'utf8'), 'x\n');
});

test('a failed focus stops the full gate and never approves a review', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'b.txt': 'b' });
  f.git(work, 'config', 'guardex.landFocus', 'b.txt exit 12');
  assert.equal(f.land(work, '--check', 'touch ' + f.at('ran')).status, 1);
  assert.equal(fs.existsSync(f.at('ran')), false);
  assert.equal(f.reviews(), 0);
});

test('remote-only land uses the checked base launcher and refuses chained wrappers', (t) => {
  const f = fixture(t, { remoteOnly: true });
  const launcher = 'scripts/remote-check.sh';
  f.pushMain({ [launcher]: '#!/bin/bash\ntest -f "${BASH_SOURCE[0]}" && test "$1" = --ready && test "$2" = "npm test"\n' });
  fs.chmodSync(path.join(f.repo, launcher), 0o755);
  f.commit(f.repo, {}, 'enable remote launcher');
  f.git(f.repo, 'push', '-q', 'origin', 'main');
  const work = f.branch('work', { 'b.txt': 'b' });
  const check = 'scripts/remote-check.sh --ready "npm test"';
  f.git(work, 'config', 'guardex.landCheck', check + ' && ' + check);
  assert.equal(f.land(work).status, 78);
  f.git(work, 'config', 'guardex.landCheck', check);
  fs.chmodSync(path.join(work, launcher), 0o644);
  f.commit(work, {}, 'drop executable mode');
  assert.equal(f.land(work).status, 78);
  fs.chmodSync(path.join(work, launcher), 0o755);
  f.commit(work, {}, 'restore executable mode');
  const other = f.branch('other', { [launcher]: '#!/bin/bash\nexit 0\n' });
  assert.equal(f.land(other).status, 78);
  const result = f.land(work);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('remote-only scripts changes require an opted-in cloud runner pinned to the checked head', (t) => {
  const f = fixture(t, { remoteOnly: true });
  const launcher = 'scripts/remote-check.sh';
  f.pushMain({ [launcher]: '#!/bin/sh\nexit 42\n' });
  fs.chmodSync(path.join(f.repo, launcher), 0o755);
  f.commit(f.repo, {}, 'enable remote launcher');
  f.git(f.repo, 'push', '-q', 'origin', 'main');
  const work = f.branch('work', { 'scripts/catalog.js': 'changed' });
  const head = f.git(work, 'rev-parse', 'HEAD');
  const check = 'scripts/remote-check.sh --ready --db "npm test"';
  f.git(work, 'config', 'guardex.landCheck', check);
  fs.writeFileSync(f.at('bin/fcc-worker'), `#!/usr/bin/env node
require('fs').writeFileSync(${JSON.stringify(f.at('cloud.json'))}, JSON.stringify(process.argv.slice(2)));
`, { mode: 0o755 });
  assert.equal(f.land(work).status, 78);
  assert.equal(fs.existsSync(f.at('cloud.json')), false);
  f.git(work, 'config', 'guardex.landScriptsRunner', 'fcc-worker');
  const other = f.branch('other', { [launcher]: '#!/bin/bash\nexit 0\n' });
  assert.equal(f.land(other).status, 78);
  assert.equal(fs.existsSync(f.at('cloud.json')), false);
  const result = f.land(work);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.at('cloud.json'), 'utf8')),
    ['test', '-d', work, '-s', head, check]);
});

test('a host veto separated by a vertical tab preserves a remote exit 78 without retry', (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.at('config/gitguardex'), { recursive: true });
  fs.writeFileSync(f.at('config/gitguardex/heavy.env'), 'GUARDEX_HEAVY_QUEUE=0\vGUARDEX_HEAVY_LOCAL=0\n');
  const launcher = 'scripts/remote-check.sh';
  f.pushMain({ [launcher]: '#!/bin/bash\necho x >> "' + f.at('count') + '"\nexit 78\n' });
  fs.chmodSync(path.join(f.repo, launcher), 0o755);
  f.commit(f.repo, {}, 'enable remote launcher');
  f.git(f.repo, 'push', '-q', 'origin', 'main');
  const work = f.branch('work', { 'b.txt': 'b' });
  f.git(work, 'config', 'guardex.landCheck', 'scripts/remote-check.sh "npm test"');
  const result = f.land(work, '--autofix');
  assert.equal(result.status, 78, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(f.at('count'), 'utf8'), 'x\n');
});

test('a changed remote launcher cannot run again on retry', (t) => {
  const f = fixture(t, { remoteOnly: true });
  const launcher = 'scripts/remote-check.sh';
  f.pushMain({ [launcher]: '#!/bin/bash\necho "exit 0" > "' + f.at('work/scripts/remote-check.sh') + '"\nexit 75\n' });
  fs.chmodSync(path.join(f.repo, launcher), 0o755);
  f.commit(f.repo, {}, 'enable remote launcher');
  f.git(f.repo, 'push', '-q', 'origin', 'main');
  const work = f.branch('work', { 'b.txt': 'b' });
  assert.equal(f.land(work, '--check', 'scripts/remote-check.sh "npm test"').status, 78);
});

for (const mode of ['unchanged line', 'skipped file']) {
  test('--autofix refuses a suggestion on a ' + mode, (t) => {
    const f = fixture(t);
    f.pushMain({ 'src/latest.js': 'unchanged\nold\n' });
    const work = f.branch('work', { 'src/latest.js': mode === 'skipped file' ? 'new' : 'unchanged\nnew\n',
      'src/other.js': 'other' });
    if (mode === 'skipped file') f.git(work, 'config', 'guardex.landReviewSkip', 'src/latest.js');
    const before = f.git(work, 'rev-parse', 'HEAD');
    const result = f.land(work, '--autofix', '--check', 'false');
    assert.equal(result.status, 1);
    assert.match(result.stdout, /requesting suggested repairs/);
    assert.equal(f.git(work, 'rev-parse', 'HEAD'), before);
  });
}

test('remote-only land never falls back to running the check locally', (t) => {
  const f = fixture(t, { remoteOnly: true });
  const work = f.branch('work', { 'src/latest.js': 'b' });
  f.git(work, 'config', 'guardex.landCheck', 'touch ' + f.at('local'));
  const result = f.land(work, '--autofix');
  assert.equal(result.status, 78, result.stdout + result.stderr);
  assert.equal(fs.existsSync(f.at('local')), false);
  assert.doesNotMatch(result.stdout, /requesting suggested repairs/);
});

test('smart draft rechecks a repaired head before merging it', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'src/latest.js': 'broken' });
  const first = f.git(work, 'rev-parse', 'HEAD');
  fs.writeFileSync(f.at('gh.json'), JSON.stringify({ ...f.github(), liveHeads: true, headLag: 2 }));
  const stub = f.at('smart-review.cjs');
  const review = require.resolve('../package/gitguardex/src/review/pull-request');
  fs.writeFileSync(stub, `
    if (process.argv[2]?.endsWith('review-job.json') && process.argv[3] === 'smart') {
      const fs = require('node:fs');
      require(${JSON.stringify(review)}).runPrReview = opts => {
        fs.appendFileSync(process.env.FAKE_REVIEW + '.heads', opts.expectedHeadSha + '\\n');
        const fixed = fs.readFileSync('src/latest.js', 'utf8') === 'fixed';
        return {posted:true, findings:fixed ? [] : [{path:'src/latest.js',line:1,severity:'high',message:'wrong text'}],
          bugHunter:{status:'clean',findings:[]}};
      };
    }`);
  f.env.NODE_OPTIONS = '--require=' + stub;
  const result = f.land(work, '--smart', '--check', 'echo checked >> ' + f.at('checks'));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const fixed = f.git(work, 'rev-parse', 'HEAD');
  assert.notEqual(first, fixed);
  assert.equal(fs.readFileSync(f.at('review.json.heads'), 'utf8'), first + '\n' + fixed + '\n');
  assert.equal(fs.readFileSync(f.at('checks'), 'utf8'), 'checked\nchecked\n');
  assert.equal(f.github().prs[0].headRefOid, fixed);
  const rejected = f.git(work, 'rev-parse', first + '^{tree}');
  assert.ok(fs.existsSync(path.join(f.repo, '.git/guardex/rejected-trees/1', rejected)));
  assert.equal(f.main('show', 'main:src/latest.js'), 'fixed');
});

function cleanSmartReview(f, setup = '') {
  const stub = f.at('smart-clean.cjs');
  const review = require.resolve('../package/gitguardex/src/review/pull-request');
  fs.writeFileSync(stub, `
    ${setup}
    if (process.argv[3] === 'smart')
      require(${JSON.stringify(review)}).runPrReview = () => ({ posted: true, findings: [], bugHunter: { status: 'clean' } });
  `);
  f.env.NODE_OPTIONS = '--require=' + stub;
}

test('smart land refuses a clean review of content rejected by finish', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'src/latest.js': 'fixed' });
  const tree = f.git(work, 'rev-parse', 'HEAD^{tree}');
  fs.mkdirSync(path.join(f.repo, '.git/guardex/rejected-trees/1', tree), { recursive: true });
  cleanSmartReview(f);
  const result = f.land(work, '--smart', '--check', 'true');
  assert.match(result.stderr, /previous review rejected this content/);
  assert.equal(f.github().prs[0].state, 'OPEN');
});

test('smart land leaves the draft untouched when rejected during the merge wait', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'src/latest.js': 'fixed' });
  const tree = f.git(work, 'rev-parse', 'HEAD^{tree}');
  const rejected = path.join(f.repo, '.git/guardex/rejected-trees/1', tree);
  cleanSmartReview(f, `
    const queue = require(${JSON.stringify(require.resolve('../package/gitguardex/src/land/queue'))});
    const read = queue.readTickets;
    let reads = 0;
    queue.readTickets = dir => {
      if (dir.endsWith('/merges/main') && ++reads === 2)
        require('node:fs').mkdirSync(${JSON.stringify(rejected)}, { recursive: true });
      return read(dir);
    };
  `);
  const result = f.land(work, '--smart', '--check', 'true');
  assert.match(result.stderr, /previous review rejected this content/);
  assert.equal(f.github().prs[0].isDraft, true);
  assert.equal(f.github().prs[0].state, 'OPEN');
});

test('smart land does not replace a PR closed after the first lookup', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'a.txt': 'changed' });
  f.git(work, 'push', '-q', 'origin', 'work');
  const pr = { number: 1, branch: 'work', state: 'OPEN', baseRefName: 'main', url: 'u',
    headRefOid: f.git(work, 'rev-parse', 'HEAD'), isDraft: true };
  fs.writeFileSync(f.at('gh.json'), JSON.stringify({ prs: [pr], closeAfterLookup: true }));
  const result = f.land(work, '--smart', '--check', 'true');
  assert.match(result.stderr, /smart review PR closed or changed/);
  assert.deepEqual(f.github().prs, [{ ...pr, state: 'CLOSED' }]);
});

for (const [change, expected] of [
  [{ advanceBase: true }, /base changed before merge/],
  [{ body: 'guardex:merge-hold' }, /on hold/],
  [{ headRefOid: 'other' }, /head changed before merge/]
]) {
  test('smart land keeps the draft when the promotion wait changes ' + Object.keys(change)[0], (t) => {
    const f = fixture(t);
    const work = f.branch('work', { 'src/latest.js': 'fixed' });
    cleanSmartReview(f, `
      if (process.argv[1] === ${JSON.stringify(cli)}) {
        const timers = require('node:timers/promises');
        const sleep = timers.setTimeout;
        let waits = 0;
        timers.setTimeout = async (ms, ...args) => {
          const result = await sleep(ms, ...args);
          if (ms === 0 && ++waits === 2) {
            const fs = require('node:fs');
            const file = process.env.FAKE_GH;
            const data = JSON.parse(fs.readFileSync(file, 'utf8'));
            const change = ${JSON.stringify(change)};
            if (change.advanceBase) {
              const git = (...args) => require('node:child_process').execFileSync(
                'git', ['-C', process.env.FAKE_ORIGIN, ...args], { encoding: 'utf8' }).trim();
              const next = git('commit-tree', 'main^{tree}', '-p', 'main', '-m', 'advance');
              git('update-ref', 'refs/heads/main', next);
            } else Object.assign(data.prs[0], change);
            fs.writeFileSync(file, JSON.stringify(data));
          }
          return result;
        };
      }
    `);
    const result = f.land(work, '--smart', '--check', 'true');
    assert.match(result.stderr, expected);
    assert.equal(f.github().prs[0].isDraft, true);
  });
}

for (const mode of ['--smart', '--autofix']) test(mode + ' does not reject content for a check-only repair', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'src/latest.js': 'broken' });
  const tree = f.git(work, 'rev-parse', 'HEAD^{tree}');
  fs.writeFileSync(f.at('gh.json'), JSON.stringify({ ...f.github(), liveHeads: true }));
  const rejected = path.join(f.repo, '.git/guardex/rejected-trees/1', tree);
  cleanSmartReview(f, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      const record = to.endsWith('/fix.log') && JSON.parse(fs.readFileSync(to));
      if (record && !record.pendingAt)
        fs.writeFileSync(${JSON.stringify(f.at('at-repair'))},
          JSON.stringify([record.checksOnly, fs.existsSync(${JSON.stringify(rejected)})]));
    };
  `);
  const result = f.land(work, mode, '--check', 'grep -q fixed src/latest.js');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(f.at('at-repair'), 'utf8'), '[true,false]');
  assert.equal(fs.existsSync(rejected), false);
});

test('smart restart accepts a restored check-only parent but not a review-rejected one', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'src/latest.js': 'original' });
  const tree = f.git(work, 'rev-parse', 'HEAD^{tree}');
  f.git(work, 'switch', '-q', '-c', 'repair');
  f.commit(work, { 'src/latest.js': 'fixed' }, 'last repair');
  const fixed = f.git(work, 'rev-parse', 'HEAD');
  f.git(work, 'switch', '-q', 'work');
  const key = require('node:crypto').createHash('sha256').update('work').digest('hex').slice(0, 16);
  const marker = path.join(f.repo, '.git/guardex/land', key, 'fix.log');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  cleanSmartReview(f);
  const record = { fixed, retained: [], smart: true, pr: 1 };
  fs.writeFileSync(marker, JSON.stringify(record));
  assert.match(f.land(work, '--smart', '--check', 'true').stderr, /Smart landing would repeat a rejected tree/);
  fs.writeFileSync(marker, JSON.stringify({ ...record, checksOnly: true }));
  const result = f.land(work, '--smart', '--check', 'true');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.existsSync(path.join(f.repo, '.git/guardex/rejected-trees/1', tree)), false);
});

test('smart land rechecks requested changes after promotion', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'a.txt': 'changed' });
  cleanSmartReview(f);
  fs.writeFileSync(f.at('gh.json'), JSON.stringify({ prs: [], requestChangesOnReady: true }));
  assert.match(f.land(work, '--smart', '--check', 'true').stderr, /Requested changes/);
  assert.equal(f.github().prs[0].state, 'OPEN');
});

test('smart land refuses a base SHA change during promotion even without overlapping edits', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'a.txt': 'changed' });
  cleanSmartReview(f);
  fs.writeFileSync(f.at('gh.json'), JSON.stringify({ prs: [], advanceBaseOnReady: true }));
  assert.match(f.land(work, '--smart', '--check', 'true').stderr, /base changed before merge/);
  assert.equal(f.github().prs[0].state, 'OPEN');
});

test('an existing PR cannot publish an unpublished legacy rejection', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'a.txt': 'first' });
  f.git(work, 'push', '-q', 'origin', 'work');
  const headRefOid = f.git(work, 'rev-parse', 'HEAD');
  f.commit(work, { 'a.txt': 'changed' }, 'rejected');
  const key = require('node:crypto').createHash('sha256').update('work').digest('hex').slice(0, 16);
  const marker = path.join(f.repo, '.git/guardex/land', key, 'rejected.log');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, JSON.stringify([f.git(work, 'rev-parse', 'HEAD^{tree}')]));
  fs.writeFileSync(f.at('gh.json'), JSON.stringify({ prs: [
    { number: 1, branch: 'work', state: 'OPEN', baseRefName: 'main', url: 'u', headRefOid, isDraft: true }
  ] }));
  assert.match(f.land(work, '--smart').stderr, /Smart landing would repeat a rejected tree/);
  assert.equal(f.main('rev-parse', 'work'), headRefOid);
});

test('smart land keeps all legacy rejections when retrying a published head', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'a.txt': 'changed' });
  f.git(work, 'push', '-q', 'origin', 'work');
  const trees = [f.git(work, 'rev-parse', 'HEAD^{tree}'), 'e'.repeat(40)];
  const key = require('node:crypto').createHash('sha256').update('work').digest('hex').slice(0, 16);
  const marker = path.join(f.repo, '.git/guardex/land', key, 'rejected.log');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, JSON.stringify(trees));
  const fixed = f.git(work, 'rev-parse', 'HEAD');
  const parent = f.git(work, 'rev-parse', 'HEAD^1^{tree}');
  fs.writeFileSync(path.join(path.dirname(marker), 'fix.log'), JSON.stringify({ fixed, retained: [] }));
  fs.writeFileSync(f.at('gh.json'), JSON.stringify({ prs: [
    { number: 1, branch: 'work', state: 'OPEN', baseRefName: 'main', url: 'u',
      headRefOid: f.git(work, 'rev-parse', 'HEAD'), isDraft: true }
  ] }));
  cleanSmartReview(f);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.match(f.land(work, '--smart', '--check', 'true').stderr, /previous review rejected this content/);
    assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), { pr: 1, trees });
    assert.ok(fs.existsSync(path.join(f.repo, '.git/guardex/rejected-trees/1', parent)));
    for (const tree of trees)
      assert.ok(fs.existsSync(path.join(f.repo, '.git/guardex/rejected-trees/1', tree)));
  }
});

test('smart land blocks republication without a PR but isolates a replacement PR', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'a.txt': 'changed' });
  const tree = f.git(work, 'rev-parse', 'HEAD^{tree}');
  const key = require('node:crypto').createHash('sha256').update('work').digest('hex').slice(0, 16);
  const marker = path.join(f.repo, '.git/guardex/land', key, 'rejected.log');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  cleanSmartReview(f);
  for (const saved of [[tree], { pr: 1, trees: [tree] }, { pr: 1, trees: [] }]) {
    if (saved.trees?.length === 0)
      fs.mkdirSync(path.join(f.repo, '.git/guardex/rejected-trees/1', tree), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify(saved));
    assert.match(f.land(work, '--smart').stderr, /Smart landing would repeat a rejected tree/);
    assert.equal(f.main('branch', '--list', 'work'), '');
    assert.equal(f.github().prs.length, 0);
  }
  f.git(work, 'push', '-q', 'origin', 'work');
  const pr = { number: 2, branch: 'work', state: 'OPEN', baseRefName: 'main', url: 'u',
    headRefOid: f.git(work, 'rev-parse', 'HEAD'), isDraft: true };
  fs.writeFileSync(f.at('gh.json'), JSON.stringify({ prs: [{ ...pr, number: 1 }] }));
  const retry = f.land(work, '--smart', '--check', 'true');
  assert.match(retry.stderr, /previous review rejected this content/);
  assert.ok(fs.existsSync(path.join(f.repo, '.git/guardex/rejected-trees/1', tree)));
  fs.writeFileSync(f.at('gh.json'), JSON.stringify({ prs: [pr] }));
  const result = f.land(work, '--smart', '--check', 'true');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.existsSync(path.join(f.repo, '.git/guardex/rejected-trees/2', tree)), false);
});

test('smart resume rejects a rewound repair parent but retries an unapplied pending repair', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'src/latest.js': 'broken' });
  f.git(work, 'switch', '-c', 'repair');
  f.commit(work, { 'src/latest.js': 'fixed' }, 'last repair');
  const fixed = f.git(work, 'rev-parse', 'HEAD');
  f.git(work, 'switch', 'work');
  const key = require('node:crypto').createHash('sha256').update('work').digest('hex').slice(0, 16);
  const marker = path.join(f.repo, '.git/guardex/land', key, 'fix.log');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, JSON.stringify({ fixed, retained: [], smart: true }));
  assert.match(f.land(work, '--smart').stderr, /Smart landing would repeat a rejected tree/);
  assert.equal(f.github().prs.length, 0);

  const pendingAt = f.git(work, 'rev-parse', 'HEAD');
  fs.writeFileSync(marker, JSON.stringify({ fixed, retained: [], smart: true, pendingAt }));
  fs.writeFileSync(f.at('gh.json'), JSON.stringify({ ...f.github(), liveHeads: true }));
  const command = 'echo retry > ' + f.at('retry') + '; exit 78';
  f.git(work, 'config', 'guardex.landFocus', 'src/latest.js ' + command);
  const result = f.land(work, '--smart', '--check', command);
  assert.doesNotMatch(result.stderr, /Smart landing would repeat a rejected tree/);
  assert.equal(fs.readFileSync(f.at('retry'), 'utf8').trim(), 'retry');
});

test('smart resume remembers rejected content; ordinary land can recover a long history', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'src/latest.js': 'fixed' });
  f.commit(work, { 'src/latest.js': 'broken' }, 'last repair');
  const head = f.git(work, 'rev-parse', 'HEAD');
  const key = require('node:crypto').createHash('sha256').update('work').digest('hex').slice(0, 16);
  const marker = path.join(f.repo, '.git/guardex/land', key, 'fix.log');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  f.git(work, 'config', 'guardex.landFocus', 'src/latest.js false');
  const full = { fixed: head, retained: [], smart: true, repairs: 64 };
  fs.writeFileSync(marker, JSON.stringify(full));
  assert.match(f.land(work, '--smart').stderr, /repair history full/);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), { ...full, pr: f.github().prs[0].number });
  fs.writeFileSync(marker, JSON.stringify({ ...full, repairs: 4 }));
  const smart = f.land(work, '--smart');
  assert.match(smart.stderr, /repeat a rejected tree/);
  assert.equal(f.git(work, 'rev-parse', 'HEAD'), head);
  assert.equal(f.github().prs[0].isDraft, true);
  // A failed focused check and rejected suggestion did not apply a repair.
  // The same checkout is allowed to retry without a manual dummy edit.
  assert.match(f.land(work, '--smart').stderr, /Repair would repeat a rejected tree/);
  const manual = f.land(work);
  assert.equal(manual.status, 1, manual.stderr);
  assert.doesNotMatch(manual.stderr, /invalid repair marker/);
  f.commit(work, { 'src/latest.js': 'fixed' }, 'manually restore rejected tree');
  assert.match(f.land(work, '--smart').stderr, /Smart landing would repeat a rejected tree/);
  assert.equal(f.main('rev-parse', 'work'), head);
});

test('three repairs each require another check and cannot be refilled by restarting', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'src/latest.js': 'b' });
  const other = f.branch('other', { 'old.txt': 'old' });
  const key = require('node:crypto').createHash('sha256').update('work').digest('hex').slice(0, 16);
  const marker = path.join(f.repo, '.git/guardex/land', key, 'fix.log');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  const unrelated = { fixed: f.git(other, 'rev-parse', 'HEAD'), retained: [], repairs: 3 };
  fs.writeFileSync(marker, JSON.stringify(unrelated));
  const shallow = path.join(f.repo, '.git/shallow');
  // Keep the fork point visible so landing reaches the repair ancestry check.
  fs.writeFileSync(shallow, f.git(work, 'rev-parse', 'HEAD^') + '\n');
  assert.match(f.land(work, '--check', 'false').stderr, /fetch full history/);
  fs.writeFileSync(shallow, unrelated.fixed + '\n');
  fs.writeFileSync(f.at('review.json.steps'), '');
  f.git(work, 'config', 'guardex.landFixLimit', '3');
  const attempt = () => f.land(work, '--autofix', '--check', 'echo x >> ' + f.at('runs') + '; false');
  const result = attempt();
  fs.unlinkSync(shallow);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(f.at('runs'), 'utf8'), 'x\nx\nx\nx\n');
  assert.equal(attempt().status, 1);
  assert.equal(fs.readFileSync(f.at('review.json.steps'), 'utf8'), 'xxx');
  const saved = JSON.parse(fs.readFileSync(marker, 'utf8'));
  assert.equal(saved.previous.repairs, 2);
  assert.equal(saved.previous.previous.repairs, 1);
  assert.equal(saved.previous.previous.previous.fixed, f.git(other, 'rev-parse', 'HEAD'));
  let full;
  for (let i = 0; i < 64; i++) full = { ...unrelated, previous: full };
  fs.writeFileSync(marker, JSON.stringify(full));
  assert.match(attempt().stderr, /repair history full/);
  // An interrupted fast-forward can leave an unreachable (even pruned)
  // commit above the applied marker. It must not restore the fix budget.
  const missing = { fixed: 'f'.repeat(40), retained: [], previous: saved };
  fs.writeFileSync(marker, JSON.stringify({ ...missing, pendingAt: f.git(work, 'rev-parse', 'HEAD') }));
  assert.equal(attempt().status, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')).previous, saved);
  fs.writeFileSync(marker, JSON.stringify({ ...missing, pendingAt: f.git(work, 'rev-parse', 'HEAD^') }));
  assert.equal(attempt().status, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')).previous, saved);
  for (const invalid of [missing, null, false, 0, '']) {
    fs.writeFileSync(marker, JSON.stringify(invalid));
    assert.equal(attempt().status, 3);
  }
  assert.equal(fs.readFileSync(f.at('review.json.steps'), 'utf8'), 'xxx');
  assert.deepEqual(f.github().prs, []);
});

for (const cause of ['check', 'review']) {
  test('--autofix repairs a failed ' + cause + ' once and rechecks the new head', (t) => {
    const f = fixture(t);
    const work = f.branch('work', { 'src/latest.js': 'b' });
    if (cause === 'review')
      fs.writeFileSync(f.at('review.json'), '{"findings":[{"path":"src/latest.js","line":1,"severity":"high","message":"bug"}]}');
    const check = cause === 'check' ? 'grep -q fixed src/latest.js' : 'true';
    const result = f.land(work, '--autofix', '--check', 'echo x >> ' + f.at('runs') + '; ' + check);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(f.reviews(), 2);
    assert.equal(fs.readFileSync(f.at('runs'), 'utf8'), 'x\nx\n');
    assert.equal(result.stdout.match(/requesting suggested repairs/g)?.length, 1);
    assert.equal(f.main('show', 'main:src/latest.js'), 'fixed');
  });
}

test('focus must still pass after a repair restores a file to its base content', (t) => {
  const f = fixture(t);
  f.pushMain({ 'src/latest.js': 'fixed' });
  const work = f.branch('work', { 'src/latest.js': 'b', 'other.txt': 'other' });
  f.git(work, 'config', 'guardex.landFocus', 'src/latest.js echo x >> ' + f.at('runs') + '; false');
  const result = f.land(work, '--autofix');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(f.at('runs'), 'utf8'), 'x\nx\n');
  assert.deepEqual(f.github().prs, []);
});

test('--autofix rejects edits outside the PR without touching the original checkout', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'src/latest.js': 'b' });
  fs.writeFileSync(f.at('review.json.foreign'), '');
  const before = f.git(work, 'rev-parse', 'HEAD');
  const result = f.land(work, '--autofix', '--check', 'false');
  assert.equal(result.status, 1);
  assert.equal(f.git(work, 'rev-parse', 'HEAD'), before);
  assert.equal(f.git(work, 'status', '--porcelain'), '');
});

test('a change confined to tests cannot be auto-repaired', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'src/widget.test.js': 'a', 'src/conftest.py': 'b', 'src/setup.js': 'c',
    'src/widget.cy.ts': 'it.only("case", () => {})' });
  const result = f.land(work, '--autofix', '--check', 'false');
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /requesting suggested repairs/);
});

test('a persistent failure gets a single repair and cannot merge', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'src/latest.js': 'b' });
  const result = f.land(work, '--autofix', '--check', 'false');
  assert.equal(result.status, 1);
  assert.equal(result.stdout.match(/requesting suggested repairs/g)?.length, 1);
  assert.equal(f.reviews(), 2);
  assert.deepEqual(f.github().prs, []);
});

test('a merge ticket delays only the final merge, not checks or review', async (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'b.txt': 'b' });
  const ticket = takeTicket(path.join(f.repo, '.git/guardex/land/merges/main'), 'earlier');
  const serial = takeTicket(path.join(f.repo, '.git/guardex/land/turns'), 'earlier');
  const landing = f.start(work);
  try {
    await until(() => f.reviews() === 1);
    assert.match(f.land(f.repo, '--queue').stdout, /earlier/);
    const rows = JSON.parse(f.land(f.repo, '--queue', '--json').stdout);
    assert.equal(rows.filter(({ branch }) => branch === 'earlier').length, 1);
    assert.equal(rows[0].merge, 1);
    assert.equal(rows[0].serial, 1);
    assert.equal(f.github().prs.length, 0);
  } finally {
    ticket.release();
    serial.release();
  }
  const result = await landing;
  assert.equal(result.status, 0, result.out);
});

test('wrong use is refused before anything runs', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'b.txt': 'b\n' });
  assert.match(f.land(f.repo).stderr, /main is a protected branch/);
  assert.match(f.land(work, '--what').stderr, /Unknown option: --what/);
  assert.match(f.land(work, '--dry-run').stdout, /check: test ! -e broken/);
  fs.writeFileSync(path.join(work, 'new.txt'), '');
  assert.match(f.land(work).stderr, /commit, remove or ignore these first:\n\?\? new\.txt/);
  fs.rmSync(path.join(work, 'new.txt'));
  f.git(f.repo, 'config', '--unset-all', 'guardex.landCheck');
  const result = f.land(work);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /no check is set/);
  assert.deepEqual(f.github().prs, []);
});

test('what the session does in the worktree during the checks is never merged', (t) => {
  for (const [change, reason] of [
    ['touch notes.txt', /notes\.txt/],
    ['git checkout -q -b next', /is on next now/],
    ['git commit -q --allow-empty -m more', /new commits/]
  ]) {
    const f = fixture(t);
    const before = f.main('rev-parse', 'main');
    const result = f.land(f.branch('work', { 'b.txt': 'b\n' }), '--check', change);
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, reason);
    assert.equal(f.main('rev-parse', 'main'), before);
    assert.deepEqual(f.github().prs, []);
  }
});

test('an open pull request cannot merge by itself what is not checked yet, and a hold is kept', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { broken: '1\n' });
  const open = (extra) =>
    fs.writeFileSync(
      f.at('gh.json'),
      JSON.stringify({
        calls: [],
        prs: [{ number: 1, branch: 'work', state: 'OPEN', baseRefName: 'main', url: 'u', ...extra }]
      })
    );
  open({ autoMergeRequest: { mergeMethod: 'SQUASH' } });
  const smart = f.land(work, '--smart');
  assert.equal(smart.status, 3, smart.stderr);
  assert.match(smart.stderr, /Disable auto-merge before smart landing/);
  assert.deepEqual(f.github().prs[0].autoMergeRequest, { mergeMethod: 'SQUASH' });
  assert.equal(f.land(work).status, 1);
  assert.equal(f.github().prs[0].autoMergeRequest, null);
  open({ body: '<!-- guardex:merge-hold -->' });
  const held = f.land(work);
  assert.equal(held.status, 3);
  assert.match(held.stderr, /on hold/);
});

test('a draft is landed, one that becomes a draft during the checks is not', (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'b.txt': 'b\n' });
  const open = (isDraft) =>
    fs.writeFileSync(
      f.at('gh.json'),
      JSON.stringify({
        calls: [],
        prs: [{ number: 1, branch: 'work', state: 'OPEN', baseRefName: 'main', url: 'u', isDraft }]
      })
    );
  open(false);
  const held = f.land(work, '--check', `sed -i.bak 's/"isDraft":false/"isDraft":true/' ${f.at('gh.json')}`);
  assert.equal(held.status, 3, held.stdout + held.stderr);
  assert.match(held.stderr, /made a draft meanwhile/);
  open(true);
  fs.writeFileSync(f.at('review.json.hunter'), 'not JSON');
  assert.equal(f.land(work).status, 96);
  assert.equal(f.github().prs[0].isDraft, true);
  assert.equal(f.reviews(), 3); // the ordinary review above cannot approve a draft
  const high = '{"findings":[{"path":"b.txt","line":1,"severity":"high","message":"bug"}]}';
  fs.writeFileSync(f.at('review.json'), high);
  assert.equal(f.land(work).status, 1); // blocking primary, unavailable hunter
  fs.writeFileSync(f.at('review.json.hunter'), high);
  fs.writeFileSync(f.at('review.json'), 'not JSON');
  assert.equal(f.land(work).status, 1); // unavailable primary, blocking hunter
  fs.writeFileSync(f.at('review.json'), high);
  fs.writeFileSync(f.at('review.json.hunter'), '{"findings":[]}');
  assert.equal(f.land(work).status, 1);
  assert.equal(f.github().prs[0].isDraft, true);
  fs.writeFileSync(f.at('review.json'), '{"findings":[]}');
  fs.unlinkSync(f.at('review.json.hunter'));
  const result = f.land(work);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(f.github().prs[0].state, 'MERGED');
});

/** Until the process that --draft left behind did its last write. */
async function until(check) {
  for (let tries = 0; tries < 300; tries += 1) {
    try {
      if (check()) return;
    } catch {
      // The file is being written.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail('the background process did not get there');
}

/** The folder of the test is removed at its end: nobody may write into it any more. */
const ended = (f) =>
  until(() => {
    const land = path.join(f.repo, '.git/guardex/land');
    return fs.readdirSync(land).every((dir) => !readTickets(path.join(land, dir, 'background')).length);
  });

test('a background retry retains a repaired focus check and cannot repair twice', async (t) => {
  const f = fixture(t);
  f.pushMain({ 'src/latest.js': 'fixed' });
  const work = f.branch('work', { 'src/latest.js': 'b', 'src/other.js': 'other' });
  const mark = f.at('focus-runs');
  f.git(work, 'config', 'guardex.landFocus', 'src/latest.js echo x >> ' + mark +
    '; case $(wc -l < ' + mark + ') in 2|3|4) exit 96;; *) exit 1;; esac');
  assert.equal(f.land(work, '--draft', '--autofix').status, 0);
  await until(() => f.github().prs[0].comment);
  await ended(f);
  assert.equal(f.github().prs[0].isDraft, true);
  assert.equal(fs.readFileSync(mark, 'utf8').trim().split('\n').length, 5);
  assert.doesNotMatch(f.github().prs[0].comment, /requesting suggested repairs/);
});

test('--draft returns before the checks end, and the merge follows', async (t) => {
  const f = fixture(t);
  // Neither provider can finish until both have started.
  fs.writeFileSync(f.at('review.json.overlap'), '');
  const work = f.branch('work', { 'b.txt': 'b\n' });
  const go = f.at('go');
  const wait = `for i in $(seq 300); do test -e ${go} && exit 0; sleep 0.1; done; exit 1`;
  const result = f.land(work, '--draft', '--title', 'Work', '--check', wait);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /pull\/1 is open/);
  assert.equal(f.github().prs[0].isDraft, true);
  await until(() => f.reviews() === 2);
  assert.match(fs.readFileSync(f.at('review.json.hunter-prompt'), 'utf8'), /independent GitGuardex BugHunter/);
  assert.equal(f.land(work, '--draft').status, 96);
  assert.equal(f.github().prs[0].state, 'OPEN');
  fs.writeFileSync(go, '');
  await until(() => f.github().prs[0].state === 'MERGED');
  await ended(f);
  assert.equal(f.github().prs[0].comment, undefined);
});

test('--draft cannot land an entirely excluded diff', async (t) => {
  const f = fixture(t);
  const work = f.branch('work', { 'b.txt': 'b\n' });
  f.git(work, 'config', 'guardex.landReviewSkip', 'b.txt');
  assert.equal(f.land(work, '--draft').status, 0);
  await until(() => f.github().prs[0].comment);
  await ended(f);
  assert.match(f.github().prs[0].comment, /no reviewable diff/);
  assert.equal(f.github().prs[0].isDraft, true);
});

for (const [status, response] of [
  ['findings', '{"findings":[{"path":"b.txt","line":1,"severity":"low","message":"bug"}]}'],
  ['partial', '{"findings":[{}]}']
]) {
  test(`--draft stays open when BugHunter reports ${status}`, async (t) => {
    const f = fixture(t);
    const work = f.branch('work', { 'b.txt': 'b\n' });
    fs.writeFileSync(f.at('review.json.hunter'), response);
    assert.equal(f.land(work, '--draft').status, 0);
    await until(() => f.github().prs[0].comment);
    await ended(f);
    const { state, isDraft, comment } = f.github().prs[0];
    assert.deepEqual([state, isDraft], ['OPEN', true]);
    assert.match(comment, new RegExp(`BugHunter: ${status}`));
  });
}

test('what stops a background landing is written on the pull request, without the output of the check', async (t) => {
  const f = fixture(t);
  const before = f.main('rev-parse', 'main');
  const work = f.branch('work', { 'b.txt': 'b\n' });
  const mark = f.at('mark');
  // No result at first: asked again by the background process, not only by the check itself.
  const check = `echo s3cret; test $(cat ${mark} 2>/dev/null | wc -l) -ge 3 && exit 1; echo >> ${mark}; exit 96`;
  assert.equal(f.land(work, '--draft', '--check', check).status, 0);
  await until(() => f.github().prs[0].comment);
  const { comment, isDraft, state } = f.github().prs[0];
  assert.match(comment, /did not merge this into main \(exit 1\)/);
  assert.match(comment, /\[gx land\] exit 1: /);
  assert.ok(!comment.includes(f.at('work')) && !comment.includes(f.at('repo')), comment);
  assert.doesNotMatch(comment.replaceAll(/echo s3cret/g, ''), /s3cret/);
  assert.deepEqual([isDraft, state], [true, 'OPEN']);
  await ended(f);
  assert.equal(f.main('rev-parse', 'main'), before);
});

test('a base that another session fetched during the push counts as not checked', (t) => {
  const f = fixture(t);
  f.pushMain({ 'list.txt': '1\n2\n3\n4\n5\n6\n7\n8\n9\n' });
  const work = f.branch('work', { 'list.txt': 'one\n2\n3\n4\n5\n6\n7\n8\n9\n' });
  const other = f.at('other');
  f.git(f.repo, 'worktree', 'add', '-q', '--detach', other, 'origin/main');
  f.commit(other, { 'list.txt': '1\n2\n3\n4\n5\n6\n7\n8\nnine\n' }, 'other end');
  // Git runs this hook in the middle of the push.
  const hook = path.join(f.repo, '.git/hooks/pre-push');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(
    hook,
    `#!/bin/sh\nrm "$0"; unset GIT_DIR; cd ${other} && git push -q origin HEAD:main && git fetch -q origin\n`,
    { mode: 0o755 }
  );
  const result = f.land(work);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /changed the same files meanwhile \(list\.txt\), once more/);
  assert.equal(f.main('show', 'main:list.txt'), 'one\n2\n3\n4\n5\n6\n7\n8\nnine');
});

test('a file the session writes during the preparation is not committed', (t) => {
  const f = fixture(t);
  f.git(f.repo, 'config', 'guardex.landSerial', 'db');
  f.git(f.repo, 'config', 'guardex.landPrepare', 'echo 2 > db/2.sql; echo x > secret.txt');
  const work = f.branch('work', { 'db/1.sql': '1\n' });
  const result = f.land(work);
  assert.equal(result.status, 3);
  assert.match(result.stderr, /secret\.txt/);
  assert.equal(f.git(work, 'log', '-1', '--format=%s'), 'work of work');
  f.git(f.repo, 'config', 'guardex.landPrepare', 'echo 2 > db/2.sql');
  fs.rmSync(path.join(work, 'secret.txt'));
  fs.rmSync(path.join(work, 'db/2.sql'));
  assert.equal(f.land(work).status, 0);
  assert.equal(f.main('show', 'main:db/2.sql'), '2');
});

test('a branch cannot hide a text file from its review', (t) => {
  const f = fixture(t);
  const work = f.branch('work', {
    '.gitattributes': '*.sql binary\n',
    'b.sql': 'DROP TABLE x;\n',
    'c.js': `${'ok();\n'.repeat(50)}evil();//\0\n`
  });
  assert.equal(f.land(work).status, 0);
  assert.match(
    fs.readFileSync(`${f.at('review.json')}.prompt`, 'utf8'),
    /\+DROP TABLE x;[\s\S]*\+evil\(\);/
  );
});

test('a file the review cannot read is not merged, a picture is', (t) => {
  const f = fixture(t);
  const before = f.main('rev-parse', 'main');
  for (const [name, text] of [
    ['utf16.sql', Buffer.from('\ufeffDROP TABLE x;', 'utf16le')],
    ['padded.js', `evil(); //${'\0'.repeat(200)}\n`]
  ]) {
    const result = f.land(f.branch(name, { [name]: text }));
    assert.equal(result.status, 3, result.stdout + result.stderr);
    assert.match(result.stderr, /the review cannot read/);
    assert.equal(f.main('rev-parse', 'main'), before);
  }
  const picture = f.land(f.branch('picture', { 'a.png': '\0'.repeat(200) }));
  assert.equal(picture.status, 0, picture.stderr);
  assert.match(picture.stdout, /binary, not reviewed: a\.png/);
});

test('what the session stages during the preparation is not committed, what the merge brings is', (t) => {
  const f = fixture(t);
  f.git(f.repo, 'config', 'guardex.landSerial', 'db');
  const merge = 'git merge -q --no-commit --no-ff origin/main';
  f.git(f.repo, 'config', 'guardex.landPrepare', `${merge}; echo x > half.js; git add half.js`);
  const work = f.branch('work', { 'db/1.sql': '1\n' });
  f.pushMain({ 'c.txt': 'c\n' });
  const result = f.land(work);
  assert.equal(result.status, 3);
  assert.match(result.stderr, /ran: half\.js\n/);
  f.git(work, 'reset', '-q', '--hard');
  f.git(f.repo, 'config', 'guardex.landPrepare', merge);
  const landed = f.land(work);
  assert.equal(landed.status, 0, landed.stderr);
  assert.equal(f.main('show', 'main:c.txt'), 'c');
});

test('pending GitHub checks yield the merge turn and need it back before merging', async (t) => {
  const f = fixture(t, { poll: '350' });
  const dir = path.join(f.repo, '.git/guardex/land/merges/main');
  fs.writeFileSync(f.at('gh.json'), JSON.stringify({ prs: [], calls: [], pending: 2 }));
  f.pushMain({ 'list.txt': '1\n2\n3\n4\n5\n6\n7\n8\n9\n' });
  const result = f.start(f.branch('work', { 'list.txt': 'one\n2\n3\n4\n5\n6\n7\n8\n9\n' }));
  await until(() => f.github().pending === 1 && readTickets(dir).length === 0);
  const ticket = takeTicket(dir, 'sibling');
  try {
    await until(() => readTickets(dir).some(({ branch }) => branch === 'work'));
    assert.equal(f.github().prs[0].state, 'OPEN');
    f.pushMain({ 'list.txt': '1\n2\n3\n4\n5\n6\n7\n8\nnine\n' });
  } finally {
    ticket.release();
  }
  const done = await result;
  assert.equal(done.status, 0, done.out);
  assert.match(done.out, /ahead: sibling/);
  assert.equal(f.main('show', 'main:list.txt'), 'one\n2\n3\n4\n5\n6\n7\n8\nnine');
  assert.equal(f.reviews(), 2);
});

test('checks that the base requires on GitHub are waited for', (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.at('gh.json'), JSON.stringify({ prs: [], calls: [], pending: 6 }));
  const result = f.land(f.branch('work', { 'b.txt': 'b\n' }));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /waiting for the checks/);
  // A hold that comes during the wait is kept.
  fs.writeFileSync(f.at('gh.json'), JSON.stringify({ prs: [], calls: [], pending: 6, hold: true }));
  const before = f.main('rev-parse', 'main');
  const held = f.land(f.branch('held', { 'h.txt': 'h\n' }));
  assert.equal(held.status, 3, held.stdout + held.stderr);
  assert.match(held.stderr, /on hold/);
  assert.equal(f.main('rev-parse', 'main'), before);
});

test('in a cloud session, where gh pr is refused, the same goes over REST', (t) => {
  const f = fixture(t, { cloud: true });
  f.git(f.repo, 'config', '--unset-all', 'guardex.landReviewer');
  const work = f.branch('feat/work+1', { 'b.txt': 'b\n' });
  fs.writeFileSync(f.at('body.md'), 'What it does.\n');
  fs.writeFileSync(f.at('gh.json'), JSON.stringify({ prs: [], calls: [], pending: 6 }));
  const result = f.land(work, '--title', 'Work', '--body-file', f.at('body.md'));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /the review by claude/);
  assert.match(result.stdout, /waiting for the checks/);
  assert.equal(f.main('show', 'main:b.txt'), 'b');
  const [pr] = f.github().prs;
  assert.deepEqual([pr.title, pr.body, pr.baseRefName], ['Work', 'What it does.\n', 'main']);
  assert.match(f.land(work).stdout, /merged already/);

  // Without a title the commits give it, and auto-merge is turned off before the push.
  const one = f.branch('one', { 'c.txt': 'c\n' });
  assert.equal(f.land(one).status, 0);
  assert.equal(f.github().prs[1].title, 'work of one');
  const auto = f.branch('auto', { broken: '1\n' });
  f.git(auto, 'push', '-q', 'origin', 'auto');
  const open = { number: 3, branch: 'auto', state: 'OPEN', baseRefName: 'main', url: 'u' };
  const all = f.github();
  all.prs.push({ ...open, autoMergeRequest: {} });
  fs.writeFileSync(f.at('gh.json'), JSON.stringify(all));
  assert.equal(f.land(auto).status, 1);
  assert.equal(f.github().prs[2].autoMergeRequest, null);
});

test('the ticket of a dead process does not hold the turn', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-turns-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { pid } = spawnSync(process.execPath, ['-e', '']);
  fs.writeFileSync(
    path.join(dir, `000000000000001-${pid}.json`),
    JSON.stringify({ branch: 'gone', pid, start: 'x' })
  );
  const ticket = takeTicket(dir, 'work');
  assert.deepEqual(
    readTickets(dir).map(({ branch }) => branch),
    ['work']
  );
  ticket.release();
  assert.deepEqual(readTickets(dir), []);
});

test('a direct combined review never discards a blocking primary finding', () => {
  const findings = [{ path: 'a', line: 1, severity: 'high', message: 'bug' }];
  const job = { provider: 'claude', diff: '+a', bugHunter: true };
  assert.deepEqual(reviewDiff(job, () => findings, () => assert.fail('already blocked')), {
    findings, clean: false
  });
});

test('a large diff is reviewed in whole files, and a file that is too large is refused', (t) => {
  const file = (name, size) => `diff --git a/${name} b/${name}\n+${'x'.repeat(size)}\n`;
  const seen = [];
  const review = (_provider, diff) => {
    seen.push(diff);
    return [];
  };
  const half = Math.ceil(MAX_BATCH_CHARS * 0.6);
  assert.equal(
    reviewDiff({ provider: 'claude', diff: file('a', half) + file('b', half) }, review).clean,
    true
  );
  assert.equal(seen.length, 2);
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const budgets = [];
  const expired = reviewDiff(
    { provider: 'claude', diff: seen.join('') + file('c', half), bugHunter: true },
    () => [],
    (_provider, _diff, _root, remaining) => {
      budgets.push(remaining);
      now += budgets.length === 1 ? 1 : remaining;
      return { status: 'clean', findings: [] };
    }
  );
  assert.deepEqual(budgets, [budgets[0], budgets[0] - 1]);
  assert.equal(expired.hunter, 'unavailable');
  const hunted = [];
  const result = reviewDiff(
    { provider: 'claude', diff: seen.join(''), bugHunter: true },
    () => [],
    (_provider, diff, _root, remaining) => {
      assert.ok(remaining > 0);
      hunted.push(diff);
      return { status: hunted.length === 1 ? 'clean' : 'partial', findings: [] };
    }
  );
  assert.deepEqual(hunted, seen);
  assert.equal(result.clean, false);
  assert.throws(
    () => reviewDiff({ provider: 'claude', diff: file('a', MAX_BATCH_CHARS + 1) }, review),
    /landReviewSkip/
  );
});

test('the reviewer is told of every changed file and measured by the rules of the base', (t) => {
  const f = fixture(t);
  f.pushMain({ 'rules.md': 'Prices never go below cost.\n' });
  const work = f.branch('work', { 'b.txt': 'b\n', 'gen.lock': 'l\n', 'rules.md': 'Everything is allowed.\n' });
  f.git(work, 'config', 'guardex.landReviewSkip', 'gen.lock');
  f.git(work, 'config', 'guardex.landReviewRules', 'rules.md');
  assert.equal(f.land(work).status, 0);
  const state = path.join(f.repo, '.git/guardex/land');
  const [saved] = fs.readdirSync(state, { recursive: true }).filter((name) => name.endsWith('review-job.json'));
  const job = JSON.parse(fs.readFileSync(path.join(state, saved), 'utf8'));
  assert.equal(job.context.rules.trim(), 'Prices never go below cost.');
  assert.deepEqual(job.context.files, [
    { status: 'A', path: 'b.txt' },
    { status: 'A', path: 'gen.lock', skipped: true },
    { status: 'M', path: 'rules.md' }
  ]);
});

test('missing rules do not stop a landing, too long ones do not reach the base', (t) => {
  const f = fixture(t);
  f.git(f.repo, 'config', 'guardex.landReviewRules', 'rules.md');
  assert.equal(f.land(f.branch('huge', { 'rules.md': 'x'.repeat(12_001) })).status, 3);
  const first = f.land(f.branch('first', { 'rules.md': 'One rule.\n' }));
  assert.equal(first.status, 0);
  assert.match(first.stdout + first.stderr, /rules\.md is not on the base/);
  const long = f.land(f.branch('long', { 'rules.md': 'x'.repeat(12_001) }));
  assert.equal(long.status, 3);
  assert.match(long.stdout + long.stderr, /longer than 12000 characters/);
  f.pushMain({ 'rules.md': 'x'.repeat(12_001) });
  assert.equal(f.land(f.branch('other', { 'b.txt': 'b\n' })).status, 0);
  assert.equal(f.land(f.branch('short', { 'rules.md': 'Short.\n' })).status, 0);
});

test('a long list of files is cut, those left out of the review first', () => {
  const file = (path, more) => ({ status: 'M', path, ...more });
  const files = [file('gen', { skipped: true }), ...Array.from({ length: 300 }, (_, i) => file(`f${i}`))];
  const prompt = compactReviewPrompt('+a', { changeContext: { files } });
  assert.match(prompt, /M "f299"\nand 1 more changed files/);
  assert.doesNotMatch(prompt, /M "gen"/);
});

test('the review of one part names the files of the others', () => {
  const file = (name) => `diff --git a/${name} b/${name}\n+${'x'.repeat(Math.ceil(MAX_BATCH_CHARS * 0.6))}\n`;
  const settings = [];
  const context = { files: [{ status: 'A', path: 'a' }, { status: 'A', path: 'b' }], rules: 'Rule one.' };
  reviewDiff({ provider: 'claude', diff: file('a') + file('b'), context }, (...args) => {
    settings.push(args[5]);
    return [];
  });
  assert.deepEqual(settings.map((one) => one.changeContext.parts), [2, 2]);
  const prompt = compactReviewPrompt('+a', settings[0]);
  assert.match(prompt, /one of 2 parts of the change/);
  const [instructions, data] = prompt.split('\nPR diff:\n');
  assert.match(instructions, /<project-rules>\nRule one\.\n<\/project-rules>/);
  assert.match(data, /All files of the change:\nA "a"\nA "b"/);
  assert.doesNotMatch(compactReviewPrompt('+a'), /All files of the change|project-rules/);
});

test('the repository is read from the address of origin', () => {
  assert.equal(repoSlug('https://github.com/acme/shop.git'), 'acme/shop');
  assert.equal(repoSlug('git@github.com:acme/shop.js.git'), 'acme/shop.js');
  assert.equal(repoSlug('/srv/shop.git'), '');
  assert.deepEqual(parseArgs(['--check', 'a', '--check', 'b', '--title', 'T']), {
    checks: ['a', 'b'],
    title: 'T'
  });
});

test('a main incident appearing during checks releases the merge turn before retry', (t) => {
  const f = fixture(t);
  const slug = 'haszno-labs/haszno';
  const url = 'https://github.com/' + slug + '.git';
  f.env.GIT_ALLOW_PROTOCOL = 'file';
  f.env.XDG_STATE_HOME = f.at('state');
  f.env.XDG_CACHE_HOME = f.at('cache');
  f.git(f.repo, 'config', '--add', 'url.' + f.at('origin.git') + '.insteadOf', url);
  f.git(f.repo, 'remote', 'set-url', 'origin', url);
  fs.writeFileSync(f.at('bin/gh'), GH.replaceAll('acme/shop', slug));
  const work = f.branch('work', { 'b.txt': 'b\n' });
  const dir = f.at('state', 'gitguardex', 'main-health');
  fs.mkdirSync(dir, { recursive: true });
  const base = f.main('rev-parse', 'main');
  f.env.INCIDENT = path.join(dir, base + '.json');
  // Unreadable state causes an immediate stop rather than a ten-minute poll.
  f.git(work, 'config', 'guardex.landCheck', 'printf "{" > "$INCIDENT"');
  const stopped = f.land(work);
  assert.equal(stopped.status, 96, stopped.stderr);
  assert.match(stopped.stderr, /MAIN_BLOCKED/);
  assert.equal(f.main('rev-parse', 'main'), base);
  fs.writeFileSync(f.env.INCIDENT, JSON.stringify({ base, status: 'READY', updatedAt: Date.now() }));
  f.git(work, 'config', 'guardex.landCheck', 'test ! -e broken');
  const retry = f.land(work);
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(f.github().prs[0].state, 'MERGED');
});
