'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Not the queue settings or the processor load of the machine the tests run on.
process.env.XDG_CONFIG_HOME = '/nonexistent';
process.env.GUARDEX_HEAVY_CPU_PRESSURE = '0';

const runner = path.join(__dirname, '..', 'package/gitguardex/src/heavy/run.py');
const linux = process.platform === 'linux' && spawnSync('python3', ['--version']).status === 0;
const GIB = 1024 ** 3;

// Run a python snippet with `m` bound to the run.py module; it prints JSON.
function py(body, env = {}) {
  const code = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('heavy_run', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
${body}
`;
  const result = spawnSync('python3', ['-c', code, runner], {
    encoding: 'utf8',
    env: { ...process.env, GUARDEX_HEAVY_MAX_JOBS: '4', ...env }
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-peaks-'));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('command signature is coarse and path free', { skip: !linux }, () => {
  const out = py(`
cases = [
  ['tsc', '--noEmit'], ['/usr/bin/vitest', 'run'], ['pnpm', 'typecheck'],
  ['pnpm', '--filter', 'web', 'build'], ['npm', 'test'], ['npm', 'run', 'lint'],
  ['pnpm', 'exec', 'tsc'], ['pnpm', './secret/path'], ['yarn'], ['node', 'a.js'],
  ['pnpm', '-w', 'build'], ['node', '--test'], ['node', '-e', 'x'], ['python3', '-m', 'pytest'],
  ['python3', '/srv/tools/gen.py'], ['node'], ['node', '-r', 'dotenv/config', 'build.js'], ['python3', '-W', 'error', 'gen.py'],
  ['cargo', 'build', '--release'], ['cargo', '--locked', 'fmt'], ['go'],
  ['make', '-C', 'web', 'build'], ['make', '-j', '4', 'test'], ['make', '-j4', 'lint'], ['mvn', '-pl', 'mod', 'install'],
]
print(json.dumps([m.command_signature(c) for c in cases]))`);
  assert.deepEqual(out, [
    'tsc',
    'vitest',
    'pnpm typecheck',
    'pnpm build',
    'npm test',
    'npm lint',
    'pnpm tsc',
    'pnpm',
    'yarn',
    'node a.js',
    'pnpm build',
    'node --test',
    null,
    'python3 -m pytest',
    'python3 gen.py',
    null,
    'node build.js',
    'python3 gen.py',
    'cargo build',
    'cargo fmt',
    'go',
    'make build',
    'make test',
    'make lint',
    'mvn install'
  ]);
});

test('recording keeps the last 8 peaks and caps the table', { skip: !linux }, (t) => {
  const dir = tmpDir(t);
  const keep = py(`
d = ${JSON.stringify(dir)}
for i in range(1, 13):
    assert m.record_peak(d, 'vitest', i * 1000)
print(json.dumps(m.load_peaks(d)['vitest']))`);
  assert.deepEqual(keep, [5000, 6000, 7000, 8000, 9000, 10000, 11000, 12000]);

  const out = py(`
d = ${JSON.stringify(dir)}
for i in range(205):
    m.record_peak(d, f'job{i}', 5)
table = m.load_peaks(d)
print(json.dumps({'size': len(table), 'vitest': 'vitest' in table,
                  'job4': 'job4' in table, 'job5': 'job5' in table, 'job204': 'job204' in table}))`);
  // LRU: the oldest signatures (vitest, job0..job3) were evicted.
  assert.equal(out.size, 200);
  assert.equal(out.vitest, false);
  assert.equal(out.job4, false);
  assert.equal(out.job5, true);
  assert.equal(out.job204, true);
  assert.equal(
    fs.readdirSync(dir).some((f) => f.endsWith('.tmp')),
    false
  );
});

test(
  'a job whose learned peak does not fit is not admitted, a small one is',
  { skip: !linux },
  (t) => {
    const dir = tmpDir(t);
    const out = py(`
d = ${JSON.stringify(dir)}
m.record_peak(d, 'tsc', 4 * ${GIB})
m.record_peak(d, 'echo', 600 * 1024 * 1024)
m.cpu_count = lambda: 16
m.guard_reserve = lambda total: 0
total = 64 * ${GIB}
avail = 8 * ${GIB} + 3 * ${GIB}
res = {s: m.policy(total, avail, 0, s, d) for s in ('tsc', 'echo', 'other')}
print(json.dumps({s: [p['estimatedJobBytes'], p['admissibleJobs']] for s, p in res.items()}))`);
    // reserve = total/8 = 8 GiB, so 3 GiB is spare.
    assert.deepEqual(out.tsc, [4 * GIB, 0]);
    assert.equal(out.echo[0], 600 * 1024 * 1024);
    assert.ok(out.echo[1] >= 1);
    assert.deepEqual(out.other, [2 * GIB, 1]);
  }
);

test('corrupt peaks file falls back to defaults', { skip: !linux }, (t) => {
  const dir = tmpDir(t);
  for (const body of ['not json', '[1,2]', '{"tsc": "x"}', '{"tsc": [-1, true]}']) {
    fs.writeFileSync(path.join(dir, 'peaks.json'), body);
    const out = py(`
d = ${JSON.stringify(dir)}
m.cpu_count = lambda: 16
p = m.policy(64 * ${GIB}, 60 * ${GIB}, 0, 'tsc', d)
print(json.dumps({'est': p['estimatedJobBytes'], 'n': len(m.load_peaks(d))}))`);
    assert.equal(out.est, 2 * GIB, body);
    assert.equal(out.n, 0, body);
  }
});

test('GUARDEX_HEAVY_LEARN=0 disables recording and use', { skip: !linux }, (t) => {
  const dir = tmpDir(t);
  py(`m.record_peak(${JSON.stringify(dir)}, 'tsc', 4 * ${GIB}); print('null')`);
  const off = py(
    `
d = ${JSON.stringify(dir)}
print(json.dumps({'rec': m.record_peak(d, 'x', 5),
                  'est': m.policy(64 * ${GIB}, 60 * ${GIB}, 0, 'tsc', d)['estimatedJobBytes']}))`,
    { GUARDEX_HEAVY_LEARN: '0' }
  );
  assert.equal(off.rec, false);
  assert.equal(off.est, 2 * GIB);
  const on = py(
    `print(json.dumps(m.policy(64 * ${GIB}, 60 * ${GIB}, 0, 'tsc', ${JSON.stringify(dir)})['estimatedJobBytes']))`
  );
  assert.equal(on, 4 * GIB);
});

test('snapshot exposes the learned table size', { skip: !linux }, (t) => {
  const dir = tmpDir(t);
  const out = py(`
d = ${JSON.stringify(dir)}
m.record_peak(d, 'tsc', 1 << 30); m.record_peak(d, 'vitest', 1 << 30)
m.queue_dir = lambda: __import__('pathlib').Path(d)
print(json.dumps(m.snapshot(0)['learnedSignatures']))`);
  assert.equal(out, 2);
});

test(
  'wait-timeout message counts active jobs at the default estimate, only the new job at the learned one',
  { skip: !linux },
  (t) => {
    const dir = tmpDir(t);
    const code = `
import importlib.util, sys, contextlib, pathlib
spec = importlib.util.spec_from_file_location('heavy_run', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
d = ${JSON.stringify(dir)}
m.record_peak(d, 'tsc', 4 * ${GIB})
m.repo_key = lambda start=None: None
m.cpu_count = lambda: 16
m.guard_reserve = lambda total: 0
m.require_scope = lambda: False
m.queue_dir = lambda: pathlib.Path(d)
m.check_directory = lambda *a, **k: True
m.admit = lambda *a, **k: None
@contextlib.contextmanager
def slots(directory):
    yield [(None, True), (None, True)]  # two running jobs without notes
m.inspect_slots = slots
total, avail = 64 * ${GIB}, 12 * ${GIB}
m.snapshot = lambda active: {**m.policy(total, avail, 2), 'availableBytes': avail}
sys.exit(m.run(['tsc']))
`;
    const result = spawnSync('python3', ['-c', code, runner], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GUARDEX_HEAVY_MAX_JOBS: '4',
        GUARDEX_HEAVY_ACTIVE: '0',
        GUARDEX_HEAVY_QUEUE: '1',
        GUARDEX_HEAVY_WAIT_SECONDS: '0'
      }
    });
    assert.equal(result.status, 75, result.stderr);
    // reserve 8 GiB + 2 active x 2 GiB default + 4 GiB learned - 12 GiB available = 4 GiB (not 8).
    assert.match(result.stderr, /2\/4 slots occupied; needs 4\.0 GiB more available RAM/);
  }
);

test(
  'measure path propagates the exit code, maps signals to 128+n and records the working-set peak, not memory.peak',
  { skip: !linux },
  (t) => {
    const dir = tmpDir(t);
    const out = py(`
import pathlib
d = ${JSON.stringify(dir)}
m.in_heavy_scope = lambda: True
m.read_scope_peak = lambda: 999999999  # page cache included: must not be recorded
m.read_scope_working = lambda: 123456789
m.repo_key = lambda start=None: None
m.LEARN_MIN_SAMPLES = 0  # the stub jobs finish at once
m.queue_dir = lambda: pathlib.Path(d)
(pathlib.Path(d) / 'job.py').write_text('import os, signal, sys\\nif sys.argv[1] == \\'kill\\': os.kill(os.getpid(), signal.SIGKILL)\\nraise SystemExit(0 if sys.argv[1] == \\'ok\\' else 3)\\n')
codes = [
  m.execute(['python3', str(pathlib.Path(d) / 'job.py'), 'exit'], None, measure=True),
  m.execute(['python3', str(pathlib.Path(d) / 'job.py'), 'kill'], None, measure=True),
  m.execute(['python3', str(pathlib.Path(d) / 'job.py'), 'ok'], None, measure=True),
]
print(json.dumps({'codes': codes, 'peaks': m.load_peaks(d)}))`);
    assert.deepEqual(out.codes, [3, 137, 0]);
    // Failed and killed runs teach nothing; only the complete run is recorded.
    assert.deepEqual(out.peaks['python3 job.py'], [123456789]);
  }
);

test('read_scope_working counts anon + kernel, never page cache', { skip: !linux }, (t) => {
  const dir = tmpDir(t);
  const out = py(`
import pathlib
g = pathlib.Path(${JSON.stringify(dir)})
(g / 'memory.stat').write_text('anon 1000\\nfile 900000\\nkernel 24\\nshmem 100\\nactive_file 5\\n')
m.current_group = lambda: g
first = m.read_scope_working()
(g / 'memory.stat').write_text('file 900000\\n')
print(json.dumps({'first': first, 'noanon': m.read_scope_working()}))`);
  assert.deepEqual(out, { first: 1124, noanon: null });
});

test('wrappers (bash -c, env, timeout, …) never get a learned signature', () => {
  const out = py(`print(json.dumps([m.command_signature(c) for c in [
  ['bash', '-c', 'pnpm build'], ['sh', '-c', 'x'], ['env', 'FOO=1', 'tsc'], ['timeout', '60', 'vitest'],
  ['/usr/bin/nice', 'make'], ['tsc', '-b']]]))`);
  assert.deepEqual(out, [null, null, null, null, null, 'tsc']);
});

test('learned peaks are scoped to the repository', (t) => {
  const dir = tmpDir(t);
  const out = py(`
import pathlib
root = pathlib.Path(${JSON.stringify(dir)})
for name in ('a', 'b'):
    (root / name / '.git').mkdir(parents=True)
(root / 'a' / 'pkg').mkdir()
ka, kpkg, kb = m.repo_key(root / 'a'), m.repo_key(root / 'a' / 'pkg'), m.repo_key(root / 'b')
print(json.dumps({'same': ka == kpkg, 'differ': ka != kb, 'len': len(ka), 'nopath': ${JSON.stringify(dir)} not in ka}))`);
  assert.deepEqual(out, { same: true, differ: true, len: 8, nopath: true });
  const key = py(`m.repo_key = lambda start=None: 'abcd1234'
print(json.dumps([m.job_key(['pnpm', 'test']), m.job_key(['bash', '-c', 'x'])]))`);
  assert.deepEqual(key, ['abcd1234:pnpm test', null]);
});

test('linked worktrees of one repository share a learned-peak key', (t) => {
  const dir = tmpDir(t);
  const out = py(`
import pathlib
root = pathlib.Path(${JSON.stringify(dir)})
main = root / 'main'; (main / '.git' / 'worktrees' / 'w1').mkdir(parents=True)
(main / '.git' / 'worktrees' / 'w1' / 'commondir').write_text('../..\\n')
wt = root / 'w1'; wt.mkdir()
(wt / '.git').write_text('gitdir: ' + str(main / '.git' / 'worktrees' / 'w1') + '\\n')
print(json.dumps(m.repo_key(main) == m.repo_key(wt)))`);
  assert.equal(out, true);
});

test('with nothing queued a big learned peak does not block a job the default would admit', (t) => {
  const dir = tmpDir(t);
  const out = py(`
d = ${JSON.stringify(dir)}
m.record_peak(d, 'big', 4 * ${GIB})
plan = {'availableBytes': 11 * ${GIB}, 'reserveBytes': 8 * ${GIB}, 'activeJobs': 0, 'maxJobs': 4,
        'memoryHighBytes': 4 * ${GIB}, 'estimatedJobBytes': 2 * ${GIB}, 'defaultJobBytes': 2 * ${GIB}}
idle = m.refine(plan, d, 'big')
busy = m.refine({**plan, 'availableBytes': 13 * ${GIB}, 'activeJobs': 1}, d, 'big')
print(json.dumps([idle['admissibleJobs'], idle['estimatedJobBytes'], busy['admissibleJobs']]))`);
  assert.deepEqual(out, [1, 4 * 1024 ** 3, 0]);
});

test('a run too short to sample is not learned', (t) => {
  const dir = tmpDir(t);
  const out = py(`
import pathlib
d = ${JSON.stringify(dir)}
m.in_heavy_scope = lambda: True
m.read_scope_working = lambda: 123456789
m.repo_key = lambda start=None: None
m.queue_dir = lambda: pathlib.Path(d)
code = m.execute(['python3', '-c', 'pass'], None, measure=True)
(pathlib.Path(d) / 'quick.py').write_text('pass\\n')
code2 = m.execute(['python3', str(pathlib.Path(d) / 'quick.py')], None, measure=True)
print(json.dumps({'codes': [code, code2], 'peaks': m.load_peaks(d)}))`);
  assert.deepEqual(out, { codes: [0, 0], peaks: {} });
});

test('record_peak never writes through a planted symlink', (t) => {
  const dir = tmpDir(t);
  const victim = path.join(dir, 'victim.txt');
  fs.writeFileSync(victim, 'keep');
  const out = py(`
import os, pathlib
d = pathlib.Path(${JSON.stringify(dir)})
os.symlink(${JSON.stringify(victim)}, d / f'peaks.json.{os.getpid()}.tmp')
print(json.dumps(m.record_peak(d, 'tsc', 5)))`);
  assert.equal(out, true);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
});
