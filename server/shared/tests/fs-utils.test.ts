import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  expandHomePath,
  generateProjectDisplayName,
  isPathInsideRoot,
  writeFileAtomically,
} from '@/shared/fs-utils.js';

test('expandHomePath expands ~, ~/..., and ~\\... while preserving other paths', () => {
  const fakeHome = '/Users/tester';
  assert.equal(expandHomePath('~', fakeHome), fakeHome);
  assert.equal(expandHomePath('~/workbench/friday', fakeHome), path.join(fakeHome, 'workbench/friday'));
  assert.equal(expandHomePath('~\\docs\\plan.md', fakeHome), path.join(fakeHome, 'docs\\plan.md'));
  assert.equal(expandHomePath('  ~/nested  ', fakeHome), path.join(fakeHome, 'nested'));
  assert.equal(expandHomePath('/abs/path', fakeHome), '/abs/path');
  assert.equal(expandHomePath('~other/user', fakeHome), '~other/user');
  assert.equal(expandHomePath('', fakeHome), '');
});

test('isPathInsideRoot accepts equal/nested paths and rejects traversal or sibling prefixes', () => {
  const root = path.resolve(os.tmpdir(), 'friday-root');
  assert.equal(isPathInsideRoot(root, root), true);
  assert.equal(isPathInsideRoot(path.join(root, 'a', 'b.txt'), root), true);
  assert.equal(isPathInsideRoot(path.join(root, 'sub', '..', 'file.txt'), root), true);

  assert.equal(isPathInsideRoot(path.join(root, '..', 'outside.txt'), root), false);
  assert.equal(isPathInsideRoot(`${root}-sibling`, root), false);
  assert.equal(isPathInsideRoot('', root), false);
  assert.equal(isPathInsideRoot(root, ''), false);
});

test('writeFileAtomically creates parent dirs, writes UTF-8 and binary, and leaves no temp files', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-fs-utils-'));
  try {
    const nestedFile = path.join(tempRoot, 'deep', 'nested', 'state.json');
    await writeFileAtomically(nestedFile, '{"ok":true}\n');
    assert.equal(await fs.readFile(nestedFile, 'utf8'), '{"ok":true}\n');

    await writeFileAtomically(nestedFile, '{"ok":true,"v":2}\n');
    assert.equal(await fs.readFile(nestedFile, 'utf8'), '{"ok":true,"v":2}\n');

    const binaryFile = path.join(tempRoot, 'deep', 'nested', 'blob.bin');
    const bytes = new Uint8Array([0, 1, 2, 255]);
    await writeFileAtomically(binaryFile, bytes);
    assert.deepEqual(new Uint8Array(await fs.readFile(binaryFile)), bytes);

    const remaining = await fs.readdir(path.join(tempRoot, 'deep', 'nested'));
    assert.deepEqual(remaining.sort(), ['blob.bin', 'state.json']);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test('generateProjectDisplayName prefers package.json name and falls back to basename', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-display-name-'));
  try {
    const withPkg = path.join(tempRoot, 'repo-a');
    await fs.mkdir(withPkg, { recursive: true });
    await fs.writeFile(path.join(withPkg, 'package.json'), JSON.stringify({ name: 'friday-core' }));
    assert.equal(await generateProjectDisplayName('repo-a', withPkg), 'friday-core');

    const withoutPkg = path.join(tempRoot, 'plain-dir');
    await fs.mkdir(withoutPkg, { recursive: true });
    assert.equal(await generateProjectDisplayName('plain-dir', withoutPkg), 'plain-dir');
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
