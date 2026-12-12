import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import SidebarTaskList from '@/modules/sidebar/SidebarTaskList';
import type { GroupChannelSummary, WorkbenchNodeInfo, WorkbenchTask } from '@/shared/types';

const mockOpenGroupChat = vi.fn();
const mockRefreshChannels = vi.fn();
const mockOpenRepoDrawer = vi.fn();
const mockOpenTaskFile = vi.fn();
const mockOpenKanban = vi.fn();
const mockSetSelectedTaskId = vi.fn();
const mockSetFocusedTask = vi.fn();
const mockCreateTask = vi.fn();
const mockUpdateTask = vi.fn();
const mockDeleteTask = vi.fn();

let mockChannels: GroupChannelSummary[] = [];
let mockNodes: WorkbenchNodeInfo[] = [];
let mockLocalTasks: WorkbenchTask[] = [];
let mockWinTasks: WorkbenchTask[] = [];

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: mockNodes,
    activeNodeId: 'local',
    activeNode: mockNodes[0]!,
    setActiveNodeId: vi.fn(),
    isLoading: false,
    refreshNodes: vi.fn(),
  }),
}));

vi.mock('@/modules/group-chat', () => ({
  AGENT_POKEMON_POOL: [{ id: 1, name: '妙蛙种子', englishName: 'Bulbasaur', src: '/avatars/pokemon/1.png', bgClass: '', ringClass: '', fallbackTextClass: '' }],
  FRIDAY_POKEMON: { id: 493, name: '阿尔宙斯', englishName: 'Arceus', src: '/avatars/pokemon/493.png', bgClass: '', ringClass: '', fallbackTextClass: '' },
  PixelBusyMatrix: () => <span data-testid="mock-busy-matrix" />,
  resolveParticipantStatus: () => null,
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

vi.mock('@/modules/tasks', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useTasks: () => ({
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
          isOffline: false,
        },
      },
      availableRepos: [],
      workbenchRoot: '/workbench',
      selectedTaskId: null,
      setSelectedTaskId: mockSetSelectedTaskId,
      setFocusedTask: mockSetFocusedTask,
      activeRepoDrawer: null,
      openRepoDrawer: mockOpenRepoDrawer,
      toggleRepoDrawer: mockOpenRepoDrawer,
      toggleRepoByName: vi.fn(),
      repoGitSummaries: {},
      isLoading: false,
      isLoadingArchived: false,
      includeArchived: true,
      isActiveNodeOffline: false,
      error: null,
      refreshTasks: vi.fn(),
      loadArchivedTasks: vi.fn(),
      loadAllArchivedTasks: vi.fn(),
      createTask: mockCreateTask,
      updateTask: mockUpdateTask,
      deleteTask: mockDeleteTask,
      workspaceActions: {
        openKanban: mockOpenKanban,
        openTaskFile: mockOpenTaskFile,
        openTaskSession: vi.fn(),
        launchTaskTerminal: vi.fn(),
      },
    }),
    TaskDetailDrawer: () => null,
    TaskFormModal: ({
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
        data-testid="mock-sidebar-task-form-modal"
        data-mode={initialTask ? 'edit' : 'create'}
        data-task-id={initialTask?.id ?? ''}
        data-parent-id={defaultParentId ?? ''}
        data-node-id={nodeId ?? ''}
      >
        <button
          type="button"
          data-testid="mock-sidebar-task-form-submit"
          onClick={() =>
            void onSubmit({
              title: initialTask ? `${initialTask.title}-编辑` : '新子任务',
              parentId: defaultParentId ?? null,
              status: initialTask ? 'in_progress' : 'todo',
              repos: [],
            }).then(onClose)
          }
        >
          提交
        </button>
      </div>
    ),
  };
});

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
  mockOpenGroupChat.mockReset();
  mockRefreshChannels.mockReset().mockResolvedValue(undefined);
  mockOpenRepoDrawer.mockReset();
  mockOpenTaskFile.mockReset();
  mockOpenKanban.mockReset();
  mockSetSelectedTaskId.mockReset();
  mockSetFocusedTask.mockReset();
  mockCreateTask.mockReset().mockResolvedValue({ id: 'created-sub' });
  mockUpdateTask.mockReset().mockResolvedValue({});
  mockDeleteTask.mockReset().mockResolvedValue(undefined);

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
});

test('SidebarTaskList right-click menu supports cross-node Win actions, subtask modal, and 2-step confirm archive/restore/delete', async () => {
  render(<SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />);

  // 1. Right-click local active project -> Enter cached project group chat immediately.
  fireEvent.contextMenu(screen.getByTestId('sidebar-task-card-proj-alpha'), { clientX: 80, clientY: 120 });
  fireEvent.click(within(screen.getByTestId('sidebar-project-context-menu')).getByText('进入项目群'));
  await waitFor(() => {
    assert.equal(mockOpenGroupChat.mock.calls.length, 1);
  });
  assert.equal(mockOpenGroupChat.mock.calls[0]?.[0], 'project:mac-alpha-uuid');

  // 2. Right-click remote Win project -> omits low-frequency 查看 README, opens project directory with `node-win`.
  const winRow = screen.getByTestId('sidebar-task-card-win-proj');
  fireEvent.contextMenu(winRow, { clientX: 90, clientY: 160 });
  const winMenu = screen.getByTestId('sidebar-project-context-menu');
  assert.equal(within(winMenu).queryByText('查看 README'), null);
  fireEvent.click(within(winMenu).getByText('打开项目目录'));
  assert.equal(mockOpenRepoDrawer.mock.calls.at(-1)?.[0]?.nodeId, 'node-win');

  // 3. Right-click remote Win project -> New Subtask prebinds `parentId: 'win-proj'` and submits to `node-win`.
  fireEvent.contextMenu(winRow, { clientX: 90, clientY: 160 });
  fireEvent.click(within(screen.getByTestId('sidebar-project-context-menu')).getByText('新建子任务'));
  const modal = screen.getByTestId('mock-sidebar-task-form-modal');
  assert.equal(modal.getAttribute('data-mode'), 'create');
  assert.equal(modal.getAttribute('data-parent-id'), 'win-proj');
  assert.equal(modal.getAttribute('data-node-id'), 'node-win');
  fireEvent.click(screen.getByTestId('mock-sidebar-task-form-submit'));
  await waitFor(() => {
    assert.equal(mockCreateTask.mock.calls.length, 1);
  });
  assert.equal(mockCreateTask.mock.calls[0]?.[0]?.parentId, 'win-proj');
  assert.equal(mockCreateTask.mock.calls[0]?.[1], 'node-win');

  // 4. Right-click remote Win project -> Archive requires 2-step confirm and forwards `node-win`.
  fireEvent.contextMenu(winRow, { clientX: 90, clientY: 160 });
  fireEvent.click(within(screen.getByTestId('sidebar-project-context-menu')).getByText('归档项目'));
  assert.ok(screen.getByTestId('project-context-confirm-modal').querySelector('[data-confirm-kind="archive"]'));
  assert.equal(mockUpdateTask.mock.calls.length, 0);
  fireEvent.click(screen.getByTestId('project-context-confirm-modal-confirm'));
  await waitFor(() => {
    assert.equal(mockUpdateTask.mock.calls.length, 1);
  });
  assert.deepEqual(mockUpdateTask.mock.calls[0], ['win-proj', { status: 'archived' }, 'node-win']);

  // 5. Expand Win node's archived projects -> Restore & Delete remote Win archived project with 2-step confirm.
  fireEvent.click(screen.getByTestId('projects-node-archived-toggle-node-win'));
  const archivedWinRow = screen.getByTestId('sidebar-task-card-win-archived');
  fireEvent.contextMenu(archivedWinRow, { clientX: 100, clientY: 220 });
  const archivedMenu = screen.getByTestId('sidebar-project-context-menu');
  assert.equal(within(archivedMenu).queryByText('新建子任务'), null);
  fireEvent.click(within(archivedMenu).getByText('取消归档'));
  fireEvent.click(screen.getByTestId('project-context-confirm-modal-confirm'));
  await waitFor(() => {
    assert.equal(mockUpdateTask.mock.calls.length, 2);
  });
  assert.deepEqual(mockUpdateTask.mock.calls[1], ['win-archived', { status: 'in_progress' }, 'node-win']);

  fireEvent.contextMenu(archivedWinRow, { clientX: 100, clientY: 220 });
  fireEvent.click(within(screen.getByTestId('sidebar-project-context-menu')).getByText('删除项目'));
  fireEvent.click(screen.getByTestId('project-context-confirm-modal-confirm'));
  await waitFor(() => {
    assert.equal(mockDeleteTask.mock.calls.length, 1);
  });
  assert.deepEqual(mockDeleteTask.mock.calls[0], ['win-archived', 'node-win']);
});
