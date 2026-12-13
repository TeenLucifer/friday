import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import KanbanBoard from '@/modules/tasks/KanbanBoard';
import TaskDetailDrawer from '@/modules/tasks/TaskDetailDrawer';
import TaskFormModal from '@/modules/tasks/TaskFormModal';
import type * as TaskBoardApi from '@/modules/tasks/utils/taskBoardApi';
import type { ExtendedWorkbenchTask, TaskAgentRecord } from '@/modules/tasks/utils/taskBoardApi';
import type { WorkbenchNodeInfo } from '@/shared/types';

const mockNodesState = vi.hoisted(() => ({
  selfPeerId: 'peer-mac-local',
  activeNodeId: 'peer-mac-local',
  nodes: [
    { id: 'peer-mac-local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'peer-linux-xiaoxin', name: '小新', displayName: '小新', status: 'online', isLocal: false, platform: 'linux' },
  ] as WorkbenchNodeInfo[],
  mirroredNodes: [] as WorkbenchNodeInfo[],
  setActiveNodeId: vi.fn(),
  isNodeOffline: () => false,
}));

const mockGroupChat = vi.hoisted(() => ({
  channels: [
    {
      id: 'project:proj-alpha',
      type: 'project',
      name: 'Alpha 项目群',
      projectId: 'proj-alpha',
      projectNodeId: 'peer-mac-local',
      unreadCount: 0,
    },
  ],
  openGroupChat: vi.fn(),
  refreshChannels: vi.fn(async () => undefined),
  startDmChannel: vi.fn(async () => null),
}));

const mockTasksState = vi.hoisted(() => ({
  tasks: [
    {
      id: 'proj-alpha',
      title: 'Alpha 项目',
      status: 'in_progress',
      priority: 'medium',
      parentId: undefined,
      repos: ['friday'],
      taskDir: '/Users/dev/workbench/tasks/proj-alpha',
      nodeId: 'peer-mac-local',
      files: [],
      artifacts: [],
      sessions: [],
      checklist: { done: 0, total: 0 },
      readmePath: '/Users/dev/workbench/tasks/proj-alpha/README.md',
      createdAt: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z',
    },
  ] as ExtendedWorkbenchTask[],
  activeNodeId: 'peer-mac-local',
  getNodeSnapshot: vi.fn(() => undefined),
  availableRepos: [{ name: 'friday', path: '/Users/dev/workbench/friday', projectId: 'proj-friday' }],
  workbenchRoot: '/Users/dev/workbench',
  selectedTaskId: 'proj-alpha',
  setSelectedTaskId: vi.fn(),
  setFocusedTask: vi.fn(),
  activeRepoDrawer: null,
  openRepoDrawer: vi.fn(),
  toggleRepoDrawer: vi.fn(),
  toggleRepoByName: vi.fn(),
  repoGitSummaries: {},
  isLoading: false,
  isLoadingArchived: false,
  includeArchived: true,
  error: null,
  refreshTasks: vi.fn(async () => undefined),
  loadArchivedTasks: vi.fn(async () => undefined),
  createTask: vi.fn(async () => undefined),
  updateTask: vi.fn(async () => undefined),
  updateTaskStatus: vi.fn(async () => undefined),
  deleteTask: vi.fn(async () => undefined),
  workspaceActions: {
    openTaskSession: vi.fn(),
    openTaskFile: vi.fn(),
    openKanban: vi.fn(),
    openNewSession: vi.fn(),
    launchTaskTerminal: vi.fn(),
  },
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => mockNodesState,
  isNodeOnline: (node: WorkbenchNodeInfo) => node.isLocal || node.status === 'online',
}));

vi.mock('@/modules/group-chat', () => ({
  useGroupChatOptional: () => mockGroupChat,
  FRIDAY_POKEMON: { id: 493, name: '阿尔宙斯', sprite: '' },
  AGENT_POKEMON_POOL: [],
  POKEMON_AVATARS: [],
  PokemonAvatar: ({ label }: { label?: string }) => <span data-testid="pokemon-avatar">{label ?? 'poke'}</span>,
  PokemonAvatarPickerModal: () => null,
  ProjectAvatar: ({ label }: { label?: string }) => <span>{label ?? 'proj'}</span>,
}));

vi.mock('@/modules/tasks/context/TasksContext', () => ({
  useTasks: () => mockTasksState,
}));

vi.mock('@/modules/tasks/utils/taskBoardApi', async (importOriginal) => {
  const actual = await importOriginal<typeof TaskBoardApi>();
  return {
    ...actual,
    fetchAllAgents: vi.fn(async () => []),
    fetchTaskMembers: vi.fn(async () => []),
  };
});

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set<string>(),
}));

beforeEach(() => {
  mockGroupChat.openGroupChat.mockClear();
  mockTasksState.toggleRepoDrawer.mockClear();
  mockTasksState.toggleRepoByName.mockClear();
});

afterEach(() => {
  cleanup();
});

describe('v3.1.0 Gate 1 Track B Tasks UX Remediation', () => {
  test('UX-01 + UX-05: TaskDetailDrawer renders「进入项目群」and auto-closes when opening directory or group chat', () => {
    const onClose = vi.fn();
    const onToggleRepoByName = vi.fn();
    const onToggleRepoDrawer = vi.fn();
    const task = mockTasksState.tasks[0]!;

    render(
      <TaskDetailDrawer
        task={task}
        subtasks={[]}
        availableAgents={[]}
        availableRepos={mockTasksState.availableRepos}
        workbenchRoot={mockTasksState.workbenchRoot}
        activeNodeId="peer-mac-local"
        activeRepoDrawer={null}
        repoGitSummaries={{}}
        busySessionIds={new Set()}
        workspaceActions={mockTasksState.workspaceActions}
        onClose={onClose}
        onSelectTask={vi.fn()}
        onToggleRepoByName={onToggleRepoByName}
        onToggleRepoDrawer={onToggleRepoDrawer}
        onUpdateTask={vi.fn(async () => undefined)}
        onUpdateTaskStatus={vi.fn(async () => undefined)}
        onCreateSubtask={vi.fn(async () => undefined)}
        onRefreshTasks={vi.fn(async () => undefined)}
      />,
    );

    const openGroupBtn = screen.getByTestId('drawer-open-project-group');
    assert.ok(openGroupBtn.textContent?.includes('项目群'));
    fireEvent.click(openGroupBtn);
    assert.deepEqual(mockGroupChat.openGroupChat.mock.calls, [['project:proj-alpha']]);
    assert.equal(onClose.mock.calls.length, 1);

    onClose.mockClear();
    fireEvent.click(screen.getByTestId('task-summary-tab-artifacts'));
    fireEvent.click(screen.getByRole('button', { name: '项目目录' }));
    assert.equal(onToggleRepoDrawer.mock.calls.length, 1);
    assert.equal(onClose.mock.calls.length, 1);

    onClose.mockClear();
    const docsReposSection = screen.getByTestId('drawer-docs-repos-section');
    fireEvent.click(within(docsReposSection).getByRole('button', { name: 'friday' }));
    assert.equal(onToggleRepoByName.mock.calls.length, 1);
    assert.equal(onClose.mock.calls.length, 1);
  });

  test('UX-02 + UX-06: TaskFormModal uses unified dark backdrop, closes on Escape, and distinguishes duplicate member names with node labels', () => {
    const onClose = vi.fn();
    const makeAgent = (
      id: string,
      name: string,
      role: string,
      nodeId = 'peer-mac-local',
      nodeName = 'MacBook',
    ): TaskAgentRecord => ({
      id,
      name,
      role,
      provider: 'agy',
      sessionId: null,
      avatarPokemonId: 25,
      workspaceDir: `/tmp/${id}`,
      launchCwd: `/tmp/${id}`,
      createdAt: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z',
      status: 'active',
      alive: true,
      busy: false,
      nodeId,
      nodeName,
    });
    const agents: TaskAgentRecord[] = [
      makeAgent('friday-local', '星期五', '总控', 'peer-mac-local', 'MacBook'),
      makeAgent('friday-xiaoxin', '星期五', '总控', 'peer-linux-xiaoxin', '小新'),
      makeAgent('eng-1', '工程 1 号', '工程全栈'),
      makeAgent('eng-2', '工程 2 号', '工程全栈'),
      makeAgent('eng-3', '工程 3 号', '工程全栈'),
      makeAgent('eng-4', '工程 4 号', '工程全栈'),
      makeAgent('eng-5', '工程 5 号', '工程全栈'),
      makeAgent('eng-6', '工程 6 号', '工程全栈'),
    ];

    render(
      <TaskFormModal
        availableRepos={mockTasksState.availableRepos}
        availableAgents={agents}
        onClose={onClose}
        onSubmit={vi.fn(async () => undefined)}
      />,
    );

    const backdrop = screen.getByTestId('task-form-modal-backdrop');
    assert.ok(backdrop.className.includes('bg-black/55'));

    const membersList = screen.getByTestId('task-form-members-list');
    const duplicateChip = within(membersList).getByTestId('task-form-member-chip-friday-xiaoxin');
    assert.ok(duplicateChip.textContent?.includes('星期五 (小新)'));
    assert.equal(screen.queryByText(/共 7 人 · 可滚动选择/), null);

    fireEvent.keyDown(window, { key: 'Escape' });
    assert.equal(onClose.mock.calls.length, 1);
  });

  test('UX-05: KanbanBoard hides empty「已归档」row when includeArchived is true and archived count is 0', () => {
    render(<KanbanBoard embedded />);
    assert.equal(screen.queryByTestId('kanban-archived-toggle'), null);
  });
});
