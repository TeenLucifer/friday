import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  FRIDAY_OPEN_FILES_WORKSPACE_EVENT,
  FRIDAY_REVEAL_DIRECTORY_IN_WORKSPACE_EVENT,
  __resetFilesWorkspaceNavForTests,
  consumePendingWorkspaceDirectoryRequest,
  requestRevealWorkspaceDirectory,
} from '@/shared/filesWorkspaceNav';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { Project, WorkbenchNodeInfo } from '@/shared/types';

const TEST_SELF_PEER_ID = 'peer-mac-local';

const mockState = vi.hoisted(() => ({
  activeNodeId: 'peer-mac-local',
  setActiveNodeId: vi.fn(),
  workbenchRoot: '/Users/dev/workbench',
  workbenchProjectId: 'wb-local',
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => {
    const nodes: WorkbenchNodeInfo[] = [
      { id: TEST_SELF_PEER_ID, displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online', platform: 'win32' },
    ];
    return {
      selfPeerId: TEST_SELF_PEER_ID,
      nodes,
      onlineNodes: nodes,
      activeNodeId: mockState.activeNodeId,
      activeNode: nodes.find((n) => n.id === mockState.activeNodeId) ?? nodes[0],
      setActiveNodeId: (next: string) => {
        mockState.activeNodeId = next;
        mockState.setActiveNodeId(next);
      },
      isLocalNodeId: (id?: string | null) => !id || id === TEST_SELF_PEER_ID,
      isNodeOffline: () => false,
    };
  },
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    activeNodeId: mockState.activeNodeId,
    workbenchRoot: mockState.workbenchRoot,
    workbenchProjectId: mockState.workbenchProjectId,
    getNodeSnapshot: (nodeId: string) =>
      nodeId === 'node-win'
        ? { workbenchRoot: 'D:/workbench', workbenchProjectId: 'wb-win' }
        : { workbenchRoot: mockState.workbenchRoot, workbenchProjectId: mockState.workbenchProjectId },
    workspaceActions: {
      openKanban: vi.fn(),
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
    },
  }),
}));

vi.mock('@/modules/sidebar/SidebarProjectItem', () => ({
  default: ({ project }: { project: Project }) => (
    <div data-testid={`mock-project-item-${project.name}`}>{String(project.displayName || project.name)}</div>
  ),
}));

vi.mock('@/modules/sidebar/SidebarProjectTree', () => ({
  default: ({
    selectedProject,
    projects,
    revealDirectoryPath,
    revealDirectoryNonce,
  }: {
    selectedProject?: Project | null;
    projects?: Project[];
    revealDirectoryPath?: string | null;
    revealDirectoryNonce?: number;
  }) => {
    const activeProj = selectedProject ?? projects?.[0];
    const projectPath = activeProj?.fullPath || activeProj?.path || '';
    return (
      <div
        data-testid="mock-sidebar-project-tree"
        data-project-path={projectPath}
        data-reveal-path={revealDirectoryPath ?? ''}
        data-reveal-nonce={String(revealDirectoryNonce ?? 0)}
      />
    );
  },
}));

const { default: SidebarFilesPanel } = await import('@/modules/sidebar/SidebarFilesPanel');

describe('v3.5.19 SidebarFilesPanel Directory Reveal Routing', () => {
  beforeEach(() => {
    setCurrentSelfPeerId(TEST_SELF_PEER_ID);
    __resetFilesWorkspaceNavForTests();
    mockState.activeNodeId = TEST_SELF_PEER_ID;
    mockState.setActiveNodeId.mockReset();
  });

  afterEach(() => {
    cleanup();
    __resetFilesWorkspaceNavForTests();
    setCurrentSelfPeerId('');
  });

  test('buffers cold-mount reveal requests and routes both workbench subdirs and external dirs into SidebarProjectTree', () => {
    const events: string[] = [];
    const onOpen = () => events.push('open');
    const onReveal = () => events.push('reveal');
    window.addEventListener(FRIDAY_OPEN_FILES_WORKSPACE_EVENT, onOpen);
    window.addEventListener(FRIDAY_REVEAL_DIRECTORY_IN_WORKSPACE_EVENT, onReveal);

    try {
      requestRevealWorkspaceDirectory({
        name: 'eng-2',
        path: '/Users/dev/workbench/agents/eng-2',
        nodeId: TEST_SELF_PEER_ID,
      });
      expect(events).toEqual(['reveal', 'open']);

      render(
        <SidebarFilesPanel
          projects={[]}
          searchQuery=""
          directoryRefreshVersion={0}
          collapseAllNonce={0}
          createFolderRequestNonce={0}
          t={((key: string) => key) as never}
        />,
      );

      const tree = screen.getByTestId('mock-sidebar-project-tree');
      expect(tree.getAttribute('data-project-path')).toBe('/Users/dev/workbench');
      expect(tree.getAttribute('data-reveal-path')).toBe('/Users/dev/workbench/agents/eng-2');
      expect(Number(tree.getAttribute('data-reveal-nonce'))).toBeGreaterThan(0);
      expect(consumePendingWorkspaceDirectoryRequest()).toBeNull();

      act(() => {
        requestRevealWorkspaceDirectory({
          name: 'external-repo',
          path: '/tmp/external-repo',
          nodeId: TEST_SELF_PEER_ID,
        });
      });

      const updatedTree = screen.getByTestId('mock-sidebar-project-tree');
      expect(updatedTree.getAttribute('data-project-path')).toBe('/tmp/external-repo');
      expect(updatedTree.getAttribute('data-reveal-path')).toBe('/tmp/external-repo');
    } finally {
      window.removeEventListener(FRIDAY_OPEN_FILES_WORKSPACE_EVENT, onOpen);
      window.removeEventListener(FRIDAY_REVEAL_DIRECTORY_IN_WORKSPACE_EVENT, onReveal);
    }
  });
});
