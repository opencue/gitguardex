'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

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
    env: { ...process.env, GUARDEX_HEAVY_MAX_JOBS: '4', ...env },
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
]
print(json.dumps([m.command_signature(c) for c in cases]))`);
  assert.deepEqual(out, ['tsc', 'vitest', 'pnpm typecheck', 'pnpm build', 'npm test',
    'npm lint', 'pnpm tsc', 'pnpm', 'yarn', 'node']);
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
  assert.equal(fs.readdirSync(dir).some((f) => f.endsWith('.tmp')), false);
});

test('a job whose learned peak does not fit is not admitted, a small one is', { skip: !linux }, (t) => {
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
});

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
  const off = py(`
d = ${JSON.stringify(dir)}
print(json.dumps({'rec': m.record_peak(d, 'x', 5),
                  'est': m.policy(64 * ${GIB}, 60 * ${GIB}, 0, 'tsc', d)['estimatedJobBytes']}))`,
  { GUARDEX_HEAVY_LEARN: '0' });
  assert.equal(off.rec, false);
  assert.equal(off.est, 2 * GIB);
  const on = py(`print(json.dumps(m.policy(64 * ${GIB}, 60 * ${GIB}, 0, 'tsc', ${JSON.stringify(dir)})['estimatedJobBytes']))`);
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
