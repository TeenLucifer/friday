import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import type { WorkbenchNodeInfo, WorkbenchTask } from '@/shared/types';

type MockTasksContextValue = {
  tasks: WorkbenchTask[];
  localFridayTask: WorkbenchTask | null;
  activeNodeId: string;
  availableRepos: Array<{ name: string; path: string; projectId: string | null }>;
  workbenchRoot: string;
  workbenchProjectId: string | null;
  selectedTaskId: string | null;
  setSelectedTaskId: ReturnType<typeof vi.fn>;
  setFocusedTask: ReturnType<typeof vi.fn>;
  activeRepoDrawer: null;
  openRepoDrawer: ReturnType<typeof vi.fn>;
  toggleRepoDrawer: ReturnType<typeof vi.fn>;
  repoGitSummaries: Record<string, never>;
  isLoading: boolean;
  isActiveNodeOffline: boolean;
  error: string | null;
  refreshTasks: ReturnType<typeof vi.fn>;
  createTask: ReturnType<typeof vi.fn>;
  updateTask: ReturnType<typeof vi.fn>;
  bindSession: ReturnType<typeof vi.fn>;
  renameSession: ReturnType<typeof vi.fn>;
  unbindSession: ReturnType<typeof vi.fn>;
  deleteTask: ReturnType<typeof vi.fn>;
  workspaceActions: {
    openKanban: ReturnType<typeof vi.fn>;
    openTaskFile: ReturnType<typeof vi.fn>;
    openTaskSession: ReturnType<typeof vi.fn>;
    launchTaskTerminal: ReturnType<typeof vi.fn>;
    syncSessionTabTitle: ReturnType<typeof vi.fn>;
  };
  registerWorkspaceActions: ReturnType<typeof vi.fn>;
};

let mockTasksContext: MockTasksContextValue;

const LOCAL_NODE: WorkbenchNodeInfo = {
  id: 'local',
  name: '本机',
  displayName: '本机',
  status: 'online',
  isLocal: true,
};

vi.mock('@/modules/tasks', () => ({
  useTasks: () => mockTasksContext,
  TaskFormModal: () => null,
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [LOCAL_NODE],
    activeNodeId: 'local',
    activeNode: LOCAL_NODE,
    setActiveNodeId: vi.fn(),
    isLoading: false,
    refreshNodes: vi.fn(async () => [LOCAL_NODE]),
    getSelfPairingInfo: vi.fn(),
    createNode: vi.fn(),
    updateNode: vi.fn(),
    deleteNode: vi.fn(),
    testNode: vi.fn(),
    getNodeLabel: () => '本机',
  }),
  NodeManagerModal: () => null,
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set<string>(),
}));

const { default: SidebarTaskList } = await import('@/modules/sidebar/SidebarTaskList');

function makeTask(overrides: Partial<WorkbenchTask> & Pick<WorkbenchTask, 'id' | 'title' | 'status'>): WorkbenchTask {
  return {
    id: overrides.id,
    title: overrides.title,
    parentId: overrides.parentId,
    status: overrides.status,
    priority: overrides.priority ?? 'medium',
    repos: overrides.repos ?? ['claudecodeui'],
    sessions: overrides.sessions ?? [{ provider: 'agy', id: `sess-${overrides.id}`, label: `${overrides.title} 会话` }],
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    checklist: { done: 0, total: 0 },
    taskDir: `/Users/wangjintao/workbench/tasks/${overrides.id}`,
    readmePath: `/Users/wangjintao/workbench/tasks/${overrides.id}/README.md`,
    files: [],
  };
}

function createContext(tasks: WorkbenchTask[], updateTaskImpl?: (...args: unknown[]) => unknown): MockTasksContextValue {
  return {
    tasks,
    localFridayTask: tasks.find((t) => t.id === '_friday') ?? null,
    activeNodeId: 'local',
    availableRepos: [],
    workbenchRoot: '/Users/wangjintao/workbench',
    workbenchProjectId: 'wb',
    selectedTaskId: 'parent-1',
    setSelectedTaskId: vi.fn(),
    setFocusedTask: vi.fn(),
    activeRepoDrawer: null,
    openRepoDrawer: vi.fn(),
    toggleRepoDrawer: vi.fn(),
    repoGitSummaries: {},
    isLoading: false,
    isActiveNodeOffline: false,
    error: null,
    refreshTasks: vi.fn(),
    createTask: vi.fn(),
    updateTask: vi.fn(updateTaskImpl ?? (async () => tasks[0])),
    bindSession: vi.fn(),
    renameSession: vi.fn(),
    unbindSession: vi.fn(),
    deleteTask: vi.fn(),
    workspaceActions: {
      openKanban: vi.fn(),
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
      syncSessionTabTitle: vi.fn(),
    },
    registerWorkspaceActions: vi.fn(() => () => undefined),
  };
}

afterEach(() => {
  cleanup();
});

test('SidebarTaskList toggles parent status in one click without blue dot, collapsing, or showing toggle on _friday', async () => {
  const friday = makeTask({ id: '_friday', title: '星期五', status: 'in_progress' });
  const parent = makeTask({ id: 'parent-1', title: '父任务一', status: 'in_progress' });
  const subActive = makeTask({ id: 'sub-1', title: '进行中子任务', status: 'in_progress', parentId: 'parent-1', sessions: [] });
  const subDone = makeTask({ id: 'sub-2', title: '已完成子任务', status: 'done', parentId: 'parent-1', sessions: [] });
  const doneParent = makeTask({ id: 'done-1', title: '归档父任务', status: 'done' });
  mockTasksContext = createContext([friday, parent, subActive, subDone, doneParent]);

  const { container } = render(
    <SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />,
  );

  // _friday must NOT render a status toggle button, and active tasks must NOT render resting blue status dots.
  assert.equal(container.querySelector('[data-task-status-toggle="_friday"]'), null);
  assert.equal(container.querySelector('.bg-blue-500'), null);
  // Subtask progress count stays visible on the parent row without rendering separate subtask rows.
  assert.ok(screen.getByText('1/2'));
  assert.equal(container.querySelector('[data-subtasks-of="parent-1"]'), null);

  // Project rows omit legacy nested session lists; clicking hover status toggle marks done without focusing/selecting.
  assert.equal(screen.queryByText('父任务一 会话'), null);
  const parentToggle = screen.getByRole('button', { name: '将「父任务一」标记为已完成' });
  assert.equal(parentToggle.getAttribute('title'), '点击标记为已完成');
  fireEvent.click(parentToggle);

  await waitFor(() => {
    assert.deepEqual(mockTasksContext.updateTask.mock.calls[0], ['parent-1', { status: 'done' }]);
  });
  assert.equal(mockTasksContext.setFocusedTask.mock.calls.length, 0);
  assert.equal(mockTasksContext.setSelectedTaskId.mock.calls.length, 0);

  // Done parent inside archive section can be restored to in_progress without expanding its collapsed card.
  fireEvent.click(screen.getByRole('button', { name: /已归档/ }));
  assert.equal(screen.queryByText('归档父任务 会话'), null);
  const doneToggle = screen.getByRole('button', { name: '将「归档父任务」恢复为进行中' });
  assert.equal(doneToggle.getAttribute('title'), '点击恢复为进行中');
  fireEvent.click(doneToggle);

  await waitFor(() => {
    assert.deepEqual(mockTasksContext.updateTask.mock.calls[1], ['done-1', { status: 'in_progress' }]);
  });
  assert.equal(screen.queryByText('归档父任务 会话'), null);
});

test('SidebarTaskList ignores rapid duplicate clicks while a task status update is in flight', async () => {
  let resolveUpdate!: () => void;
  const parent = makeTask({ id: 'parent-1', title: '防连点任务', status: 'in_progress' });
  mockTasksContext = createContext(
    [parent],
    () => new Promise<WorkbenchTask>((resolve) => {
      resolveUpdate = () => resolve({ ...parent, status: 'done' });
    }),
  );

  render(<SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />);

  const toggle = screen.getByRole('button', { name: '将「防连点任务」标记为已完成' });
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  assert.equal(mockTasksContext.updateTask.mock.calls.length, 1);

  resolveUpdate();
  await waitFor(() => {
    assert.equal((toggle as HTMLButtonElement).disabled, false);
  });
});
