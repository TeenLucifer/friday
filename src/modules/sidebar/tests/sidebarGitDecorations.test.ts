import { expect, test } from 'vitest';

import { buildGitDecorations } from '@/modules/sidebar/utils/sidebarGitDecorations';
import type { WorkspaceGitStatus } from '@/shared/types';

const snapshot = (status: WorkspaceGitStatus['status']): WorkspaceGitStatus => ({
  projectId: 'nested', projectPath: 'D:/repo/packages/app', repositoryRoot: 'D:/repo', status,
});

test('Git paths are repository-relative and changes propagate to folders, including collapsed ancestors', () => {
  const decoration = buildGitDecorations([snapshot({ modified: ['packages/app/src/中文 name.ts'], added: ['packages/app/new.ts'] })]);
  expect(decoration('d:\\repo\\packages\\app\\src\\中文 name.ts', false)).toEqual({ status: 'M', folder: false });
  expect(decoration('D:/repo/packages/app/src', true)).toEqual({ status: 'M', folder: true });
  expect(decoration('D:/repo/packages/app', true)).toEqual({ status: 'M', folder: true });
  expect(decoration('D:/repo/packages/app/packages/app/new.ts', false)).toBeUndefined();
});

test('untracked directory summaries color files inside them without coloring same-prefix siblings', () => {
  const decoration = buildGitDecorations([snapshot({ untracked: ['packages/app/new/'] })]);
  expect(decoration('D:/repo/packages/app/new/image.png', false)?.status).toBe('U');
  expect(decoration('D:/repo/packages/app/new/deeper', true)?.status).toBe('U');
  expect(decoration('D:/repo/packages/app/new-other/image.png', false)).toBeUndefined();
  expect(buildGitDecorations([snapshot({})])('D:/repo/packages/app', true)).toBeUndefined();
});

test('missing metadata still marks the project without inventing incorrect absolute file paths', () => {
  const decoration = buildGitDecorations([{ ...snapshot({ deleted: ['packages/app/old.ts'] }), repositoryRoot: null }]);
  expect(decoration('D:/repo/packages/app', true)?.status).toBe('D');
  expect(decoration('D:/repo/packages/app/packages/app/old.ts', false)).toBeUndefined();
});

test('a changed claudecodeui repository does not decorate its non-Git agent parent', () => {
  const decoration = buildGitDecorations([
    { projectId: 'agent', projectPath: 'D:/projects/agent', repositoryRoot: null, status: { error: 'Not a git repository', notGitRepository: true } },
    { projectId: 'agent', projectPath: 'D:/projects/agent/claudecodeui', repositoryRoot: 'D:/projects/agent/claudecodeui', status: { modified: ['src/index.css'], deleted: ['old.ts'] } },
  ]);
  expect(decoration('D:/projects/agent/claudecodeui/src/index.css', false)?.status).toBe('M');
  expect(decoration('D:/projects/agent/claudecodeui', true)).toBeDefined();
  expect(decoration('D:/projects/agent', true)).toBeUndefined();
  expect(decoration('D:/projects', true)).toBeUndefined();
});

test('an independent clean repository masks untracked summaries from its parent repository', () => {
  const decoration = buildGitDecorations([
    { projectId: 'outer', projectPath: 'D:/repo', repositoryRoot: 'D:/repo', status: { untracked: ['nested/'] } },
    { projectId: 'inner', projectPath: 'D:/repo/nested', repositoryRoot: 'D:/repo/nested', status: {} },
  ]);
  expect(decoration('D:/repo/nested', true)).toBeUndefined();
  expect(decoration('D:/repo/nested/tracked.ts', false)).toBeUndefined();
});

test('folder badges prioritize active modifications over isolated deletions', () => {
  const decoration = buildGitDecorations([
    snapshot({ modified: ['packages/app/src/active.ts'], deleted: ['packages/app/src/obsolete.ts', 'packages/app/removed/old.ts'] }),
  ]);
  expect(decoration('D:/repo/packages/app/src', true)).toEqual({ status: 'M', folder: true });
  expect(decoration('D:/repo/packages/app/removed', true)).toEqual({ status: 'D', folder: true });
});

test('multiple project views of one repository use the freshest status instead of retaining old changes', () => {
  const decoration = buildGitDecorations([
    { ...snapshot({ modified: ['packages/app/index.ts'] }), observedAt: 10 },
    { ...snapshot({}), projectId: 'another', observedAt: 20 },
  ]);
  expect(decoration('D:/repo/packages/app/index.ts', false)).toBeUndefined();
  expect(decoration('D:/repo', true)).toBeUndefined();
});
