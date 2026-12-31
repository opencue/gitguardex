'use strict';

// gx batch: takes several ready pull requests, checks them once together on top of the newest base, and
// merges them one after another. Only the tree of the whole batch is proven, so each merge has to bring
// the base to exactly the tree of the plan; when it does not, the rest stays out.
//
// The checks run in a fresh worktree: each one installs its own dependencies.
//
// Settings in the clone's git config, beside the ones of gx land (landCheck, landFocus, landSerial):
//   guardex.landStatus   the name of the status that every merged one gets (default gx/gate). The settings
//                        of gx merge-guard for the repository go first; when they name another gate, each
//                        pull request needs its green status already.
//   guardex.batchLabel   the label that says a pull request was reviewed (default gx-ready)
//   guardex.batchTries   how many further checks may look for a red one (default 4)

const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { GH_BIN } = require('../context');
const { resolveBaseBranch } = require('../git');
const { heavyInvocation, remoteOnly } = require('../heavy');
const { inOrder, refusal, search, stillTrue, verdict } = require('./batch-plan');
const { github } = require('./github');
const {
  focusedChecks,
  focusRules,
  foreignGate,
  mainHealth,
  repoSlug,
  retryLanding,
  statusOf
} = require('./index');
const { contextOf, objection, offerProof } = require('./proof');
const { readTickets, takeTicket } = require('./queue');

const USAGE = 'Usage: gx batch [--max 5] [--base main] [--only 12,15] [--dry-run] [--json]';
/** Exit codes, as gx land. */
const RED = 1;
const USAGE_ERROR = 2;
const NEEDS_WORK = 3;
const NO_RESULT = 96;
const SIGNALS = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
// The commits only combine what is on GitHub already, and git must do it the same way in every clone.
const PLAIN = [
  'core.hooksPath=/dev/null',
  'commit.gpgSign=false',
  'merge.ff=true',
  'rerere.enabled=false',
  'user.name=gx batch',
  'user.email=gx-batch@localhost'
].flatMap((setting) => ['-c', setting]);

// A hook or an outer git may name another repository: every git, gh and check here goes by its folder.
const INHERITED = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR'];

class Stop extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function parseArgs(args) {
  const options = { max: 5 };
  const numbers = (text) =>
    /^[1-9]\d*(,[1-9]\d*)*$/.test(text || '') ? text.split(',').map(Number) : [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (['--max', '--base', '--only'].includes(arg)) {
      index += 1;
      const value = args[index];
      if (arg === '--base') options.base = value?.startsWith('-') ? '' : value;
      else if (arg === '--only') options.only = numbers(value);
      else options.max = numbers(value).length === 1 ? Number(value) : 0;
      if (!options[arg.slice(2)] || options.only?.length === 0)
        throw new Stop(USAGE_ERROR, `${arg} needs a value\n${USAGE}`);
    } else throw new Stop(USAGE_ERROR, `Unknown option: ${arg}\n${USAGE}`);
  }
  return options;
}

function git(cwd, args, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure)
    throw new Error(
      `git ${args.find((arg) => /^[a-z-]+$/.test(arg) && arg !== '-c')} failed: ${(result.stderr || result.stdout).trim()}`
    );
  return { ok: result.status === 0, out: result.stdout.trimEnd() };
}

const lines = (text) => text.split('\n').filter(Boolean);
const configList = (root, key) =>
  lines(git(root, ['config', '--get-all', `guardex.${key}`], { allowFailure: true }).out);
const treeOf = (cwd, commit) => git(cwd, ['rev-parse', `${commit}^{tree}`]).out;
const names = (members) => members.map(({ number }) => `#${number}`).join(', ');

/** `gh api`, the one way that also a cloud session has. */
const ghApi = (root) => (args, input) => {
  const result = spawnSync(GH_BIN, ['api', ...args], {
    cwd: root,
    encoding: 'utf8',
    input,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
  });
  if (result.status !== 0)
    throw new Error(
      `gh api failed: ${String(result.stderr || result.error?.message || '').trim()}`
    );
  return result.stdout;
};

function pages(api, route) {
  const found = [];
  for (let page = 1; ; page += 1) {
    const some = JSON.parse(
      api([`${route}${route.includes('?') ? '&' : '?'}per_page=100&page=${page}`])
    );
    found.push(...some);
    if (some.length < 100) return found;
  }
}

/**
 * How one command runs. A clone that may run nothing itself (GUARDEX_HEAVY_LOCAL=0) starts only the
 * launcher of the base; the same rules as in gx land.
 */
function invocation(cwd, base, command) {
  if (!remoteOnly()) return { command: 'bash', args: ['-c', command] };
  const remote =
    /^(?:\.\/)?scripts\/remote-check\.sh((?: --(?:ready|db))*) (?:'([^']+)'|"([^"\\$`]+)")$/.exec(
      command
    );
  if (remote) {
    const helpers = git(cwd, ['ls-tree', '-rz', base, '--', 'scripts']).out;
    if (helpers !== git(cwd, ['ls-tree', '-rz', 'HEAD', '--', 'scripts']).out) {
      const runner = git(cwd, [
        'config',
        '--local',
        '--default',
        '',
        '--get',
        'guardex.landScriptsRunner'
      ]).out;
      if (runner !== 'fcc-worker')
        throw new Stop(
          NO_RESULT,
          'remote launcher helpers under scripts/ changed; use a configured external runner'
        );
      return {
        command: runner,
        args: ['test', '-d', cwd, '-s', git(cwd, ['rev-parse', 'HEAD']).out, command]
      };
    }
    const entries = helpers
      .split('\0')
      .filter(Boolean)
      .map((entry) => /^(\d+) blob (\w+)\t(.+)$/s.exec(entry));
    // Attributes of a branch can change a file at checkout: compare the bytes that would run.
    const trusted =
      entries.every((entry) => entry && /^100(644|755)$/.test(entry[1])) &&
      entries.some((entry) => entry[1] === '100755' && entry[3] === 'scripts/remote-check.sh') &&
      entries.every(
        (entry) => git(cwd, ['hash-object', '--no-filters', '--', entry[3]]).out === entry[2]
      );
    if (!trusted)
      throw new Stop(
        NO_RESULT,
        'scripts/remote-check.sh must be an unchanged executable from the base'
      );
    return {
      command: 'scripts/remote-check.sh',
      args: [...remote[1].split(' ').filter(Boolean), remote[2] ?? remote[3]]
    };
  }
  const cloud = /^fcc-worker test -d \. (?:'([^']+)'|"([^"\\$`]+)")$/.exec(command);
  if (cloud) return { command: 'fcc-worker', args: ['test', '-d', cwd, cloud[1] ?? cloud[2]] };
  return heavyInvocation('bash', ['-c', command]);
}

/** Everything that has to end or go away with this process, also when it is stopped. */
function lifetime() {
  const halt = new AbortController();
  const running = new Set();
  let code;
  const kill = (child, signal) => {
    try {
      if (process.platform === 'win32') child.kill(signal);
      else process.kill(-child.pid, signal);
    } catch {
      // It ended by itself.
    }
  };
  for (const [signal, exit] of Object.entries(SIGNALS))
    process.on(signal, () => {
      code ??= exit;
      halt.abort();
      for (const child of running) kill(child, 'SIGTERM');
      setTimeout(() => {
        for (const child of running) kill(child, 'SIGKILL');
      }, 5_000).unref();
    });
  /** Lets a signal in, and ends here when there was one. */
  const going = async () => {
    await sleep(0);
    if (code) throw new Stop(code, 'stopped');
  };
  return {
    going,
    /** The same between two waits of somebody else. */
    assertGoing() {
      if (code) throw new Stop(code, 'stopped');
    },
    async wait(ms) {
      await sleep(Number(process.env.GUARDEX_LAND_POLL_MS) || ms, undefined, {
        signal: halt.signal
      }).catch(() => {});
      await going();
    },
    /** Its own exit code; a signal or a failed start is no result. */
    execute: (call, cwd, log) =>
      new Promise((resolve) => {
        const file = fs.openSync(log, 'w');
        const env = call.queued ? { GUARDEX_HEAVY_LOCAL: '0', GUARDEX_HEAVY_LAND_CHECK: '1' } : {};
        const child = spawn(call.command, call.args, {
          cwd,
          env: { ...process.env, ...env },
          stdio: ['ignore', file, file],
          detached: process.platform !== 'win32'
        });
        running.add(child);
        const done = (exit) => {
          if (!running.delete(child)) return;
          if (code) kill(child, 'SIGKILL'); // what it started must not outlive the worktree
          fs.closeSync(file);
          resolve(exit ?? NO_RESULT);
        };
        child.on('error', (error) => {
          fs.appendFileSync(log, `${error.message}\n`);
          done(NO_RESULT);
        });
        child.on('close', done);
      })
  };
}

async function waitForTurn(dir, ticket, life, say) {
  let before = '';
  for (let free = 0; free < 2; ) {
    const ahead = readTickets(dir)
      .filter(({ name }) => name < ticket.name)
      .map(({ branch }) => branch)
      .join(', ');
    // A second look: an earlier ticket may be written a moment later than this one.
    free = ahead ? 0 : free + 1;
    if (ahead && ahead !== before) say(`waiting for the turn, ahead: ${ahead}`);
    before = ahead;
    if (free < 2) await life.wait(ahead ? 5_000 : 50);
  }
}

async function runBatch(options, result, say) {
  const top = git(process.cwd(), ['rev-parse', '--show-toplevel'], { allowFailure: true });
  if (!top.ok) throw new Stop(USAGE_ERROR, 'gx batch needs a git repository.');
  const root = top.out;
  const slug = repoSlug(
    git(root, ['config', '--get', 'remote.origin.url'], { allowFailure: true }).out
  );
  if (!slug) throw new Stop(USAGE_ERROR, 'origin is not a GitHub repository.');
  const checks = configList(root, 'landCheck');
  if (!checks.length)
    throw new Stop(
      USAGE_ERROR,
      'no check is set. Set one for this clone: git config --add guardex.landCheck "<command>"'
    );
  const serial = configList(root, 'landSerial');
  const label = configList(root, 'batchLabel').at(-1) || 'gx-ready';
  const tries = Number(configList(root, 'batchTries').at(-1) ?? 4);
  if (!Number.isSafeInteger(tries) || tries < 0)
    throw new Stop(USAGE_ERROR, 'guardex.batchTries must be a number');
  const { name, gate } = statusOf(root, slug);
  const context = contextOf(name);
  const focus = focusRules(root);
  const base = resolveBaseBranch(root, options.base);
  const baseRef = `refs/remotes/origin/${base}`;
  const api = ghApi(root);
  const hub = github(root, slug, true);
  const land = path.join(
    git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).out,
    'guardex',
    'land'
  );
  // The same name as in gx land: it is one turn for both.
  const key = encodeURIComponent(base);
  const merges = path.join(
    land,
    'merges',
    key.length <= 240 ? key : `%${crypto.createHash('sha256').update(base).digest('hex')}`
  );
  const fetchBase = () => git(root, ['fetch', '-q', 'origin', `+refs/heads/${base}:${baseRef}`]);
  const proofOf = (sha) => ({ slug, sha, context, gate });
  /** Gives the reason when another gate says no. */
  const prove = (sha, state, description) =>
    offerProof(api, { ...proofOf(sha), state, description: `gx batch: ${description}` });

  const life = lifetime();
  const branch = `gx-batch/${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const tickets = [];
  let temp;
  let pushed = false;
  try {
    if (!options.dryRun) {
      const runs = path.join(land, 'batch');
      tickets.push(takeTicket(runs, 'gx batch'));
      if (readTickets(runs).length > 1)
        throw new Stop(NO_RESULT, 'another gx batch runs in this clone');
    }
    const decided = (pr) => ({
      ...pr,
      reviewDecision: hub.list(pr.head.ref, 'open').find(({ number }) => number === pr.number)
        ?.reviewDecision
    });
    const leaveOut = (number, reason) => {
      result.leftOut.push({ number, reason });
      say(`left out #${number}: ${reason}`);
    };
    if (gate) say(foreignGate({ name, gate }));
    const rules = { base, label };
    let found = pages(api, `repos/${slug}/pulls?state=open`);
    if (options.only) {
      for (const number of options.only)
        if (!found.some((pr) => pr.number === number)) leaveOut(number, 'it is not open');
      found = found.filter(({ number }) => options.only.includes(number));
    } else
      found = found.filter(
        (pr) => pr.base.ref === base && pr.labels.some(({ name }) => name === label)
      );
    const ready = [];
    for (const pr of found) {
      // Asks for the reviews only where nothing else speaks against it: a fork has no branch here.
      const reason =
        refusal(pr, rules) || refusal(decided(pr), rules) || objection(api, proofOf(pr.head.sha));
      if (reason) {
        leaveOut(pr.number, reason);
        continue;
      }
      let labeledAt;
      try {
        labeledAt = pages(api, `repos/${slug}/issues/${pr.number}/events`)
          .filter((event) => event.event === 'labeled' && event.label?.name === label)
          .at(-1)?.created_at;
      } catch {
        // Unknown: then the number decides.
      }
      ready.push({
        number: pr.number,
        branch: pr.head.ref,
        head: pr.head.sha,
        url: pr.html_url,
        title: pr.title,
        labeledAt
      });
    }
    await life.going();

    fetchBase();
    // Only the repair itself may land on a broken base, and only alone.
    const health = mainHealth({
      ...{ slug, base, root, say, going: life.assertGoing },
      branch: ready.length === 1 ? ready[0].branch : 'gx batch'
    });
    if (!options.dryRun && ready.length) await health.waitUntilHealthy();
    const start = git(root, ['rev-parse', baseRef]).out;
    temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gx-batch-')));
    const tree = path.join(temp, 'checkout');
    git(root, [...PLAIN, 'worktree', 'add', '-q', '--detach', tree, start]);

    /** Squashes the members onto the start one after another; what does not fit is left out. */
    const build = async (members, max = members.length) => {
      git(tree, [...PLAIN, 'checkout', '-q', '-f', '--detach', start]);
      git(tree, ['clean', '-ffdxq']);
      const built = [];
      let serialBy;
      for (const member of members) {
        if (built.length === max) break;
        await life.going();
        const { number, head, title } = member;
        const fork = git(tree, ['merge-base', start, head], { allowFailure: true }).out;
        const touches =
          fork &&
          serial.length &&
          git(tree, ['diff', '--name-only', '--no-renames', fork, head, '--', ...serial]).out;
        if (!fork) {
          leaveOut(number, `it shares no history with ${base}`);
          continue;
        }
        if (touches && serialBy) {
          leaveOut(number, `it touches ${serial.join(', ')} like #${serialBy}; one per batch`);
          continue;
        }
        const merged = git(tree, [...PLAIN, 'merge', '-q', '--squash', head], {
          allowFailure: true
        });
        if (!merged.ok) {
          const files = git(tree, ['diff', '-z', '--name-only', '--diff-filter=U'])
            .out.split('\0')
            .filter(Boolean);
          if (!files.length) throw new Error(`git could not combine #${number}: ${merged.out}`);
          git(tree, ['reset', '-q', '--hard']);
          leaveOut(number, `it conflicts in ${files.join(', ')}`);
          continue;
        }
        if (git(tree, ['diff', '--cached', '--quiet'], { allowFailure: true }).ok) {
          leaveOut(number, 'it changes nothing here');
          continue;
        }
        git(tree, [...PLAIN, 'commit', '-q', '-m', `${title} (#${number})`]);
        if (touches) serialBy = number;
        built.push({ ...member, tree: treeOf(tree, 'HEAD') });
      }
      return built;
    };

    const fetched = [];
    for (const member of inOrder(ready)) {
      await life.going();
      git(tree, ['fetch', '-q', 'origin', `refs/heads/${member.branch}`]);
      if (git(tree, ['rev-parse', 'FETCH_HEAD']).out === member.head) fetched.push(member);
      else leaveOut(member.number, 'it was pushed to just now');
    }
    const first = await build(fetched, options.max);
    result.batch = first.map(({ number }) => number);
    if (!first.length) {
      if (result.leftOut.length)
        throw new Stop(NEEDS_WORK, 'nothing can land; see what was left out');
      say(`no open pull request to ${base} carries the label ${label}`);
      return;
    }
    say(
      `${options.dryRun ? 'would check' : 'checking'} together on ${base} ${start.slice(0, 12)}: ${names(first)}`
    );
    if (options.dryRun) return;

    const logs = path.join(land, 'batch-logs');
    fs.mkdirSync(logs, { recursive: true });
    const focused = new Set();
    const check = async (members) => {
      result.checkRuns += 1;
      // A remote runner takes the commit from GitHub.
      pushed = true;
      git(tree, [...PLAIN, 'push', '-q', '--force', 'origin', `HEAD:refs/heads/${branch}`]);
      const run = async (commands, prefix) => {
        const calls = commands.map((command) => invocation(tree, start, command));
        await life.going();
        const runs = commands.map((_, index) =>
          path.join(logs, `${prefix}-${result.checkRuns}-${index + 1}.log`)
        );
        const codes = await Promise.all(
          calls.map((call, index) => life.execute(call, tree, runs[index]))
        );
        await life.going();
        codes.forEach((code, index) =>
          say(`${code === 0 ? 'green' : `exit ${code} (${runs[index]})`}: ${commands[index]}`)
        );
        return codes;
      };
      // The start alone changes no path: it has to pass what the pull requests were asked for.
      const first = members.length
        ? focusedChecks({ root: tree, config: { focus } }, start, 'HEAD')
        : [...focused];
      for (const command of first) focused.add(command);
      const codes = await run(first, 'focus');
      if (codes.every((code) => code === 0))
        codes.push(
          ...(await run(
            checks.filter((command) => !first.includes(command)),
            'check'
          ))
        );
      const answer = verdict(codes);
      say(
        `check ${result.checkRuns}, ${names(members) || `${base} alone`}: ${answer === 'none' ? 'no result' : answer}`
      );
      if (answer === 'none' && members.length)
        throw new Stop(NO_RESULT, 'a check gave no result; nothing was merged');
      return answer;
    };

    let plan = { start: treeOf(root, start), members: [] };
    const looking = search(first, tries);
    let step = looking.next();
    for (let known = first; !step.done; known = undefined) {
      const members = known ?? (await build(step.value));
      // Without a new member it is the tree that is green already.
      const green = members.length === plan.members.length || (await check(members)) === 'green';
      if (green) plan = { ...plan, members };
      step = looking.next({ green, members });
    }
    const { red, unclear } = step.value;
    // Nothing was green on this start: before anybody is blamed, the start has to be green by itself.
    if (red.length && !plan.members.length) {
      const answer = await check(await build([]));
      if (answer !== 'green')
        throw new Stop(
          NO_RESULT,
          `${answer === 'none' ? 'the check of the base alone gave no result' : 'the base itself is red, or the checks do not run in a fresh worktree'}; nothing was written or merged`
        );
    }
    // Red right on the start, while others of the batch are green there: perhaps the start is red and one of
    // those repairs it. The start is asked after the merges, so that they do not wait for it.
    const alone = plan.members.length ? red.filter(({ on }) => !on.length) : [];
    let blamed = red.filter((one) => !alone.includes(one));
    const tell = (some) => {
      result.red.push(...some.map(({ members }) => members.map(({ number }) => number)));
      for (const { members } of some) say(`red: ${names(members)}`);
    };
    tell(blamed);
    result.unclear = [...unclear, ...alone.flatMap(({ members }) => members)].map(
      ({ number }) => number
    );
    if (unclear.length)
      say(`not checked any more after ${tries} further checks: ${names(unclear)}`);

    if (plan.members.length) {
      const turn = takeTicket(merges, 'gx batch');
      tickets.push(turn);
      await waitForTurn(merges, turn, life, say);
      await mergeAll();
      turn.release();
    }
    const itself = alone.length ? await check(await build([])) : '';
    if (itself === 'green') {
      blamed = red;
      result.unclear = unclear.map(({ number }) => number);
      tell(alone);
    }
    // Red on top of others is only true once these are in.
    const merged = new Set(result.merged.map(({ number }) => number));
    for (const { members, on } of blamed) {
      if (members.length > 1 || !on.every(({ number }) => merged.has(number))) continue;
      try {
        const kept = prove(
          members[0].head,
          'failure',
          on.length ? `red on top of ${names(on)}` : 'red'
        );
        if (kept) say(`${names(members)}: ${kept}`);
      } catch (error) {
        console.error(`[gx batch] ${names(members)} got no failure proof: ${error.message}`);
      }
    }
    const landed = `merged: ${names(result.merged) || 'none'}`;
    if (blamed.length)
      throw new Stop(
        RED,
        `red: ${blamed.map(({ members }) => names(members)).join('; ')}; ${landed}`
      );
    if (alone.length)
      throw new Stop(
        NO_RESULT,
        `${base} ${itself === 'none' ? 'gave no result' : 'was red'} by itself, so nobody is blamed: ${alone.map(({ members }) => names(members)).join('; ')}; ${landed}. Run gx batch again for the rest`
      );

    async function mergeAll() {
      const { members } = plan;
      const stop = (code, why) => {
        const rest = members.slice(result.merged.length);
        result.notMerged = rest.map(({ number }) => number);
        const error = new Stop(
          code,
          `${why}. Merged: ${names(result.merged) || 'none'}; not merged: ${names(rest) || 'none'}`
        );
        error.told = true;
        throw error;
      };
      const assertReady = (some) => {
        for (const { number, head } of some) {
          const pr = JSON.parse(api([`repos/${slug}/pulls/${number}`]));
          const reason =
            refusal(pr, { ...rules, head }) || refusal(decided(pr), { ...rules, head });
          if (reason) stop(NO_RESULT, `#${number}: ${reason}`);
        }
      };
      const assertBase = () => {
        fetchBase();
        if (!stillTrue(plan, result.merged.length, treeOf(root, baseRef)))
          stop(NO_RESULT, `${base} is not what was checked, it moved meanwhile`);
        try {
          if (result.merged.length < members.length) health.assertHealthy();
        } catch (error) {
          // Nothing is merged yet: once more from the start, as gx land does.
          if (!result.merged.length) error.told = true;
          throw error;
        }
      };
      // Without one of them the last tree is never reached: then it is better not to begin.
      assertBase();
      assertReady(members);
      for (const { number, head } of members) {
        const no = objection(api, proofOf(head));
        if (no) stop(NEEDS_WORK, `#${number}: ${no}`);
      }
      for (const member of members) {
        const { number, head, url } = member;
        let proven = false;
        try {
          await life.going();
          assertBase();
          assertReady([member]);
          proven = true;
          const no = prove(head, 'success', `checked together as ${names(members)}`);
          if (no) stop(NEEDS_WORK, `#${number}: ${no}`);
          let merge = { ok: false };
          // GitHub needs a moment for the proof, and another one to say that it merged.
          for (let asked = 0; ; asked += 1) {
            await life.going();
            if (!merge.ok) {
              if (asked) {
                assertBase();
                assertReady([member]);
              }
              merge = hub.merge(number, head);
            }
            let now;
            try {
              now = hub.view(number);
            } catch {
              now = {}; // no answer says nothing about the merge: ask again
            }
            if (now.state === 'MERGED') {
              proven = false;
              if (now.headRefOid !== head)
                stop(RED, `${url} was merged by somebody else with other commits`);
              result.merged.push({ number, url, commit: now.commit });
              say(`merged: ${url} as ${String(now.commit).slice(0, 12)}`);
              break;
            }
            if (now.state === 'CLOSED') stop(RED, `${url} was closed, not merged`);
            if (merge.ok && asked === 24)
              stop(NO_RESULT, `${url} is accepted but not merged yet; look at it on GitHub`);
            if (!merge.ok && asked === 3)
              stop(
                hub.checksRun(number) ? NO_RESULT : RED,
                `${url} is open, not merged: ${merge.err}`
              );
            await life.wait(5_000);
          }
          assertBase();
        } catch (error) {
          if (proven) {
            try {
              prove(head, 'pending', 'not merged');
            } catch (failure) {
              console.error(
                `[gx batch] #${number} still carries a success that is not true: ${failure.message}`
              );
            }
          }
          if (error.told) throw error;
          stop(error instanceof Stop ? error.code : NO_RESULT, error.message);
        }
      }
    }
  } catch (error) {
    if (!error.told) await life.going(); // a signal also ends the git or gh it interrupts
    throw error;
  } finally {
    const cleanup = [
      () =>
        temp &&
        fs.existsSync(path.join(temp, 'checkout')) &&
        git(root, ['worktree', 'remove', '--force', '--force', path.join(temp, 'checkout')]),
      () => temp && fs.rmSync(temp, { recursive: true, force: true }),
      () =>
        pushed && git(root, [...PLAIN, 'push', '-q', 'origin', '--delete', `refs/heads/${branch}`]),
      ...tickets.map((ticket) => () => ticket.release())
    ];
    for (const step of cleanup) {
      try {
        step();
      } catch (error) {
        console.error(`[gx batch] could not clean up ${branch}: ${error.message}`);
      }
    }
  }
}

async function batch(args) {
  const empty = () => ({
    batch: [],
    merged: [],
    notMerged: [],
    red: [],
    unclear: [],
    leftOut: [],
    checkRuns: 0
  });
  let result = empty();
  let options = {};
  // With --json only the result goes to stdout.
  const say = (text) => (options.json ? console.error : console.log)(`[gx batch] ${text}`);
  let code = 0;
  for (const name of INHERITED) delete process.env[name];
  try {
    options = parseArgs(args);
    await retryLanding(() => {
      result = empty();
      return runBatch(options, result, say);
    });
  } catch (error) {
    console.error(`[gx batch] ${error.message}`);
    // Git or GitHub did not answer: that says nothing about the pull requests.
    code = error instanceof Stop ? error.code : NO_RESULT;
  }
  if (options.json) console.log(JSON.stringify({ ...result, code }));
  process.exitCode = code;
}

module.exports = { batch, parseArgs };
