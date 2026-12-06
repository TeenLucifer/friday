import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdirSync, mkdtempSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import path from 'node:path';

const fixture = mkdtempSync(path.join(process.cwd(), 'server/modules/file-tree/tests/file-tree-outside-'));
const primary = path.join(fixture, 'projects');
const additional = path.join(fixture, 'workbench');
const outside = path.join(fixture, 'outside');
const prefixSibling = path.join(fixture, 'workbench-other');
for (const directory of [primary, additional, outside, prefixSibling]) mkdirSync(directory);
const oldRoot = process.env.WORKSPACES_ROOT;
process.env.WORKSPACES_ROOT = primary;
const { validateWorkspacePath } = await import('../utils.js');

after(() => {
  if (oldRoot === undefined) delete process.env.WORKSPACES_ROOT;
  else process.env.WORKSPACES_ROOT = oldRoot;
  for (const directory of [primary, additional, outside, prefixSibling]) rmdirSync(directory);
  rmdirSync(fixture);
});

test('accepts directories outside the default workspace without an allowlist', async () => {
  for (const directory of [primary, additional, outside, prefixSibling, path.join(additional, 'new-task')]) {
    assert.equal((await validateWorkspacePath(directory)).valid, true);
  }
});

test('the Windows drive root can be browsed above sibling workspaces', { skip: process.platform !== 'win32' }, async () => {
  assert.equal((await validateWorkspacePath(path.parse(primary).root)).valid, true);
});

test('a link can point to another normal directory outside the default workspace', async () => {
  const link = path.join(additional, 'outside-link');
  symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const result = await validateWorkspacePath(link);
    assert.equal(result.valid, true);
    assert.equal(result.resolvedPath, outside);
  } finally {
    unlinkSync(link);
  }
});

test('empty paths and system directories remain invalid workspace locations', async () => {
  assert.equal((await validateWorkspacePath('')).valid, false);
  const systemDirectory = process.platform === 'win32' ? 'C:\\Windows' : '/etc';
  assert.equal((await validateWorkspacePath(systemDirectory)).valid, false);
  const link = path.join(additional, 'system-link');
  symlinkSync(systemDirectory, link, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    assert.equal((await validateWorkspacePath(link)).valid, false);
  } finally {
    unlinkSync(link);
  }
});
