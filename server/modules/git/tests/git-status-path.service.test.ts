import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { resolveGitStatusPath } from '@/modules/git/git-status-path.service.js';

const root = path.resolve('workspace/agent');
const realpath = async (candidate: string) => path.resolve(candidate);

test('a repository beneath agent or at an explicit absolute/home path resolves without joining onto workbench root', async () => {
  const nested = path.join(root, 'claudecodeui');
  assert.equal(await resolveGitStatusPath(root, nested, realpath), nested);
  assert.equal(await resolveGitStatusPath(root, 'claudecodeui', realpath), nested);
  assert.equal(await resolveGitStatusPath(root, undefined, realpath), root);

  const external = path.resolve('/Users/example/external-repo');
  assert.equal(await resolveGitStatusPath(root, external, realpath), external);

  const homeRepo = path.join(os.homedir(), 'Projects', 'demo-repo');
  assert.equal(await resolveGitStatusPath(root, '~/Projects/demo-repo', realpath), path.resolve(homeRepo));
});

test('relative Git status paths cannot escape the owning project through traversal or a symlink', async () => {
  await assert.rejects(resolveGitStatusPath(root, '../sibling', realpath), { code: 'INVALID_GIT_STATUS_PATH' });
  const link = path.join(root, 'link');
  await assert.rejects(
    resolveGitStatusPath(root, 'link', async (candidate) => candidate === link ? path.resolve(root, '../outside') : realpath(candidate)),
    { code: 'INVALID_GIT_STATUS_PATH' },
  );
});
