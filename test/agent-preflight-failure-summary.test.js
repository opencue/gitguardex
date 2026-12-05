const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('quiet preflight names failing TAP tests even when the tail omits them', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-preflight-summary-'));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  assert.equal(spawnSync('git', ['init', '-q'], { cwd }).status, 0);
  fs.writeFileSync(
    path.join(cwd, 'package.json'),
    JSON.stringify({ scripts: { test: 'node fixture.cjs' } })
  );
  fs.writeFileSync(path.join(cwd, 'package-lock.json'), '{}');
  const eventFile = path.join(cwd, 'finish.jsonl');
  fs.writeFileSync(eventFile, '');
  fs.writeFileSync(
    path.join(cwd, 'fixture.cjs'),
    `
if (process.env.GUARDEX_FINISH_EVENT_FILE) throw new Error('finish journal leaked into tests');
console.log('not ok 2 - not a test result before the TAP stream');
console.log('log: Bail out! this text is not part of a TAP stream');
console.log('Bail out! startup output');
console.log('TAP version 13');
console.log('not ok 0 - a dependent test canceled by its parent');
console.log('  ---');
console.log('  failureType: "cancelledByParent"');
console.log('  ...');
console.log('not ok 1 - installs the Abide hook \\\\# TODO in the test name');
console.log('  ---');
console.log('  actual: |');
console.log('    Bail out! this is assertion output');
console.log('    not ok 1 - this is assertion output');
console.log('  ...');
console.log('# Subtest: downloads the pinned version');
console.log('    1..1');
console.log('    # Subtest: setup suite');
console.log('        not ok 1 - finds no host package');
console.log('        ok 2 - a passing sibling');
console.log('          ---');
console.log('          failureType: "cancelledByParent"');
console.log('          ...');
console.log('    not ok 1 - setup suite');
console.log('      ---');
console.log('        "failureType": "subtestsFailed"');
console.log('      ...');
console.log('    not ok 2 - nested postamble outside the declared test plan');
console.log('not ok 2 - downloads the pinned version');
console.log('not ok 3');
console.log('not ok 9 - known failure # TODO optional');
console.log('    not ok 1 - expected child failure');
console.log('not ok 10 - known suite failure # TODO optional');
console.log('    Bail out! runner stopped');
console.log('not ok 14 - output after the bailout');
console.log('not ok 1 - failure in a new headerless stream');
console.log('1..1');
console.log('TAP version 14');
console.log('not ok ' + '🪲'.repeat(100));
console.log('not ok 11 fails without a hyphen\\r');
console.log('# Subtest: a suite with a hook failure');
console.log('    not ok 1 - child of the hook failure');
console.log('not ok 12 - a suite with a hook failure');
console.log('  ---');
console.log('  failureType: "hookFailed"');
console.log('  ...');
console.log('# Subtest: a suite with a generic error');
console.log('    not ok 1 - child of the generic suite error');
console.log('not ok 13 - a suite with a generic error');
console.log('  ---');
console.log('  failureType: "subtestsFailed during teardown"');
console.log('  ...');
console.log('TAP version 13');
console.log('1..1');
console.log('ok 1 - the only planned test');
console.log('not ok 2 - postamble outside the declared test plan');
for (let i = 3; i <= 85; i++) console.log('ok ' + i + ' - fixture filler ' + i);
console.log('Bail out! after the completed plan');
console.log('1..0');
console.log('not ok 1 - failure before the trailing plan');
console.log('ok 2 - passing sibling before the trailing plan');
console.log('1..2');
for (let i = 0; i < 5; i++) console.log('runner teardown output');
process.exitCode = 1;
`
  );
  const script = path.resolve(
    __dirname,
    '../package/gitguardex/templates/scripts/agent-preflight.sh'
  );
  const run = () =>
    spawnSync('bash', [script], {
      cwd,
      encoding: 'utf8',
      timeout: 60000,
      env: {
        ...process.env,
        GUARDEX_PREFLIGHT_VERBOSE: '0',
        GUARDEX_PREFLIGHT_FAIL_TAIL: '4',
        GUARDEX_FINISH_EVENT_FILE: eventFile,
        GUARDEX_FINISH_RUN_ID: 'fixture-run'
      }
    });
  const result = run();
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  const detail =
    'Failed tests: installs the Abide hook # TODO in the test name; finds no host package; downloads the pinned version; TAP test #3 (+9 more)';
  assert.ok(result.stderr.split('\n').includes('[agent-preflight] ' + detail), result.stderr);
  assert.doesNotMatch(result.stderr, /fixture filler 3\b/);
  const event = JSON.parse(fs.readFileSync(eventFile, 'utf8'));
  assert.equal(event.schemaVersion, 1);
  assert.equal(event.runId, 'fixture-run');
  assert.equal(event.stage, 'preflight');
  assert.equal(event.state, 'failed');
  assert.equal(event.kind, 'preflight-test-summary');
  assert.equal(event.detail, detail);
  assert.deepEqual(event.failedTests, [
    'installs the Abide hook # TODO in the test name',
    'finds no host package',
    'downloads the pinned version',
    'TAP test #3'
  ]);
  assert.equal(event.omitted, 9);

  fs.writeFileSync(eventFile, '');
  fs.writeFileSync(
    path.join(cwd, 'fixture.cjs'),
    `
console.log('1..1');
console.log('ok 1 - completes the first stream');
console.log('# Subtest: a second stream');
console.log('    not ok 1 - nested failure in the second stream');
console.log('    1..1');
console.log('not ok 1 - a second stream');
console.log('  ---');
console.log('  failureType: "subtestsFailed"');
console.log('  ...');
console.log('1..1');
console.log('not ok - headerless failure before bailout');
console.log('Bail out! stopped before the plan');
console.log('# Subtest: an interrupted headerless stream');
console.log('    not ok 1 - child failure before bailout');
console.log('    Bail out! stopped before the parent result');
console.log('1..1');
console.log('ok 1 - completes another leading plan');
console.log('Bail out! stopped after the planned result');
console.log('    not ok 1 - stray indented output after bailout');
console.log('not ok - unnumbered failure in a headerless stream');
console.log('1..1');
process.exitCode = 1;
`
  );
  const interrupted = run();
  assert.ifError(interrupted.error);
  assert.equal(interrupted.status, 1, interrupted.stderr);
  assert.match(
    interrupted.stderr,
    /^\[agent-preflight\] Failed tests: .*; child failure before bailout;/m
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(eventFile, 'utf8')).failedTests, [
    'nested failure in the second stream',
    'headerless failure before bailout',
    'child failure before bailout',
    'unnumbered failure in a headerless stream'
  ]);

  for (const [output, failedTests] of [
    [
      'TAP version 13\nnot ok 1 - real failure\n    not ok 1 - unowned log\nBail out! stopped',
      ['real failure']
    ],
    [
      '1..1\nok 1 - first stream\nnot ok - second stream\nBail out! before its plan',
      ['second stream']
    ],
    [
      '1..1\nok 1 - first stream\nnot ok 1 - second stream\nok 2 - sibling\n1..2',
      ['second stream']
    ],
    [
      'not ok 1 - first stream\n1..1\n# Subtest: second stream\n    not ok 1 - child failure\n' +
        'not ok 1 - second stream',
      ['first stream', 'child failure', 'second stream']
    ],
    ['not ok 1 - incomplete stream\n1..2', ['incomplete stream']],
    [
      'TAP version 13\nnot ok 3 - startup log\n1..2\n' +
        'not ok 1 - first planned failure\nnot ok 2 - second planned failure',
      ['first planned failure', 'second planned failure']
    ],
    [
      '1..1\nok 1 - first stream\n# Subtest: second stream\nnot ok 1 - second stream\n1..2',
      ['second stream']
    ],
    [
      'not ok 1 - first failure\nnot ok 1 - duplicate\nnot ok 3 - out of range\n' +
        'not ok - second failure\n1..2',
      ['first failure', 'second failure']
    ],
    [
      '1..1\nok 1 - completed stream\nnot ok 1 - new failure\n' +
        'not ok 3 - out of range\nok 2 - sibling\n1..2',
      ['new failure']
    ],
    [
      'TAP version 13\nnot ok 1 - line\u2028separator\nok 2 - passing sibling\n' +
        'not ok 3 - paragraph\u2029separator\n1..3',
      ['line separator', 'paragraph separator']
    ],
    ['not ok 1 - real failure\n1..1\nnot ok 1 - teardown reported an error', ['real failure']],
    [
      'not ok 1 - first failure\n1..1\nnot ok 1 - second failure\n1..1',
      ['first failure', 'second failure']
    ],
    ['not ok 1 - failure before a trailing plan\n1..1', ['failure before a trailing plan']],
    ['not ok - incomplete unnumbered stream\n1..2', ['incomplete unnumbered stream']],
    ...['', '\nTAP version 13\n1..1\nok 1 - next stream'].map((suffix) => [
      '# Subtest: headerless failure\nnot ok 1 - headerless failure' + suffix,
      ['headerless failure']
    ]),
    ...['', '\nTAP version 13\n1..1\nnot ok 1 - next stream'].map((suffix) => [
      'not ok 1 - interrupted failure\nok 2 - passing sibling' + suffix,
      suffix ? ['interrupted failure', 'next stream'] : ['interrupted failure']
    ]),
    [
      'ok 1 - completed stream\n1..1\nnot ok 1 - teardown output\nok 2 - more output\n' +
        'TAP version 13\n1..1\nnot ok 1 - next stream',
      ['next stream']
    ],
    ...['', '\nBail out! stopped', '\nTAP version 13\n1..1\nok 1 - next stream'].map((suffix) => [
      'TAP version 13\n    not ok 1 - unowned log\n# Subtest: real failure\n' +
        'not ok 1 - real failure' +
        suffix,
      ['real failure']
    ]),
    ['# Subtest: interrupted suite\n    not ok 1 - child failure\n    1..1', ['child failure']],
    ...[false, true].map((leading) => [
      'TAP version 13\nok 1 - passing sibling\n# Subtest: outer\n' +
        (leading ? '    1..1\n' : '') +
        '    # Subtest: inner\n        not ok 1 - interrupted child\n' +
        (leading ? '' : '    1..1\n') +
        '1..2',
      ['interrupted child']
    ]),
    [
      'TAP version 13\n# Subtest: interrupted suite\n    not ok 1 - child failure\n    1..1\n1..1',
      ['child failure']
    ],
    [
      'TAP version 13\n# Subtest: interrupted suite\n    not ok 1 - child failure',
      ['child failure']
    ],
    [
      '# Subtest: passing suite\nok 1 - passing suite\n# Subtest: interrupted suite\n' +
        '    not ok 1 - child failure\n    1..1\n1..2',
      ['child failure']
    ],
    [
      '# Subtest: interrupted suite\n    not ok 1 - child failure\n    1..1\n# Subtest: next suite',
      ['child failure']
    ],
    [
      '# Subtest: interrupted suite\n    not ok 1 - child failure\n# Subtest: next suite\n1..1',
      ['child failure']
    ],
    [
      'TAP version 13\n# Subtest: outer\n    # Subtest: interrupted suite\n' +
        '        not ok 1 - first failure\n        not ok 2 - second failure\n        1..2\n' +
        '    # Subtest: next suite\n    1..1',
      ['first failure', 'second failure']
    ],
    ...[1, 2].map((size) => [
      'TAP version 13\n# Subtest: outer\n    # Subtest: interrupted suite\n' +
        '        not ok 1 - interrupted failure\n    # Subtest: sibling\n' +
        '    not ok 1 - sibling failure\n' +
        `    1..${size}\nnot ok 1 - outer\n  ---\n  failureType: subtestsFailed\n  ...\n1..1`,
      size === 2 ? ['interrupted failure', 'sibling failure'] : ['sibling failure']
    ]),
    [
      'TAP version 13\n# Subtest: outer\n    # Subtest: interrupted suite\n' +
        '        not ok 1 - child failure\n        1..1\n    1..1\n' +
        'not ok 1 - outer\n  ---\n  failureType: subtestsFailed\n  ...\n1..1',
      ['child failure']
    ],
    ...[1, 3].map((number) => [
      'TAP version 13\nok 1 - first suite\n# Subtest: interrupted suite\n' +
        '    not ok 1 - first failure\n    not ok 2 - second failure\n    1..2\n' +
        '# Subtest: rejected suite\n    not ok 1 - stray child\n' +
        `not ok ${number} - rejected suite\n1..2`,
      ['first failure', 'second failure']
    ]),
    ...[1, 2].map((size) => [
      'TAP version 13\nnot ok 1 - real failure\n# Subtest: abandoned suite\n' +
        '    not ok 1 - interrupted failure\n    1..1\n# Subtest: rejected suite\n' +
        `not ok 3 - rejected suite\n1..${size}`,
      size === 1 ? ['real failure'] : ['real failure', 'interrupted failure']
    ]),
    ...[2, 3].map((size) => [
      'TAP version 13\nnot ok 1 - real failure\n# Subtest: abandoned suite\n' +
        '    not ok 1 - interrupted failure\n    1..1\n# Subtest: passing suite\n' +
        `ok 2 - passing suite\n1..${size}`,
      size === 2 ? ['real failure'] : ['real failure', 'interrupted failure']
    ]),
    [
      'TAP version 13\n# Subtest: parent\n    not ok 2 - stray child\n' +
        '    not ok - implicit failure\n    1..1\n1..1',
      ['implicit failure']
    ],
    [
      '# Subtest: interrupted suite\n    not ok 1 - child failure\n    1..1\n' +
        '# Subtest: skipped sibling\nok 1 - skipped sibling # SKIP',
      ['child failure']
    ],
    [
      'TAP version 13\n# Subtest: interrupted suite\n    not ok 1 - child failure\n    1..1\n' +
        '# Subtest: todo sibling\n    not ok 1 - expected failure\n    1..1\n' +
        'not ok 1 - todo sibling # TODO\n1..2',
      ['child failure']
    ],
    [
      '# Subtest: interrupted suite\n    not ok 1 - child failure\n' +
        '# Subtest: skipped sibling\nok 1 - skipped sibling # SKIP',
      ['child failure']
    ],
    [
      'TAP version 13\n# Subtest: interrupted suite\n    not ok 1 - child failure\n' +
        '# Subtest: todo sibling\n    not ok 1 - expected failure\n    1..1\n' +
        'not ok 1 - todo sibling # TODO\n1..2',
      ['child failure']
    ],
    [
      '# Subtest: headerless suite\n    not ok 1 - child failure\n    1..1\nnot ok - headerless suite\n' +
        'TAP version 13\n1..1\nok 1 - next stream',
      ['child failure', 'headerless suite']
    ],
    [
      '# Subtest: incomplete suite\n    not ok 1 - child failure\nnot ok 1 - incomplete suite\n1..2',
      ['child failure', 'incomplete suite']
    ],
    [
      '# Subtest: planned suite\n    not ok 1 - child failure\n    1..1\n' +
        'not ok 1 - planned suite\nnot ok 2 - outside the plan\n1..1',
      ['child failure', 'planned suite']
    ],
    [
      '# Subtest: first suite\n    not ok 1 - first child failure\n    1..1\nnot ok - first suite\n' +
        '# Subtest: second suite\n    not ok 1 - second child failure\n    1..1\nnot ok - second suite',
      ['first child failure', 'first suite', 'second child failure', 'second suite']
    ],
    [
      'TAP version 13\n    1..1\n    ok 1 - planned child\n        not ok 1 - postamble\nnot ok 1 - parent',
      ['parent']
    ],
    [
      'TAP version 13\n    not ok 1 - application output\n    1..1\n' +
        'not ok 1 - parent\n  ---\n  failureType: subtestsFailed\n  ...\n1..1',
      ['parent']
    ],
    [
      'TAP version 13\n    not ok 1 - application output\n' +
        'not ok 1 - parent\n  ---\n  failureType: subtestsFailed\n  ...',
      ['parent']
    ],
    ...[false, true].map((marked) => [
      'TAP version 13\n' +
        (marked ? '# Subtest: parent\n' : '') +
        '    not ok 1 - indented failure\nnot ok 1 - parent',
      marked ? ['indented failure', 'parent'] : ['parent']
    ]),
    ...['', '# unrelated log\n', '  ---\n  failureType: hookFailed\n  ...\n'].map((gap) => [
      'TAP version 13\n# Subtest: parent\n    not ok 1 - child\n    1..1\nnot ok 1 - parent\n' +
        gap +
        '  ---\n  failureType: subtestsFailed\n  ...\n1..1',
      gap ? ['child', 'parent'] : ['child']
    ]),
    [
      'ok 1 - first test\n    not ok 1 - unowned log\n' +
        'not ok 2 - parent\n  ---\n  failureType: subtestsFailed\n  ...',
      ['parent']
    ],
    ...['', '1..1'].map((plan) => [
      'TAP version 13\n# Subtest: parent\n        not ok 1 - deep application output\n' +
        'not ok 1 - parent\n  ---\n  failureType: subtestsFailed\n  ...\n' +
        plan,
      ['parent']
    ]),
    [
      'TAP version 13\n# Subtest: parent\n    # Subtest: inner\n' +
        '        not ok 1 - real inner failure\n        1..1\n    not ok 1 - inner\n' +
        '      ---\n      failureType: subtestsFailed\n      ...\n    1..1\n' +
        'not ok 1 - parent\n  ---\n  failureType: subtestsFailed\n  ...\n1..1',
      ['real inner failure']
    ],
    [
      'TAP version 13\n# Subtest: parent\n    # Subtest: inner\n        1..2\n' +
        '        ok 1 - first child\n  not ok 1 - wrong indentation\n' +
        '        not ok 3 - outside the plan\n        not ok 2 - real inner failure\n' +
        '    not ok 1 - inner\n      ---\n      failureType: subtestsFailed\n      ...\n    1..1\n' +
        'not ok 1 - parent\n  ---\n  failureType: subtestsFailed\n  ...\n1..1',
      ['real inner failure']
    ],
    [
      'TAP version 13\n1..1\n    not ok 1 - application output\n    1..1\n' +
        'not ok 1 - parent\n  ---\n  failureType: subtestsFailed\n  ...',
      ['parent']
    ],
    ['1..2\nok 1 - first test\nnot ok 1 - duplicate\nnot ok 2 - second test', ['second test']],
    [
      'TAP version 13\n1..1\n# Subtest: interrupted\n    not ok 1 - orphan\n' +
        '# Subtest: sibling\nnot ok 1 - sibling',
      ['sibling']
    ],
    [
      'TAP version 13\nok 1 - first test\nnot ok 1 - duplicate\nnot ok 2 - second test',
      ['second test']
    ],
    ...['', '\nBail out! stopped', '\nTAP version 13\n1..1\nok 1 - next stream'].map((suffix) => [
      'TAP version 13\nok - first test\nnot ok 1 - duplicate\nnot ok 2 - second test' + suffix,
      ['second test']
    ]),
    ['TAP version 13\nnot ok 2 - outside the plan\nnot ok - first test\n1..1', ['first test']],
    [
      'TAP version 13\nok 9 - outside the plan\nok - first test\nnot ok 2 - second test\n1..2',
      ['second test']
    ],
    [
      'TAP version 13\n# Subtest: parent\n  # Subtest: misplaced\n' +
        '      not ok 1 - indented output\n    not ok 1 - real child\n    1..1\nnot ok 1 - parent\n1..1',
      ['real child', 'parent']
    ],
    ...[false, true].map((leading) => [
      'TAP version 13\n' +
        (leading ? '1..2\n' : '') +
        'ok 1 - first\n' +
        '# Subtest: abandoned\n    not ok 1 - stray child\nnot ok 2 - actual failure' +
        (leading ? '' : '\n1..2'),
      ['actual failure']
    ]),
    [
      '1..2\nok 1 - first test\n# Subtest: duplicate\n    not ok 1 - stray child\n' +
        'not ok 1 - duplicate\n# Subtest: out of range\n    not ok 1 - stray child\n' +
        'not ok 3 - out of range\nnot ok 2 - second test',
      ['second test']
    ],
    [
      'TAP version 13\nok 1 - first test\n    not ok 1 - stray child\nnot ok 1 - duplicate\n' +
        'not ok - second test\n1..2',
      ['second test']
    ],
    [
      'TAP version 13\n# Subtest: parent\n    1..2\n    ok 1 - first child\n' +
        '    not ok 1 - duplicate\n    not ok 2 - second child\n' +
        'not ok 1 - parent\n  ---\n  failureType: subtestsFailed\n  ...\n1..1',
      ['second child']
    ],
    [
      'TAP version 13\n# Subtest: parent\n    ok 1 - planned child\n' +
        '        not ok 1 - stray descendant\n    not ok 2 - stray child\n    1..1\n' +
        'not ok 1 - parent\n  ---\n  failureType: subtestsFailed\n  ...\n1..1',
      ['parent']
    ],
    [
      'TAP version 13\n# Subtest: parent\n    ok 1 - planned child\n' +
        '        not ok 1 - orphaned descendant\n    1..1\n' +
        'not ok 1 - parent\n  ---\n  failureType: subtestsFailed\n  ...\n1..1',
      ['parent']
    ],
    [
      'TAP version 13\n# Subtest: parent\n    ok 1 - first child\n' +
        '        not ok 1 - indented log\n    ok 2 - second child\n    1..2\n' +
        'not ok 1 - parent\n  ---\n  failureType: subtestsFailed\n  ...\n1..1',
      ['parent']
    ],
    ...[false, true].flatMap((leading) =>
      [2, 3].map((size) => [
        'TAP version 13\n# Subtest: parent\n' +
          (leading ? `    1..${size}\n` : '') +
          '    ok 1 - first child\n' +
          '    # Subtest: abandoned\n        not ok 1 - orphan\n        1..1\n' +
          '    # Subtest: sibling\n    ok 2 - second child\n' +
          (leading ? '' : `    1..${size}\n`) +
          'not ok 1 - parent\n  ---\n  failureType: subtestsFailed\n  ...\n1..1',
        size === 2 ? ['parent'] : ['orphan']
      ])
    ),
    [
      'TAP version 13\n# Subtest: parent\n    ok 1 - planned child\n' +
        '    # Subtest: orphan\n        not ok 1 - orphaned descendant\n        1..1\n    1..1\n' +
        'not ok 1 - parent\n  ---\n  failureType: subtestsFailed\n  ...\n1..1',
      ['parent']
    ],
    [
      'TAP version 13\n# Subtest: parent\n    1..2\n    ok 1 - first child\n' +
        '        not ok 1 - child of duplicate\n    not ok 1 - duplicate\n' +
        '    not ok 2 - second child\n      ---\n      failureType: subtestsFailed\n      ...\n' +
        'not ok 1 - parent\n  ---\n  failureType: subtestsFailed\n  ...\n1..1',
      ['second child']
    ]
  ]) {
    fs.writeFileSync(eventFile, '');
    fs.writeFileSync(
      path.join(cwd, 'fixture.cjs'),
      `console.log(${JSON.stringify(output)}); process.exitCode = 1;`
    );
    const report = run();
    assert.ifError(report.error);
    assert.equal(report.status, 1, report.stderr);
    assert.ok(
      report.stderr
        .split('\n')
        .includes('[agent-preflight] Failed tests: ' + failedTests.join('; ')),
      report.stderr
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(eventFile, 'utf8')).failedTests, failedTests);
  }

  for (const output of [
    'TAP version 13\n# Subtest: completed\n    ok 1 - child\n    1..1\n' +
      'ok 1 - completed\n    not ok 1 - stray output\n    1..1\n1..2',
    'TAP version 13\n# Subtest: stray suite\n    not ok 1 - stray output\n1..1',
    'TAP version 13\nok 1 - planned test\n# Subtest: stray suite\n' +
      '    not ok 1 - stray output\n    1..1\n1..1',
    'TAP version 13\n    not ok 1 - stray output\n1..1\nok 1 - the only planned test',
    '    not ok 1 - stray output\n    1..1',
    '    not ok 1 - stray output\n    1..1\n# Subtest: next suite',
    'ok 1 - first test\nnot ok 2 - stray output\n1..1',
    'TAP version 13\nok 1 - first test\nnot ok 2 - stray output\n1..1',
    'TAP version 13\n    not ok 1 - indented application output\nok 1 - passing test\n1..1',
    'TAP version 13\n    not ok 1 - indented application output\nok 1 - passing test',
    'TAP version 13\n# Subtest: parent\n    1..1\n' +
      '        not ok 1 - indented application output\n    ok 1 - child\nok 1 - parent\n1..1',
    'TAP version 13\nok 1 - first test\n    not ok 1 - teardown output\n1..1',
    'TAP version 13\nok 1 - first test\n    not ok 1 - teardown output',
    'TAP version 13\n# Subtest: missing parent\n    not ok 1 - orphaned failure\n1..1',
    '1..0 # SKIP no tests\nnot ok 1 - teardown reported an error\nok 2 - teardown finished',
    '    not ok 1 - indented application output',
    '    not ok 1 - indented application output\nok application started',
    '    not ok 1 - indented application output\nnot ok 1 - result log\n# Subtest: empty marker',
    '# Subtest: unrelated name\nnot ok 1 - application output',
    '# Subtest: abandoned\n    not ok 1 - stray child\nok 1 - sibling',
    'not ok 9 - application output\n# Subtest: unrelated name\nBail out! stopped',
    '1..1\n# Subtest: only planned test\nok 1 - only planned test\n    not ok 1 - log output\nok application started',
    '1..1\nok 1 - only planned test\nnot ok 1 - teardown reported an error\nok 2 - teardown finished',
    'ok 1 - only planned test\n1..1\nnot ok 1 - teardown reported an error\nok 2 - teardown finished',
    'ok 1 - only planned test\n1..1\nnot ok 1 - teardown reported an error\n' +
      'ok 2 - teardown finished\n# Subtest: empty marker',
    '1..1\nok 1 - only planned test\nnot ok 1 - teardown reported an error\n1..2',
    '1..1\nok 1 - only planned test\n# Subtest: unrelated marker\n' +
      'not ok 1 - teardown reported an error\n1..2',
    'TAP version 13\nok 1 - passing sibling\n# Subtest: outer\n    # Subtest: inner\n' +
      '        not ok 1 - interrupted child\n    1..1\n1..1',
    'not ok 1 - startup log\n1..0 # SKIP no tests',
    'TAP version 13\nnot ok 1 - stray output\n1..0 # SKIP no tests',
    'not ok 1 - application output',
    'ok application started\nnot ok application stopped'
  ]) {
    fs.writeFileSync(eventFile, '');
    fs.writeFileSync(
      path.join(cwd, 'fixture.cjs'),
      `console.log(${JSON.stringify(output)}); process.exitCode = 1;`
    );
    const noTap = run();
    assert.ifError(noTap.error);
    assert.equal(noTap.status, 1, noTap.stderr);
    assert.doesNotMatch(noTap.stderr, /Failed tests:/);
    assert.equal(fs.readFileSync(eventFile, 'utf8'), '');
  }
});
