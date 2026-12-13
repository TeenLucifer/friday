import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import KanbanBoard from '@/modules/tasks/KanbanBoard';
import TaskDetailDrawer from '@/modules/tasks/TaskDetailDrawer';
import type * as TaskBoardApi from '@/modules/tasks/utils/taskBoardApi';
import type { ExtendedWorkbenchTask, TaskAgentRecord } from '@/modules/tasks/utils/taskBoardApi';
import { publishAgentsSnapshot } from '@/shared/api';
import type { WorkbenchNodeInfo } from '@/shared/types';

const mockState = vi.hoisted(() => ({
  liveAgents: [] as TaskAgentRecord[],
  busySessionIds: new Set<string>(),
}));

const STALE_BUSY_TASK: ExtendedWorkbenchTask = {
  id: 'proj-stale-busy',
  title: '防卡死验证项目',
  status: 'in_progress',
  priority: 'medium',
  parentId: undefined,
  repos: ['friday'],
  taskDir: '/Users/dev/workbench/tasks/proj-stale-busy',
  nodeId: 'peer-mac-local',
  files: [],
  artifacts: [],
  sessions: [],
  checklist: { done: 0, total: 0 },
  readmePath: '/Users/dev/workbench/tasks/proj-stale-busy/README.md',
  createdAt: '2026-12-12T00:00:00.000Z',
  updatedAt: '2026-12-12T00:00:00.000Z',
  members: [
    {
      projectNodeId: 'peer-mac-local',
      projectId: 'proj-stale-busy',
      agentId: 'eng-2',
      agentNodeId: 'peer-mac-local',
      memberRole: 'member',
      joinedAt: '2026-12-12T00:00:00.000Z',
      unboundAt: null,
      // Stale /api/tasks snapshot frozen with busy=true!
      agent: {
        id: 'eng-2',
        nodeId: 'peer-mac-local',
        name: '工程 2 号',
        isCoordinator: false,
        provider: 'agy',
        sessionId: 'sess-eng-2',
        avatarPokemonId: 4,
        workspaceDir: '/tmp/eng-2',
        launchCwd: '/tmp/eng-2',
        status: 'active',
        alive: true,
        busy: true,
      },
    },
  ],
};

const mockTasksContext = vi.hoisted(() => ({
  tasks: [] as ExtendedWorkbenchTask[],
  activeNodeId: 'peer-mac-local',
  getNodeSnapshot: vi.fn(() => undefined),
  availableRepos: [{ name: 'friday', path: '/Users/dev/workbench/friday', projectId: 'proj-friday' }],
  workbenchRoot: '/Users/dev/workbench',
  selectedTaskId: 'proj-stale-busy',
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

const mockNodesState = vi.hoisted(() => ({
  selfPeerId: 'peer-mac-local',
  activeNodeId: 'peer-mac-local',
  nodes: [
    { id: 'peer-mac-local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
  ] as WorkbenchNodeInfo[],
  mirroredNodes: [] as WorkbenchNodeInfo[],
  setActiveNodeId: vi.fn(),
  isNodeOffline: () => false,
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => mockNodesState,
  isNodeOnline: (node: WorkbenchNodeInfo) => node.isLocal || node.status === 'online',
}));

vi.mock('@/modules/group-chat', () => ({
  useGroupChatOptional: () => null,
  FRIDAY_POKEMON: { id: 493, name: '阿尔宙斯', sprite: '' },
  AGENT_POKEMON_POOL: [],
  POKEMON_AVATARS: [],
  PixelBusyMatrix: () => <span data-pixel-busy-matrix="true">busy-spinner</span>,
  PokemonAvatar: ({ label, status }: { label?: string; status?: string | null }) => (
    <span data-testid={`pokemon-avatar-${label ?? 'poke'}`} data-avatar-status={status ?? 'none'}>
      {label ?? 'poke'}
    </span>
  ),
  PokemonAvatarPickerModal: () => null,
  ProjectAvatar: ({ label }: { label?: string }) => <span>{label ?? 'proj'}</span>,
}));

vi.mock('@/modules/tasks/context/TasksContext', () => ({
  useTasks: () => mockTasksContext,
}));

vi.mock('@/modules/tasks/utils/taskBoardApi', async (importOriginal) => {
  const actual = await importOriginal<typeof TaskBoardApi>();
  return {
    ...actual,
    fetchAllAgents: vi.fn(async () => mockState.liveAgents),
    fetchTaskMembers: vi.fn(async () => STALE_BUSY_TASK.members ?? []),
  };
});

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => mockState.busySessionIds,
}));

function makeLiveAgent(overrides: Partial<TaskAgentRecord> = {}): TaskAgentRecord {
  return {
    id: 'eng-2',
    nodeId: 'peer-mac-local',
    nodeName: 'MacBook',
    name: '工程 2 号',
    isCoordinator: false,
    provider: 'agy',
    sessionId: 'sess-eng-2',
    avatarPokemonId: 4,
    workspaceDir: '/tmp/eng-2',
    launchCwd: '/tmp/eng-2',
    createdAt: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
    status: 'active',
    alive: true,
    busy: false,
    ...overrides,
  };
}

describe('KanbanBoard & TaskDetailDrawer prefer live Agents state over stale task.members.agent snapshot', () => {
  beforeEach(() => {
    mockState.busySessionIds = new Set<string>();
    mockState.liveAgents = [makeLiveAgent({ busy: false, alive: true })];
    mockTasksContext.tasks = [STALE_BUSY_TASK];
  });

  afterEach(() => {
    cleanup();
  });

  test('(c) KanbanBoard stops spinning project card & member avatar when live lookupAgent is idle despite stale member.agent.busy=true', async () => {
    render(<KanbanBoard embedded />);

    // Once fetchAllAgents hydrates live idle state, neither project card spinner nor avatar busy status should remain!
    await waitFor(() => {
      expect(screen.queryByTestId('kanban-card-busy-proj-stale-busy')).toBeNull();
      const avatar = screen.getByTestId('pokemon-avatar-工程 2 号');
      expect(avatar.getAttribute('data-avatar-status')).toBe('idle');
    });

    // Live push via publishAgentsSnapshot (busy -> idle) updates KanbanBoard in 0ms!
    act(() => {
      publishAgentsSnapshot([makeLiveAgent({ busy: true, alive: true }) as unknown as Record<string, unknown>]);
    });
    expect(screen.queryByTestId('kanban-card-busy-proj-stale-busy')).not.toBeNull();
    expect(screen.getByTestId('pokemon-avatar-工程 2 号').getAttribute('data-avatar-status')).toBe('busy');

    act(() => {
      publishAgentsSnapshot([makeLiveAgent({ busy: false, alive: true }) as unknown as Record<string, unknown>]);
    });
    expect(screen.queryByTestId('kanban-card-busy-proj-stale-busy')).toBeNull();
    expect(screen.getByTestId('pokemon-avatar-工程 2 号').getAttribute('data-avatar-status')).toBe('idle');
  });

  test('(d) TaskDetailDrawer & TaskMembersSection prefer live availableAgents idle state over stale member.agent.busy=true', () => {
    render(
      <TaskDetailDrawer
        task={STALE_BUSY_TASK}
        subtasks={[]}
        availableAgents={[makeLiveAgent({ busy: false, alive: true })]}
        availableRepos={mockTasksContext.availableRepos}
        workbenchRoot={mockTasksContext.workbenchRoot}
        activeNodeId="peer-mac-local"
        activeRepoDrawer={null}
        repoGitSummaries={{}}
        busySessionIds={new Set()}
        workspaceActions={mockTasksContext.workspaceActions}
        onClose={vi.fn()}
        onSelectTask={vi.fn()}
        onToggleRepoByName={vi.fn()}
        onToggleRepoDrawer={vi.fn()}
        onUpdateTask={vi.fn(async () => undefined)}
        onUpdateTaskStatus={vi.fn(async () => undefined)}
        onCreateSubtask={vi.fn(async () => undefined)}
        onRefreshTasks={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(screen.getByTestId('task-summary-tab-members'));
    const membersSection = screen.getByTestId('drawer-members-section');
    const avatar = within(membersSection).getByTestId('pokemon-avatar-工程 2 号');
    assert.equal(avatar.getAttribute('data-avatar-status'), 'idle');
  });
});
