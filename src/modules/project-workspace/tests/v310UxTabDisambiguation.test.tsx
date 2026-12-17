import assert from 'node:assert/strict';

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, test, vi } from 'vitest';

import { computeDisambiguatedFileTabTitles } from '@/modules/project-workspace/hooks/useDockviewPanelManager';
import { WorkspaceDefaultDockTab } from '@/modules/project-workspace/WorkspaceDockPanels';

describe('FRIDAY v3.1.0 Track C (UX-04 & UX-07): duplicate file tab disambiguation & pinned Chat tab', () => {
  afterEach(() => {
    cleanup();
  });

  test('UX-04: computeDisambiguatedFileTabTitles appends shortest unique parent directory only when basenames collide', () => {
    // Single README.md -> plain filename
    const single = computeDisambiguatedFileTabTitles([
      {
        id: 'file-1',
        filePath: '/workbench/tasks/task-management/README.md',
        nodeId: 'local',
        formatTitle: (name) => name,
      },
    ]);
    assert.equal(single.get('file-1'), 'README.md');

    // Two README.md files -> disambiguated by parent folder
    const pair = computeDisambiguatedFileTabTitles([
      {
        id: 'file-1',
        filePath: '/workbench/tasks/task-management/README.md',
        nodeId: 'local',
        formatTitle: (name) => name,
      },
      {
        id: 'file-2',
        filePath: '/workbench/friday/README.md',
        nodeId: 'local',
        formatTitle: (name) => name,
      },
      {
        id: 'file-3',
        filePath: '/workbench/friday/package.json',
        nodeId: 'local',
        formatTitle: (name) => name,
      },
    ]);
    assert.equal(pair.get('file-1'), 'README.md · task-management');
    assert.equal(pair.get('file-2'), 'README.md · friday');
    assert.equal(pair.get('file-3'), 'package.json');

    // Nested collision with identical immediate parent (`docs/README.md`) walks up 2 segments
    const nested = computeDisambiguatedFileTabTitles([
      {
        id: 'file-a',
        filePath: '/workbench/app-a/docs/README.md',
        nodeId: 'local',
        formatTitle: (name) => name,
      },
      {
        id: 'file-b',
        filePath: '/workbench/app-b/docs/README.md',
        nodeId: 'local',
        formatTitle: (name) => name,
      },
    ]);
    assert.equal(nested.get('file-a'), 'README.md · app-a/docs');
    assert.equal(nested.get('file-b'), 'README.md · app-b/docs');
  });

  test('UX-07: WorkspaceDefaultDockTab hides close button on permanent groupChat tab and preserves it on regular file tabs', () => {
    const fakeContainerApi = { panels: [], groups: [] } as never;
    const noopDispose = () => ({ dispose: () => undefined });

    const { container, rerender } = render(
      <WorkspaceDefaultDockTab
        api={{
          id: 'group-chat',
          component: 'groupChat',
          title: '聊天',
          close: vi.fn(),
          onDidTitleChange: noopDispose,
          onDidChangePinned: noopDispose,
        } as never}
        containerApi={fakeContainerApi}
        params={{}}
        tabLocation="header"
      />,
    );
    // Permanent 聊天 tab must NOT render close `×` button
    assert.equal(container.querySelector('.dv-default-tab-action'), null);

    rerender(
      <WorkspaceDefaultDockTab
        api={{
          id: 'file:p1:/workbench/README.md',
          component: 'file',
          title: 'README.md',
          close: vi.fn(),
          onDidTitleChange: noopDispose,
          onDidChangePinned: noopDispose,
        } as never}
        containerApi={fakeContainerApi}
        params={{}}
        tabLocation="header"
      />,
    );
    // Regular file tab keeps its close `×` button
    assert.ok(container.querySelector('.dv-default-tab-action'));
  });
});
