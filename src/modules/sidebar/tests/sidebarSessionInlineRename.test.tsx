import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import type { LLMProvider, WorkbenchNodeInfo, WorkbenchTask } from '@/shared/types';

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
let mockActiveNodeId = 'local';

const LOCAL_NODE: WorkbenchNodeInfo = {
  id: 'local',
  name: '本机',
  displayName: '本机',
  status: 'online',
  isLocal: true,
};

const REMOTE_NODE: WorkbenchNodeInfo = {
  id: 'node-win',
  name: 'Win工作机',
  displayName: 'Win工作机',
  url: 'https://10.10.24.218:3443',
  status: 'online',
  isLocal: false,
};

vi.mock('@/modules/tasks', () => ({
  useTasks: () => mockTasksContext,
  TaskFormModal: () => null,
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [LOCAL_NODE, REMOTE_NODE],
    activeNodeId: mockActiveNodeId,
    activeNode: mockActiveNodeId === 'node-win' ? REMOTE_NODE : LOCAL_NODE,
    setActiveNodeId: vi.fn(),
    isLoading: false,
    refreshNodes: vi.fn(async () => [LOCAL_NODE, REMOTE_NODE]),
    getSelfPairingInfo: vi.fn(),
    createNode: vi.fn(),
    updateNode: vi.fn(),
    deleteNode: vi.fn(),
    testNode: vi.fn(),
    getNodeLabel: (nodeId?: string | null) => (nodeId === 'node-win' ? 'Win工作机' : '本机'),
  }),
  NodeManagerModal: () => null,
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set<string>(),
}));

const { default: SidebarTaskList } = await import('@/modules/sidebar/SidebarTaskList');

function makeTask(overrides: Partial<WorkbenchTask> & Pick<WorkbenchTask, 'id' | 'title'>): WorkbenchTask {
  return {
    id: overrides.id,
    title: overrides.title,
    parentId: overrides.parentId,
    status: overrides.status ?? 'in_progress',
    priority: overrides.priority ?? 'medium',
    repos: overrides.repos ?? ['claudecodeui'],
    sessions: overrides.sessions ?? [
      { provider: 'codex', id: 'sess-codex-12345678', label: '原始会话名' },
    ],
    createdAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    checklist: { done: 0, total: 0 },
    taskDir: `/Users/wangjintao/workbench/tasks/${overrides.id}`,
    readmePath: `/Users/wangjintao/workbench/tasks/${overrides.id}/README.md`,
    files: [],
  };
}

function createContext(tasks: WorkbenchTask[], nodeId = 'local'): MockTasksContextValue {
  mockActiveNodeId = nodeId;
  const renameSession = vi.fn(
    async (taskId: string, sessionId: string, label: string, provider?: LLMProvider) => {
      const target = tasks.find((t) => t.id === taskId) ?? tasks[0];
      return {
        ...target,
        sessions: target.sessions.map((s) => {
          if (s.id !== sessionId || (provider && s.provider !== provider)) return s;
          return label.trim() ? { ...s, label: label.trim() } : { provider: s.provider, id: s.id };
        }),
      };
    },
  );
  return {
    tasks,
    localFridayTask: tasks.find((t) => t.id === '_friday') ?? null,
    activeNodeId: nodeId,
    availableRepos: [],
    workbenchRoot: '/Users/wangjintao/workbench',
    workbenchProjectId: 'wb',
    selectedTaskId: tasks[0]?.id ?? null,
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
    updateTask: vi.fn(),
    bindSession: vi.fn(),
    renameSession,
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
  mockActiveNodeId = 'local';
});

test('FRIDAY 2.0 sidebar project rows omit nested session lists and launch buttons while keeping Friday pinned pills clickable', () => {
  const friday = makeTask({
    id: '_friday',
    title: '星期五',
    sessions: [{ provider: 'agy', id: 'sess-friday-high', label: '星期五 · high' }],
  });
  const task = makeTask({
    id: 'task-rename',
    title: '项目行不挂会话',
    sessions: [{ provider: 'codex', id: 'sess-codex-12345678', label: '原始会话名' }],
  });
  mockTasksContext = createContext([friday, task]);

  const { container } = render(<SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />);

  // Project row does not render legacy nested sessions or session rename triggers.
  assert.ok(screen.getByText('项目行不挂会话'));
  assert.equal(Boolean(screen.queryByText('原始会话名')), false);
  assert.equal(Boolean(container.querySelector('[data-sidebar-session-row]')), false);
  assert.equal(Boolean(screen.queryByLabelText('编辑会话标题')), false);

  // Pinned Friday pill still opens Friday's session cleanly.
  fireEvent.click(screen.getByTestId('friday-session-pill-sess-friday-high'));
  assert.equal(mockTasksContext.workspaceActions.openTaskSession.mock.calls.length, 1);
  assert.equal(mockTasksContext.workspaceActions.openTaskSession.mock.calls[0]?.[0]?.id, 'sess-friday-high');
});
