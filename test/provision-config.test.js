'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const provision = require('../package/gitguardex/src/scaffold/provision-config');
const { prepareAgentWorktree } = require('../package/gitguardex/src/scaffold/agent-worktree-prep');

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gx-provision-'));
}
function write(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

test('minimal/docs provisioning skips dependencies and hooks without granting approval', () => {
  const repo = mkTmp();
  const wt = mkTmp();
  write(path.join(repo, 'node_modules', 'marker'), 'dependency');
  write(
    path.join(repo, '.guardex.json'),
    JSON.stringify({
      provision: {
        files: { copy: ['node_modules'] },
        postCreate: ['build-and-index']
      }
    })
  );
  for (const mode of ['minimal', 'docs']) {
    const ops = provision.provisionFromConfig(repo, wt, {
      mode,
      run: () => assert.fail('hook ran')
    });
    assert.ok(ops.some((op) => op.code === 'PROVISION_MODE_SKIPPED'));
    assert.equal(fs.existsSync(path.join(wt, 'node_modules')), false);
  }
  assert.throws(() => provision.provisionFromConfig(repo, wt, { mode: 'typo' }), /mode/);
  const full = provision.provisionFromConfig(repo, wt, {
    mode: 'full',
    hasApproval: () => false
  });
  assert.ok(full.some((op) => op.code === 'HOOK_APPROVAL_REQUIRED'));
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(wt, { recursive: true, force: true });
});

test('loadProvisionConfig parses JSONC with comments and normalizes', () => {
  const repo = mkTmp();
  write(
    path.join(repo, '.guardex.json'),
    `{
    // worktree provisioning
    "provision": {
      "files": { "copy": [".env", 5], "symlink": ["node_modules"] },
      "postCreate": ["pnpm install", ""]
    }
  }`
  );
  const config = provision.loadProvisionConfig(repo);
  assert.deepEqual(config.files.copy, ['.env']); // non-string dropped
  assert.deepEqual(config.files.symlink, ['node_modules']);
  assert.deepEqual(config.postCreate, ['pnpm install']); // empty dropped
  fs.rmSync(repo, { recursive: true, force: true });
});

test('loadProvisionConfig returns null for missing, malformed, or block-less config', () => {
  const repo = mkTmp();
  assert.equal(provision.loadProvisionConfig(repo), null); // no file
  write(path.join(repo, '.guardex.json'), '{ this is not json');
  assert.equal(provision.loadProvisionConfig(repo), null); // malformed
  write(path.join(repo, '.guardex.json'), '{ "other": true }');
  assert.equal(provision.loadProvisionConfig(repo), null); // no provision block
  fs.rmSync(repo, { recursive: true, force: true });
});

test('isUnsafePattern rejects absolute paths and traversal', () => {
  assert.equal(provision.isUnsafePattern('/etc/passwd'), true);
  assert.equal(provision.isUnsafePattern('../secrets'), true);
  assert.equal(provision.isUnsafePattern('a/../b'), true);
  assert.equal(provision.isUnsafePattern(''), true);
  assert.equal(provision.isUnsafePattern('apps/*/.env'), false);
});

test('expandGlob matches literals and single-segment wildcards', () => {
  const repo = mkTmp();
  write(path.join(repo, '.env'), 'X=1');
  write(path.join(repo, 'apps', 'web', '.env'), 'A=1');
  write(path.join(repo, 'apps', 'api', '.env'), 'B=1');
  fs.mkdirSync(path.join(repo, 'node_modules'));

  assert.deepEqual(provision.expandGlob(repo, '.env'), ['.env']);
  assert.deepEqual(provision.expandGlob(repo, 'node_modules'), ['node_modules']);
  assert.deepEqual(provision.expandGlob(repo, 'apps/*/.env').sort(), [
    'apps/api/.env',
    'apps/web/.env'
  ]);
  assert.deepEqual(provision.expandGlob(repo, 'missing/file'), []);
  assert.deepEqual(provision.expandGlob(repo, '../escape'), []); // unsafe
  fs.rmSync(repo, { recursive: true, force: true });
});

test('applyCopy copies files and isolated directories, skipping existing targets', () => {
  const repo = mkTmp();
  const wt = mkTmp();
  write(path.join(repo, '.env'), 'SECRET=1');
  write(path.join(repo, 'apps', 'web', '.env'), 'PORT=3000');
  fs.mkdirSync(path.join(wt, 'apps', 'web'), { recursive: true });
  write(path.join(repo, 'node_modules', 'package', 'index.js'), 'original');

  const ops = provision.applyCopy(repo, wt, ['.env', 'apps/*/.env', 'node_modules', 'nope']);
  assert.equal(fs.readFileSync(path.join(wt, '.env'), 'utf8'), 'SECRET=1');
  assert.equal(fs.readFileSync(path.join(wt, 'apps', 'web', '.env'), 'utf8'), 'PORT=3000');
  assert.ok(ops.some((o) => o.status === 'copied' && o.file === '.env'));
  assert.ok(ops.some((o) => o.status === 'copied' && o.file === 'node_modules'));
  write(path.join(wt, 'node_modules', 'package', 'index.js'), 'changed');
  assert.equal(
    fs.readFileSync(path.join(repo, 'node_modules', 'package', 'index.js'), 'utf8'),
    'original'
  );
  assert.ok(ops.some((o) => o.status === 'skipped' && o.file === 'nope'));

  // Re-running is idempotent: existing files are left unchanged.
  const again = provision.applyCopy(repo, wt, ['.env']);
  assert.ok(again.some((o) => o.status === 'unchanged'));
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(wt, { recursive: true, force: true });
});

test('applySymlink links files and directories into the worktree', () => {
  const repo = mkTmp();
  const wt = mkTmp();
  fs.mkdirSync(path.join(repo, 'node_modules'));
  write(path.join(repo, 'node_modules', 'marker'), 'ok');

  const ops = provision.applySymlink(repo, wt, ['node_modules']);
  assert.ok(ops.some((o) => o.status === 'linked' && o.file === 'node_modules'));
  assert.ok(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(wt, 'node_modules', 'marker'), 'utf8'), 'ok');
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(wt, { recursive: true, force: true });
});

test('applyPostCreate runs hooks with worktree cwd and gx env, honoring the opt-out', () => {
  const captured = [];
  const deps = {
    hasApproval: () => true,
    run: (cmd, cwd, env) => {
      captured.push({ cmd, cwd, env });
      return { status: 0 };
    }
  };
  const ops = provision.applyPostCreate('/repo', '/wt', ['echo hi'], deps);
  assert.equal(ops[0].status, 'ran');
  assert.equal(captured[0].cmd, 'echo hi');
  assert.equal(captured[0].cwd, '/wt');
  assert.equal(captured[0].env.GUARDEX_WORKTREE, '/wt');
  assert.equal(captured[0].env.GUARDEX_REPO_ROOT, '/repo');

  const failed = provision.applyPostCreate('/repo', '/wt', ['boom'], {
    hasApproval: () => true,
    run: () => ({ status: 2 })
  });
  assert.equal(failed[0].status, 'failed');

  const prev = process.env.GUARDEX_PROVISION_HOOKS;
  process.env.GUARDEX_PROVISION_HOOKS = '0';
  const skipped = provision.applyPostCreate('/repo', '/wt', ['echo hi'], deps);
  assert.equal(skipped[0].status, 'skipped');
  if (prev === undefined) delete process.env.GUARDEX_PROVISION_HOOKS;
  else process.env.GUARDEX_PROVISION_HOOKS = prev;
});

test('directory copies preserve internal links without linking back to the source', (t) => {
  const repo = mkTmp();
  const wt = mkTmp();
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wt, { recursive: true, force: true });
  });
  write(path.join(repo, 'deps', 'pkg', 'cli'), 'original');
  fs.chmodSync(path.join(repo, 'deps', 'pkg', 'cli'), 0o755);
  fs.mkdirSync(path.join(repo, 'deps', '.bin'));
  fs.symlinkSync('../pkg/cli', path.join(repo, 'deps', '.bin', 'cli'));
  fs.symlinkSync(path.join(repo, 'deps', 'pkg'), path.join(repo, 'deps', 'alias'));
  const operations = provision.applyCopy(repo, wt, ['deps']);
  assert.equal(operations[0].status, 'copied');
  fs.writeFileSync(path.join(wt, 'deps', '.bin', 'cli'), 'changed');
  assert.equal(fs.readFileSync(path.join(repo, 'deps', 'pkg', 'cli'), 'utf8'), 'original');
  assert.equal(fs.readFileSync(path.join(wt, 'deps', 'alias', 'cli'), 'utf8'), 'changed');
  assert.equal(fs.statSync(path.join(wt, 'deps', 'pkg', 'cli')).mode & 0o777, 0o755);
});

test('copy rejects escaping links and leaves no partial directory or destination writes', (t) => {
  const repo = mkTmp();
  const wt = mkTmp();
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wt, { recursive: true, force: true });
  });
  write(path.join(repo, 'deps', 'ok'), 'ok');
  write(path.join(repo, 'outside'), 'secret');
  fs.symlinkSync('../outside', path.join(repo, 'deps', 'escape'));
  const operations = provision.applyCopy(repo, wt, ['deps']);
  assert.equal(operations[0].status, 'failed');
  assert.deepEqual(fs.readdirSync(wt), []);
});

test('neither copy nor symlink creates parents through an escaping destination link', (t) => {
  const repo = mkTmp();
  const wt = mkTmp();
  const outside = mkTmp();
  t.after(() => {
    for (const root of [repo, wt, outside]) fs.rmSync(root, { recursive: true, force: true });
  });
  write(path.join(repo, 'tunnel', 'nested', 'file'), 'data');
  fs.symlinkSync(outside, path.join(wt, 'tunnel'));
  for (const apply of [provision.applyCopy, provision.applySymlink]) {
    const operations = apply(repo, wt, ['tunnel/nested/file']);
    assert.ok(operations.every((op) => op.status !== 'copied' && op.status !== 'linked'));
    assert.deepEqual(
      fs.readdirSync(outside),
      [],
      'even intermediate directories must stay inside the worktree'
    );
  }
});

test('directory copy leaves an existing target and dangling target link untouched', (t) => {
  const repo = mkTmp();
  const wt = mkTmp();
  t.after(() => {
    for (const root of [repo, wt]) fs.rmSync(root, { recursive: true, force: true });
  });
  write(path.join(repo, 'deps', 'entry'), 'source');
  write(path.join(wt, 'deps', 'entry'), 'user work');
  assert.equal(provision.applyCopy(repo, wt, ['deps'])[0].status, 'unchanged');
  assert.equal(fs.readFileSync(path.join(wt, 'deps', 'entry'), 'utf8'), 'user work');
  write(path.join(repo, 'dangling', 'entry'), 'source');
  fs.symlinkSync('missing', path.join(wt, 'dangling'));
  assert.equal(provision.applyCopy(repo, wt, ['dangling'])[0].status, 'unchanged');
  assert.equal(fs.readlinkSync(path.join(wt, 'dangling')), 'missing');
});

test('copy requests native copy-on-write plus exclusive creation, with built-in copy fallback', (t) => {
  const repo = mkTmp();
  const wt = mkTmp();
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wt, { recursive: true, force: true });
  });
  write(path.join(repo, 'deps', 'entry'), 'data');
  const calls = [];
  const operations = provision.applyCopy(repo, wt, ['deps'], {
    copyFile: (source, target, flags) => {
      calls.push(flags);
      fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    }
  });
  assert.equal(operations[0].status, 'copied');
  assert.deepEqual(calls, [fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL]);
  assert.equal(fs.readFileSync(path.join(wt, 'deps', 'entry'), 'utf8'), 'data');
});

test('prepareAgentWorktree applies declarative provisioning even without apps/*', () => {
  const repo = mkTmp();
  const wt = mkTmp();
  write(path.join(repo, '.env'), 'TOKEN=abc');
  fs.mkdirSync(path.join(repo, '.venv'));
  write(
    path.join(repo, '.guardex.json'),
    `{
    "provision": { "files": { "copy": [".env"], "symlink": [".venv"] } }
  }`
  );

  const ops = prepareAgentWorktree(repo, wt);
  assert.equal(fs.readFileSync(path.join(wt, '.env'), 'utf8'), 'TOKEN=abc');
  assert.equal(fs.existsSync(path.join(wt, '.venv')), false);
  assert.ok(ops.some((o) => o.status === 'copied' && o.file === '.env'));
  assert.ok(
    ops.some((o) => o.status === 'failed' && o.file === '.venv' && /not relocatable/.test(o.note))
  );
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(wt, { recursive: true, force: true });
});

test('an in-repo symlink cannot escape the repo on copy or symlink', () => {
  const outside = mkTmp();
  const repo = mkTmp();
  const wt = mkTmp();
  write(path.join(outside, 'secret'), 'TOPSECRET');
  fs.symlinkSync(outside, path.join(repo, 'evil')); // repo commits evil -> /outside

  // copy through the escaping link is refused; nothing lands in the worktree.
  const copyOps = provision.applyCopy(repo, wt, ['evil/secret']);
  assert.ok(copyOps.every((o) => o.status !== 'copied'));
  assert.ok(copyOps.some((o) => /outside repo root/.test(o.note)));
  assert.equal(fs.existsSync(path.join(wt, 'evil', 'secret')), false);

  // symlinking the escaping link itself is refused too.
  const linkOps = provision.applySymlink(repo, wt, ['evil']);
  assert.ok(linkOps.every((o) => o.status !== 'linked'));
  assert.equal(fs.existsSync(path.join(wt, 'evil')), false);

  fs.rmSync(outside, { recursive: true, force: true });
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(wt, { recursive: true, force: true });
});

function depFixture() {
  const repo = mkTmp();
  const wt = mkTmp();
  for (const dir of ['.', 'api']) {
    write(path.join(repo, dir, 'node_modules', 'marker'), 'dep');
    write(path.join(repo, dir, 'pnpm-lock.yaml'), 'lock-a');
    write(path.join(wt, dir, 'pnpm-lock.yaml'), 'lock-a');
  }
  write(path.join(repo, '.venv', 'marker'), 'py');
  return { repo, wt };
}
const depConfig = (dependencies) => ({
  files: { copy: [], symlink: ['node_modules', 'api/node_modules', '.venv'] },
  dependencies,
  postCreate: []
});
function withDepEnv(value, fn) {
  const prev = process.env.GUARDEX_PROVISION_DEPENDENCIES;
  if (value === undefined) delete process.env.GUARDEX_PROVISION_DEPENDENCIES;
  else process.env.GUARDEX_PROVISION_DEPENDENCIES = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.GUARDEX_PROVISION_DEPENDENCIES;
    else process.env.GUARDEX_PROVISION_DEPENDENCIES = prev;
  }
}

test('dependencies default to copy and invalid values normalize to copy', () => {
  const { repo, wt } = depFixture();
  write(path.join(repo, '.guardex.json'), '{"provision":{"dependencies":"bogus"}}');
  assert.equal(provision.loadProvisionConfig(repo).dependencies, 'copy');
  withDepEnv(undefined, () =>
    provision.applyProvisionConfig(repo, wt, depConfig('copy'), {
      storeDir: path.join(wt, '.s')
    })
  );
  assert.equal(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(wt, 'node_modules', 'marker'), 'utf8'), 'dep');
});

test('link mode symlinks node_modules (root and nested) but never .venv', () => {
  const { repo, wt } = depFixture();
  const ops = withDepEnv(undefined, () =>
    provision.applyProvisionConfig(repo, wt, depConfig('link'), {})
  );
  for (const rel of ['node_modules', 'api/node_modules']) {
    const dest = path.join(wt, rel);
    assert.ok(fs.lstatSync(dest).isSymbolicLink());
    assert.equal(fs.readlinkSync(dest), fs.realpathSync(path.join(repo, rel)));
    assert.ok(
      ops.some(
        (o) =>
          o.status === 'linked' &&
          o.file === rel &&
          o.note === 'shared with primary checkout (link mode)'
      )
    );
  }
  assert.equal(
    fs.existsSync(path.join(wt, '.venv')) && fs.lstatSync(path.join(wt, '.venv')).isSymbolicLink(),
    false
  );
});

test('link mode copies when a lockfile differs from the primary checkout', () => {
  const { repo, wt } = depFixture();
  write(path.join(wt, 'pnpm-lock.yaml'), 'lock-b');
  const ops = withDepEnv(undefined, () =>
    provision.applyProvisionConfig(repo, wt, depConfig('link'), {
      storeDir: path.join(wt, '.s')
    })
  );
  assert.equal(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink(), false);
  assert.ok(
    ops.some(
      (o) =>
        o.status === 'copied' &&
        o.file === 'node_modules' &&
        o.note === 'lockfile differs from primary checkout; copied instead of linked'
    )
  );
  // Root lockfiles gate every path, so the nested one is copied too.
  assert.equal(fs.lstatSync(path.join(wt, 'api', 'node_modules')).isSymbolicLink(), false);
});

test('link mode still links when only package.json differs (lockfiles match)', () => {
  const { repo, wt } = depFixture();
  write(path.join(wt, 'package.json'), '{"name":"x","version":"9.9.9"}');
  withDepEnv(undefined, () => provision.applyProvisionConfig(repo, wt, depConfig('link'), {}));
  assert.ok(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink());
});

test('GUARDEX_PROVISION_DEPENDENCIES overrides the file setting', () => {
  let fx = depFixture();
  withDepEnv('link', () => provision.applyProvisionConfig(fx.repo, fx.wt, depConfig('copy'), {}));
  assert.ok(fs.lstatSync(path.join(fx.wt, 'node_modules')).isSymbolicLink());
  fx = depFixture();
  withDepEnv('copy', () =>
    provision.applyProvisionConfig(fx.repo, fx.wt, depConfig('link'), {
      storeDir: path.join(fx.wt, '.s')
    })
  );
  assert.equal(fs.lstatSync(path.join(fx.wt, 'node_modules')).isSymbolicLink(), false);
});
