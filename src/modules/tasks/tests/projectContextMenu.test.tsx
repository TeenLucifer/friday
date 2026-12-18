import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import {
  FRIDAY_REVEAL_DIRECTORY_IN_WORKSPACE_EVENT,
  __resetFilesWorkspaceNavForTests,
} from '@/shared/filesWorkspaceNav';
import {
  buildProjectContextMenuItems,
  resolveProjectReadmePath,
} from '@/modules/tasks/projectContextMenu';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { GroupChannelSummary, WorkbenchNodeInfo, WorkbenchTask } from '@/shared/types';

const mockOpenGroupChat = vi.fn();
const mockRefreshChannels = vi.fn();
const mockOpenRepoDrawer = vi.fn();
const mockToggleRepoDrawer = vi.fn();
const mockOpenTaskFile = vi.fn();
const mockOpenKanban = vi.fn();
const mockSetSelectedTaskId = vi.fn();
const mockSetFocusedTask = vi.fn();
const mockCreateTask = vi.fn();
const mockUpdateTask = vi.fn();
const mockUpdateTaskStatus = vi.fn();
const mockDeleteTask = vi.fn();
const mockRefreshTasks = vi.fn();
const mockOpenProjectGroupChatApi = vi.fn();

let mockChannels: GroupChannelSummary[] = [];
let mockNodes: WorkbenchNodeInfo[] = [];
let mockLocalTasks: WorkbenchTask[] = [];
let mockWinTasks: WorkbenchTask[] = [];
let mockWinOffline = false;

vi.mock('@/modules/nodes', () => ({
  isNodeOnline: (node: { isLocal?: boolean; status?: string }) => Boolean(node?.isLocal || node?.status === 'online'),
  useNodes: () => ({
    selfPeerId: 'local',
    nodes: mockNodes,
    onlineNodes: mockNodes.filter((node) => node.isLocal || node.status === 'online'),
    activeNodeId: 'local',
    activeNode: mockNodes[0]!,
    setActiveNodeId: vi.fn(),
    isLocalNodeId: (nodeId?: string | null) => !nodeId || nodeId === 'local',
    isNodeOffline: (nodeId?: string | null) => {
      if (!nodeId || nodeId === 'local') return false;
      const matched = mockNodes.find((node) => node.id === nodeId);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
    isLoading: false,
    refreshNodes: vi.fn(),
  }),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...(actual.api as Record<string, unknown>),
      agents: {
        list: vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ agents: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      },
      tasks: {
        openProjectGroupChat: (...args: unknown[]) => mockOpenProjectGroupChatApi(...args),
      },
    },
  };
});

vi.mock('@/modules/group-chat', () => ({
  AGENT_POKEMON_POOL: [{ id: 1, name: '妙蛙种子', englishName: 'Bulbasaur', src: '/avatars/pokemon/1.png', bgClass: '', ringClass: '', fallbackTextClass: '' }],
  FRIDAY_POKEMON: { id: 493, name: '阿尔宙斯', englishName: 'Arceus', src: '/avatars/pokemon/493.png', bgClass: '', ringClass: '', fallbackTextClass: '' },
  PixelBusyMatrix: () => <span data-testid="mock-busy-matrix" />,
  PokemonAvatar: ({ label }: { label?: string }) => <span>{label ?? 'poke'}</span>,
  ProjectAvatar: ({ label }: { label?: string }) => <span>{label ?? 'proj'}</span>,
  useGroupChatOptional: () => ({
    channels: mockChannels,
    members: [],
    openGroupChat: mockOpenGroupChat,
    refreshChannels: mockRefreshChannels,
  }),
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set<string>(),
}));

const buildMockTasksContext = () => ({
  tasks: mockLocalTasks,
  activeNodeId: 'local',
  focusedNodeId: 'local',
  snapshotsByNode: {
    local: {
      tasks: mockLocalTasks,
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: null,
      repoGitSummaries: {},
      isLoading: false,
      error: null,
      isOffline: false,
    },
    'node-win': {
      tasks: mockWinTasks,
      availableRepos: [],
      workbenchRoot: 'D:/workbench',
      workbenchProjectId: null,
      repoGitSummaries: {},
      isLoading: false,
      error: null,
      isOffline: mockWinOffline,
    },
  },
  getNodeSnapshot: (nid?: string | null) =>
    nid === 'node-win'
      ? {
          tasks: mockWinTasks,
          availableRepos: [],
          workbenchRoot: 'D:/workbench',
          workbenchProjectId: null,
          repoGitSummaries: {},
          isLoading: false,
          error: null,
          isOffline: mockWinOffline,
        }
      : {
          tasks: mockLocalTasks,
          availableRepos: [],
          workbenchRoot: '/workbench',
          workbenchProjectId: null,
          repoGitSummaries: {},
          isLoading: false,
          error: null,
          isOffline: false,
        },
  availableRepos: [],
  workbenchRoot: '/workbench',
  selectedTaskId: null,
  setSelectedTaskId: mockSetSelectedTaskId,
  setFocusedTask: mockSetFocusedTask,
  activeRepoDrawer: null,
  openRepoDrawer: mockOpenRepoDrawer,
  toggleRepoDrawer: mockToggleRepoDrawer,
  toggleRepoByName: vi.fn(),
  repoGitSummaries: {},
  isLoading: false,
  isLoadingArchived: false,
  includeArchived: true,
  isActiveNodeOffline: false,
  error: null,
  refreshTasks: mockRefreshTasks,
  loadArchivedTasks: vi.fn(),
  loadAllArchivedTasks: vi.fn(),
  createTask: mockCreateTask,
  updateTask: mockUpdateTask,
  updateTaskStatus: mockUpdateTaskStatus,
  deleteTask: mockDeleteTask,
  workspaceActions: {
    openKanban: mockOpenKanban,
    openTaskFile: mockOpenTaskFile,
    openTaskSession: vi.fn(),
    launchTaskTerminal: vi.fn(),
  },
});

vi.mock('@/modules/tasks/context/TasksContext', () => ({
  useTasks: () => buildMockTasksContext(),
}));

vi.mock('@/modules/tasks/TaskDetailDrawer', () => ({
  default: ({ task, activeNodeId, onClose }: { task: WorkbenchTask; activeNodeId?: string; onClose: () => void }) => (
    <aside data-testid="mock-project-detail-drawer" data-task-id={task.id} data-node-id={activeNodeId}>
      <span>{task.title}</span>
      <button type="button" onClick={onClose}>关闭</button>
    </aside>
  ),
}));

vi.mock('@/modules/tasks/TaskFormModal', () => ({
  default: ({
    initialTask,
    defaultParentId,
    nodeId,
    onClose,
    onSubmit,
  }: {
    initialTask?: WorkbenchTask | null;
    defaultParentId?: string | null;
    nodeId?: string;
    onClose: () => void;
    onSubmit: (values: { title: string; parentId?: string | null; status: 'in_progress' | 'todo'; repos: string[] }) => Promise<unknown>;
  }) => (
    <div
      data-testid="mock-task-form-modal"
      data-mode={initialTask ? 'edit' : 'create'}
      data-task-id={initialTask?.id ?? ''}
      data-parent-id={defaultParentId ?? ''}
      data-node-id={nodeId ?? ''}
    >
      <button
        type="button"
        data-testid="mock-task-form-submit"
        onClick={() =>
          void onSubmit({
            title: initialTask ? `${initialTask.title}-已更新` : '新子任务',
            parentId: defaultParentId ?? null,
            status: initialTask ? 'in_progress' : 'todo',
            repos: [],
          }).then(onClose)
        }
      >
        提交
      </button>
      <button type="button" onClick={onClose}>取消</button>
    </div>
  ),
}));

const { default: KanbanBoard } = await import('@/modules/tasks/KanbanBoard');

function makeTask(overrides: Partial<WorkbenchTask> & Pick<WorkbenchTask, 'id' | 'title' | 'status'>): WorkbenchTask {
  return {
    nodeId: 'local',
    priority: 'medium',
    repos: [],
    sessions: [],
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    checklist: { done: 0, total: 0 },
    taskDir: `/workbench/tasks/${overrides.id}`,
    readmePath: `/workbench/tasks/${overrides.id}/README.md`,
    files: [],
    ...overrides,
  };
}

beforeEach(() => {
  setCurrentSelfPeerId('local');
  mockOpenGroupChat.mockReset();
  mockRefreshChannels.mockReset().mockResolvedValue(undefined);
  mockOpenRepoDrawer.mockReset();
  mockToggleRepoDrawer.mockReset();
  mockOpenTaskFile.mockReset();
  mockOpenKanban.mockReset();
  mockSetSelectedTaskId.mockReset();
  mockSetFocusedTask.mockReset();
  mockCreateTask.mockReset().mockResolvedValue({ id: 'created-sub' });
  mockUpdateTask.mockReset().mockResolvedValue({});
  mockUpdateTaskStatus.mockReset().mockResolvedValue({});
  mockDeleteTask.mockReset().mockResolvedValue(undefined);
  mockRefreshTasks.mockReset().mockResolvedValue(undefined);
  mockOpenProjectGroupChatApi.mockReset().mockResolvedValue(
    new Response(JSON.stringify({ ok: true, channel: { id: 'project:win-created-uuid' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  );

  mockWinOffline = false;
  mockNodes = [
    { id: 'local', displayName: 'MacBook', platform: 'darwin', status: 'online', isLocal: true },
    { id: 'node-win', displayName: 'Win工作机', platform: 'win32', status: 'online', isLocal: false },
  ];
  mockChannels = [
    {
      id: 'project:mac-alpha-uuid',
      kind: 'group',
      title: 'Alpha · 项目群',
      projectNodeId: 'local',
      projectId: 'proj-alpha',
      participants: [],
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:00.000Z',
      lastMessageSortKey: null,
      lastMessagePreview: null,
      lastMessageAt: null,
      lastSenderName: null,
      unreadCount: 0,
    },
  ];
  mockLocalTasks = [
    makeTask({ id: 'proj-alpha', title: 'Alpha 项目', status: 'in_progress' }),
    makeTask({ id: 'proj-old', title: '历史归档项目', status: 'archived' }),
  ];
  mockWinTasks = [
    makeTask({
      id: 'win-proj',
      title: 'Win 训练项目',
      status: 'in_progress',
      nodeId: 'node-win',
      taskDir: 'D:\\workbench\\tasks\\win-proj',
      readmePath: '',
    }),
    makeTask({
      id: 'win-archived',
      title: 'Win 已归档项目',
      status: 'archived',
      nodeId: 'node-win',
      taskDir: 'D:\\workbench\\tasks\\win-archived',
    }),
  ];
});

afterEach(() => {
  cleanup();
  setCurrentSelfPeerId('');
});

test('buildProjectContextMenuItems differentiates active vs archived projects and disables offline remote writes', () => {
  const noop = () => undefined;
  const handlers = {
    onOpenGroupChat: noop,
    onOpenDetail: noop,
    onOpenDirectory: noop,
    onOpenReadme: noop,
    onEditProject: noop,
    onCreateSubtask: noop,
    onRequestArchive: noop,
    onRequestRestore: noop,
    onRequestDelete: noop,
  };

  assert.equal(
    resolveProjectReadmePath({ taskDir: 'D:\\workbench\\tasks\\win-proj', readmePath: '' }),
    'D:\\workbench\\tasks\\win-proj\\README.md',
  );

  const activeItems = buildProjectContextMenuItems(
    { task: mockWinTasks[0]!, nodeId: 'node-win' },
    handlers,
  );
  assert.deepEqual(
    activeItems.filter((item) => item.type !== 'separator').map((item) => item.id),
    ['open-group-chat', 'open-detail', 'open-dir', 'edit-project', 'create-subtask', 'archive-project', 'delete-project'],
  );

  const offlineUncachedItems = buildProjectContextMenuItems(
    { task: mockWinTasks[0]!, nodeId: 'node-win' },
    { ...handlers, isNodeOffline: true, hasCachedGroupChat: false },
  );
  for (const id of ['open-group-chat', 'open-dir', 'edit-project', 'create-subtask', 'archive-project', 'delete-project']) {
    const entry = offlineUncachedItems.find((item) => item.id === id);
    assert.ok(entry && entry.type !== 'separator' && entry.type !== 'label');
    assert.equal(entry.disabled, true, `Expected ${id} disabled when node is offline without cached channel`);
  }

  const offlineCachedItems = buildProjectContextMenuItems(
    { task: mockWinTasks[0]!, nodeId: 'node-win' },
    { ...handlers, isNodeOffline: true, hasCachedGroupChat: true },
  );
  const cachedGroupItem = offlineCachedItems.find((item) => item.id === 'open-group-chat');
  assert.ok(cachedGroupItem && cachedGroupItem.type !== 'separator' && cachedGroupItem.type !== 'label');
  assert.equal(Boolean(cachedGroupItem.disabled), false);

  const archivedItems = buildProjectContextMenuItems(
    { task: mockWinTasks[1]!, nodeId: 'node-win', isArchived: true },
    handlers,
  );
  assert.deepEqual(
    archivedItems.filter((item) => item.type !== 'separator').map((item) => item.id),
    ['open-group-chat', 'open-detail', 'open-dir', 'restore-project', 'delete-project'],
  );
  const restoreItem = archivedItems.find((item) => item.id === 'restore-project');
  assert.ok(restoreItem && restoreItem.type !== 'separator' && restoreItem.type !== 'label');
  assert.equal(restoreItem.label, '取消归档');
  const deleteItem = archivedItems.find((item) => item.id === 'delete-project');
  assert.ok(deleteItem && deleteItem.type !== 'separator' && deleteItem.type !== 'label');
  assert.equal(deleteItem.danger, true);
});

test('KanbanBoard right-click menu works on active & archived cards across nodes with edit, directory, confirm delete, and Shift escape hatch', async () => {
  render(<KanbanBoard embedded externalSelectedNodeIds={['local', 'node-win']} />);

  const winCard = document.querySelector('[data-kanban-card="win-proj"]') as HTMLElement;
  assert.ok(winCard);

  // Shift+Right-Click does not open custom menu.
  fireEvent.contextMenu(winCard, { clientX: 200, clientY: 160, shiftKey: true });
  assert.equal(screen.queryByTestId('kanban-project-context-menu'), null);

  // Right-click Win card -> Open project directory dispatches workspace Files reveal with `nodeId: 'node-win'`.
  __resetFilesWorkspaceNavForTests();
  const revealed: Array<{ name: string; path: string; nodeId?: string }> = [];
  const onReveal = (event: Event) => {
    const detail = (event as CustomEvent<{ name: string; path: string; nodeId?: string }>).detail;
    if (detail) revealed.push(detail);
  };
  window.addEventListener(FRIDAY_REVEAL_DIRECTORY_IN_WORKSPACE_EVENT, onReveal);
  try {
    fireEvent.contextMenu(winCard, { clientX: 200, clientY: 160 });
    fireEvent.click(within(screen.getByTestId('kanban-project-context-menu')).getByText('打开项目目录'));
    assert.equal(revealed.length, 1);
    assert.equal(revealed[0]?.nodeId, 'node-win');
  } finally {
    window.removeEventListener(FRIDAY_REVEAL_DIRECTORY_IN_WORKSPACE_EVENT, onReveal);
  }

  // Right-click Win card -> Edit project opens TaskFormModal in edit mode and forwards `node-win`.
  fireEvent.contextMenu(winCard, { clientX: 200, clientY: 160 });
  fireEvent.click(within(screen.getByTestId('kanban-project-context-menu')).getByText('编辑项目信息'));
  const editModal = screen.getByTestId('mock-task-form-modal');
  assert.equal(editModal.getAttribute('data-mode'), 'edit');
  assert.equal(editModal.getAttribute('data-task-id'), 'win-proj');
  assert.equal(editModal.getAttribute('data-node-id'), 'node-win');
  fireEvent.click(screen.getByTestId('mock-task-form-submit'));
  await waitFor(() => {
    assert.equal(mockUpdateTask.mock.calls.length, 1);
  });
  assert.equal(mockUpdateTask.mock.calls[0]?.[0], 'win-proj');
  assert.equal(mockUpdateTask.mock.calls[0]?.[2], 'node-win');

  // Right-click Win card -> Enter uncached project group chat calls API with `node-win` and opens channel.
  fireEvent.contextMenu(winCard, { clientX: 200, clientY: 160 });
  fireEvent.click(within(screen.getByTestId('kanban-project-context-menu')).getByText('进入项目群'));
  await waitFor(() => {
    assert.equal(mockOpenProjectGroupChatApi.mock.calls.length, 1);
    assert.equal(mockOpenGroupChat.mock.calls.length, 1);
  });
  assert.deepEqual(mockOpenProjectGroupChatApi.mock.calls[0], ['win-proj', 'node-win']);
  assert.equal(mockOpenGroupChat.mock.calls[0]?.[0], 'project:win-created-uuid');

  // Expand archived section on KanbanBoard -> Right-click archived card & confirm delete with `node-win`.
  fireEvent.click(screen.getByTestId('kanban-archived-toggle'));
  const archivedCard = screen.getByTestId('kanban-archived-card-win-archived');
  fireEvent.contextMenu(archivedCard, { clientX: 240, clientY: 280 });
  fireEvent.click(within(screen.getByTestId('kanban-project-context-menu')).getByText('删除项目'));
  fireEvent.click(screen.getByTestId('project-context-confirm-modal-confirm'));
  await waitFor(() => {
    assert.equal(mockDeleteTask.mock.calls.length, 1);
  });
  assert.deepEqual(mockDeleteTask.mock.calls[0], ['win-archived', 'node-win']);
});
