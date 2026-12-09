import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { AgentRecord } from '@/modules/agents';

const mockAgentsList = vi.fn();
const mockOpenProjectGroupChat = vi.fn();
const mockRefreshChannels = vi.fn(async () => undefined);
const mockOpenGroupChat = vi.fn();

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    user: { id: 'u1', username: 'boss' },
    token: 'tok',
  }),
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set<string>(),
  useBusySessionIdSetOptional: () => new Set<string>(),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const actualApi = actual.api as Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...actualApi,
      agents: {
        list: (...args: unknown[]) => mockAgentsList(...args),
        get: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
        remove: vi.fn(),
      },
      tasks: {
        ...(actualApi.tasks as Record<string, unknown>),
        openProjectGroupChat: (...args: unknown[]) => mockOpenProjectGroupChat(...args),
      },
    },
  };
});

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [{ id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' }],
    activeNodeId: 'local',
    activeNode: { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
    setActiveNodeId: vi.fn(),
    refreshNodes: vi.fn(),
  }),
  NodeManagerModal: () => null,
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: [
      {
        id: 'proj-alpha',
        title: 'FRIDAY 2.0 升级',
        status: 'in_progress',
        priority: 'high',
        repos: ['claudecodeui'],
        sessions: [],
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T00:00:00.000Z',
        checklist: { done: 0, total: 0 },
        taskDir: '/Users/dev/workbench/tasks/proj-alpha',
        readmePath: '/Users/dev/workbench/tasks/proj-alpha/README.md',
        files: [],
      },
    ],
    localFridayTask: null,
    activeNodeId: 'local',
    focusedNodeId: 'local',
    availableRepos: [],
    workbenchRoot: '/Users/dev/workbench',
    workbenchProjectId: 'p1',
    selectedTaskId: 'proj-alpha',
    setSelectedTaskId: vi.fn(),
    setFocusedTask: vi.fn(),
    getNodeSnapshot: vi.fn(),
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
    createTask: vi.fn(),
    updateTask: vi.fn(),
    bindSession: vi.fn(),
    renameSession: vi.fn(),
    unbindSession: vi.fn(),
    workspaceActions: {
      openKanban: vi.fn(),
      openNewTerminal: vi.fn(),
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
    },
    registerWorkspaceActions: vi.fn(() => () => undefined),
  }),
  TaskFormModal: () => null,
  TaskDetailDrawer: ({ task }: { task: { id: string; title: string } }) => (
    <aside data-testid="task-detail-drawer" data-task-id={task.id}>
      {task.title}
    </aside>
  ),
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useGroupChatOptional: () => ({
      isOpen: false,
      channels: [],
      activeChannelId: 'group',
      members: [],
      unassignedTasks: [],
      totalUnreadCount: 0,
      refreshChannels: mockRefreshChannels,
      openGroupChat: mockOpenGroupChat,
      startDmChannel: vi.fn(),
    }),
  };
});

const { AgentsProvider } = await import('@/modules/agents');
const { default: SidebarTaskList } = await import('@/modules/sidebar/SidebarTaskList');

const SAMPLE_AGENTS: AgentRecord[] = [
  {
    id: '_friday',
    nodeId: 'local',
    name: '星期五',
    role: '总控',
    provider: 'agy',
    sessionId: 'sess-friday',
    avatarPokemonId: 493,
    workspaceDir: '/Users/dev/workbench/tasks/_friday',
    launchCwd: '/Users/dev/workbench/tasks/_friday',
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    alive: true,
    busy: false,
    projects: [
      {
        projectId: 'proj-alpha',
        projectNodeId: 'local',
        projectTitle: 'FRIDAY 2.0 升级',
        projectStatus: 'in_progress',
        memberRole: 'pm',
        joinedAt: '2026-12-05T00:00:00.000Z',
      },
    ],
  },
  {
    id: 'agent-fe',
    nodeId: 'local',
    name: '前端同学',
    role: '前端',
    provider: 'agy',
    sessionId: 'sess-fe',
    avatarPokemonId: 658,
    workspaceDir: '/Users/dev/workbench/agents/agent-fe',
    launchCwd: '/Users/dev/workbench/claudecodeui',
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    alive: true,
    busy: false,
    projects: [
      {
        projectId: 'proj-alpha',
        projectNodeId: 'local',
        projectTitle: 'FRIDAY 2.0 升级',
        projectStatus: 'in_progress',
        memberRole: 'member',
        joinedAt: '2026-12-05T00:00:00.000Z',
      },
    ],
  },
];

beforeEach(() => {
  mockAgentsList.mockReset();
  mockOpenProjectGroupChat.mockReset();
  mockRefreshChannels.mockReset();
  mockRefreshChannels.mockResolvedValue(undefined);
  mockOpenGroupChat.mockReset();
});

afterEach(() => {
  cleanup();
});

test('SidebarTaskList omits all inline hover action icons (chat/members/launch/edit) and delegates project management to TaskDetailDrawer', async () => {
  mockAgentsList.mockResolvedValue(makeJsonResponse({ agents: SAMPLE_AGENTS }));

  const { container } = render(
    <AgentsProvider>
      <SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />
    </AgentsProvider>,
  );

  assert.ok(screen.getByText('FRIDAY 2.0 升级'));
  // Zero resident member avatar stacks, zero hover action buttons (chat / members / check / edit / CLI launch).
  assert.equal(Boolean(screen.queryByTestId('project-member-avatars-proj-alpha')), false);
  assert.equal(Boolean(screen.queryByTestId('project-members-trigger-proj-alpha')), false);
  assert.equal(Boolean(screen.queryByTestId('project-group-chat-trigger-proj-alpha')), false);
  assert.equal(container.querySelector('[data-task-actions]'), null);
  assert.equal(Boolean(screen.queryByRole('button', { name: /启动 AGY/ })), false);

  // Clicking the clean project row opens TaskDetailDrawer where members, group chat, and editing live.
  fireEvent.click(screen.getByText('FRIDAY 2.0 升级'));
  const drawer = screen.getByTestId('task-detail-drawer');
  assert.equal(drawer.getAttribute('data-task-id'), 'proj-alpha');
});
