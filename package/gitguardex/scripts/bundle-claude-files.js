#!/usr/bin/env node
'use strict';

// `gx claude install` copies hooks and slash commands out of `.claude/`, which lives at the repository root and so
// never reached the npm package: an installation from npm wired hooks whose files were missing. prepack copies them
// into the package, postpack (`--clean`) removes the copy again.

const fs = require('node:fs');
const path = require('node:path');

const { MANAGED_HOOK_FILES, MANAGED_SLASH_COMMANDS } = require('../src/cli/commands/claude');

const packageRoot = path.resolve(__dirname, '..');
const source = path.resolve(packageRoot, '..', '..', '.claude');
const target = path.join(packageRoot, '.claude');

fs.rmSync(target, { recursive: true, force: true });
if (!process.argv.includes('--clean')) {
  for (const [dir, names] of [
    ['hooks', MANAGED_HOOK_FILES],
    ['commands', MANAGED_SLASH_COMMANDS]
  ]) {
    fs.mkdirSync(path.join(target, dir), { recursive: true });
    // copyFileSync follows links, so the package holds real files. A missing one stops the release here.
    for (const name of names) {
      fs.copyFileSync(path.join(source, dir, name), path.join(target, dir, name));
    }
  }
}
