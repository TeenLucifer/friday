import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { WorkbenchNodeInfo, WorkbenchTask } from '@/shared/types';

const mockGitStatus = vi.fn();
const mockGitBranches = vi.fn();

let mockNodes: WorkbenchNodeInfo[] = [];
let mockSidebarTasks: WorkbenchTask[] = [];
let mockRemoteSnapshot: {
  tasks: WorkbenchTask[];
  availableRepos: Array<{ name: string; path: string; projectId: string | null }>;
  workbenchRoot: string;
  workbenchProjectId: string | null;
  repoGitSummaries: Record<string, never>;
  isLoading: boolean;
  error: string | null;
  isOffline: boolean;
} = {
  tasks: [],
  availableRepos: [],
  workbenchRoot: 'D:\\friday-e2e-lab\\nodes\\b\\workbench',
  workbenchProjectId: 'wb-beta',
  repoGitSummaries: {},
  isLoading: false,
  error: null,
  isOffline: false,
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string | Record<string, unknown>) =>
      typeof fallback === 'string' ? fallback : _key,
  }),
}));

vi.mock('@/modules/nodes', () => ({
  isNodeOnline: (node: { isLocal?: boolean; status?: string }) => Boolean(node?.isLocal || node?.status === 'online'),
  useNodes: () => ({
    selfPeerId: 'local',
    nodes: mockNodes,
    onlineNodes: mockNodes.filter((n) => n.isLocal || n.status === 'online'),
    activeNodeId: 'local',
    activeNode: mockNodes[0] ?? null,
    setActiveNodeId: vi.fn(),
    isLocalNodeId: (nodeId?: string | null) => !nodeId || nodeId === 'local',
    isNodeOffline: (nodeId?: string | null) => {
      if (!nodeId || nodeId === 'local') return false;
      const matched = mockNodes.find((n) => n.id === nodeId);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
    isLoading: false,
    getNodeLabel: (id?: string | null) =>
      mockNodes.find((n) => n.id === (id || 'local'))?.displayName || id || 'local',
  }),
}));

beforeEach(() => {
  setCurrentSelfPeerId('local');
});

afterEach(() => {
  setCurrentSelfPeerId('');
});

vi.mock('@/modules/command-palette', () => ({
  usePaletteOps: () => ({
    register: () => () => {},
  }),
}));

vi.mock('@/modules/agents', () => ({
  useAgentsOptional: () => null,
}));

vi.mock('@/modules/group-chat', () => ({
  PixelBusyMatrix: () => null,
  resolveParticipantStatus: () => 'idle',
  useGroupChatOptional: () => null,
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: mockSidebarTasks,
    activeNodeId: 'local',
    focusedNodeId: 'local',
    availableRepos: [],
    workbenchRoot: '/local/workbench',
    workbenchProjectId: 'wb-local',
    selectedTaskId: null,
    setSelectedTaskId: vi.fn(),
    setFocusedTask: vi.fn(),
    snapshotsByNode: {
      local: {
        tasks: mockSidebarTasks,
        availableRepos: [],
        workbenchRoot: '/local/workbench',
        workbenchProjectId: 'wb-local',
        repoGitSummaries: {},
        isLoading: false,
        error: null,
        isOffline: false,
      },
      'node-e2e-beta': mockRemoteSnapshot,
    },
    getNodeSnapshot: (nodeId?: string | null) =>
      nodeId === 'node-e2e-beta'
        ? mockRemoteSnapshot
        : {
            tasks: mockSidebarTasks,
            availableRepos: [],
            workbenchRoot: '/local/workbench',
            workbenchProjectId: 'wb-local',
            repoGitSummaries: {},
            isLoading: false,
            error: null,
            isOffline: false,
          },
    activeRepoDrawer: null,
    openRepoDrawer: vi.fn(),
    toggleRepoDrawer: vi.fn(),
    toggleRepoByName: vi.fn(),
    repoGitSummaries: {},
    isLoading: false,
    isLoadingArchived: false,
    includeArchived: false,
    isActiveNodeOffline: false,
    error: null,
    refreshTasks: vi.fn(),
    loadArchivedTasks: vi.fn(),
    loadAllArchivedTasks: vi.fn(),
    createTask: vi.fn(),
    updateTask: vi.fn(),
    updateTaskStatus: vi.fn(),
    deleteTask: vi.fn(),
    workspaceActions: {
      openKanban: vi.fn(),
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
    },
  }),
  buildProjectContextMenuItems: () => [],
  openProjectGroupChatChannel: vi.fn(),
  ProjectActionConfirmModal: () => null,
  resolveProjectReadmePath: () => '',
  TaskDetailDrawer: () => null,
  TaskFormModal: () => null,
}));

vi.mock('@/modules/sidebar/SidebarProjectTree', () => ({
  default: (props: { uploadRootPath?: string }) => (
    <div data-testid="mock-project-tree" data-upload-root={props.uploadRootPath ?? ''} />
  ),
}));

vi.mock('@/shared/hooks/useActiveDockPanel', () => ({
  useActiveDockPanel: () => ({ component: 'kanban', panelId: 'kanban', sessionId: null, nodeId: 'local' }),
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set<string>(),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const originalApi = actual.api as Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...originalApi,
      git: {
        status: (...args: unknown[]) => mockGitStatus(...args),
        branches: (...args: unknown[]) => mockGitBranches(...args),
      },
    },
    fetchDeduplicatedGitStatus: async (
      projectId: string,
      repoPath?: string,
      nodeId?: string,
    ) => {
      const response = (await mockGitStatus(projectId, {}, repoPath, nodeId)) as Response;
      if (!response.ok) return null;
      return response.json();
    },
  };
});

const { default: SidebarTaskList } = await import('@/modules/sidebar/SidebarTaskList');
const { default: SidebarRepoFilesPanel } = await import('@/modules/sidebar/SidebarRepoFilesPanel');

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  mockGitStatus.mockReset();
  mockGitBranches.mockReset();
  mockNodes = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'node-e2e-beta', name: 'Node B', displayName: 'Node B', status: 'online', isLocal: false, platform: 'win32' },
  ];
  mockSidebarTasks = [];
  mockRemoteSnapshot = {
    tasks: [],
    availableRepos: [],
    workbenchRoot: 'D:\\friday-e2e-lab\\nodes\\b\\workbench',
    workbenchProjectId: 'wb-beta',
    repoGitSummaries: {},
    isLoading: false,
    error: null,
    isOffline: false,
  };
});

afterEach(() => {
  cleanup();
});

test('B10: SidebarTaskList accurately displays todo (待办) and in_review (待验收) statuses instead of forcing 进行中', () => {
  mockSidebarTasks = [
    {
      id: 'proj-todo',
      title: '待办项目',
      status: 'todo' as WorkbenchTask['status'],
      priority: 'medium',
      repos: [],
      sessions: [],
      checklist: { done: 0, total: 0 },
      artifacts: [],
      files: [],
      taskDir: '/local/workbench/tasks/proj-todo',
      readmePath: '/local/workbench/tasks/proj-todo/README.md',
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    },
    {
      id: 'proj-review',
      title: '待验收项目',
      status: 'in_review' as WorkbenchTask['status'],
      priority: 'medium',
      repos: [],
      sessions: [],
      checklist: { done: 0, total: 0 },
      artifacts: [],
      files: [],
      taskDir: '/local/workbench/tasks/proj-review',
      readmePath: '/local/workbench/tasks/proj-review/README.md',
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    },
  ];

  render(<SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />);

  const todoCard = screen.getByTestId('sidebar-task-card-proj-todo');
  const todoBtn = todoCard.querySelector('button');
  assert.ok(todoBtn?.getAttribute('title')?.includes('(待办)'));
  assert.equal(todoBtn?.getAttribute('title')?.includes('(进行中)'), false);

  const reviewCard = screen.getByTestId('sidebar-task-card-proj-review');
  const reviewBtn = reviewCard.querySelector('button');
  assert.ok(reviewBtn?.getAttribute('title')?.includes('(待验收)'));
});

test('B11 + B22: SidebarRepoFilesPanel passes workbench uploadRootPath and stops git polling + closes when remote node goes offline', async () => {
  mockGitStatus.mockResolvedValue(
    jsonResponse({ branch: 'main', modified: [], added: [], deleted: [], untracked: [] }),
  );
  mockGitBranches.mockResolvedValue(jsonResponse({ localBranches: ['main'], remoteBranches: [] }));

  const onClose = vi.fn();
  const t = ((key: string) => key) as never;
  const target = {
    name: '第二仓库 space',
    path: 'D:\\friday-e2e-lab\\nodes\\b\\workbench\\第二仓库 space',
    nodeId: 'node-e2e-beta',
  };

  const { rerender } = render(
    <SidebarRepoFilesPanel
      target={target}
      projects={[]}
      workbenchProjectId="wb-local"
      directoryRefreshVersion={0}
      width={280}
      onClose={onClose}
      t={t}
    />,
  );

  // B22: SidebarProjectTree receives the true DB root (`workbenchRoot`), NOT the sub-repo path.
  assert.equal(
    screen.getByTestId('mock-project-tree').getAttribute('data-upload-root'),
    'D:\\friday-e2e-lab\\nodes\\b\\workbench',
  );

  await waitFor(() => {
    assert.equal(mockGitStatus.mock.calls.length, 1);
  });
  assert.equal(onClose.mock.calls.length, 0);

  // B11: Transition node-e2e-beta to offline -> panel closes immediately and fires ZERO extra git status calls on window focus.
  mockNodes = [
    mockNodes[0]!,
    { ...mockNodes[1]!, status: 'offline' },
  ];
  mockGitStatus.mockClear();

  rerender(
    <SidebarRepoFilesPanel
      target={target}
      projects={[]}
      workbenchProjectId="wb-local"
      directoryRefreshVersion={0}
      width={280}
      onClose={onClose}
      t={t}
    />,
  );

  await waitFor(() => {
    assert.equal(onClose.mock.calls.length, 1);
  });
  fireEvent(window, new Event('focus'));
  assert.equal(mockGitStatus.mock.calls.length, 0);
});
