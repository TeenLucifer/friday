import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
        taskDir: '/Users/wangjintao/workbench/tasks/proj-alpha',
        readmePath: '/Users/wangjintao/workbench/tasks/proj-alpha/README.md',
        files: [],
      },
    ],
    localFridayTask: null,
    activeNodeId: 'local',
    focusedNodeId: 'local',
    availableRepos: [],
    workbenchRoot: '/Users/wangjintao/workbench',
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
    workspaceDir: '/Users/wangjintao/workbench/tasks/_friday',
    launchCwd: '/Users/wangjintao/workbench/tasks/_friday',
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
    workspaceDir: '/Users/wangjintao/workbench/agents/agent-fe',
    launchCwd: '/Users/wangjintao/workbench/claudecodeui',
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

test('SidebarTaskList omits resident member avatar stacks and launch buttons while keeping "+ 成员" popover and AgentCreateModal', async () => {
  mockAgentsList.mockResolvedValue(makeJsonResponse({ agents: SAMPLE_AGENTS }));

  render(
    <AgentsProvider>
      <SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />
    </AgentsProvider>,
  );

  await screen.findByTestId('project-members-trigger-proj-alpha');
  // Resident member avatar stack & quick-launch CLI buttons are removed from clean project rows.
  assert.equal(Boolean(screen.queryByTestId('project-member-avatars-proj-alpha')), false);
  assert.equal(Boolean(screen.queryByRole('button', { name: /启动 AGY/ })), false);

  // Open popover via "+ 成员" trigger and jump to "+ 新建人员" pre-bound to proj-alpha.
  fireEvent.click(screen.getByTestId('project-members-trigger-proj-alpha'));
  assert.ok(screen.getByTestId('project-members-popover-proj-alpha'));

  fireEvent.click(screen.getByTestId('project-members-create-agent-proj-alpha'));
  assert.equal(Boolean(screen.queryByTestId('project-members-popover-proj-alpha')), false);
  const modal = screen.getByTestId('agent-create-modal');
  assert.equal((within(modal).getByTestId('agent-create-project-proj-alpha') as HTMLInputElement).checked, true);
});

test('Project row and ProjectMembersPopover one-click project group chat buttons create/open project:<nodeId>:<taskId> channel', async () => {
  mockAgentsList.mockResolvedValue(makeJsonResponse({ agents: SAMPLE_AGENTS }));
  mockOpenProjectGroupChat.mockImplementation(async () =>
    makeJsonResponse({
      ok: true,
      channel: {
        id: 'project:local:proj-alpha',
        kind: 'group',
        title: 'FRIDAY 2.0 升级',
        participants: [],
        createdAt: '2026-12-05T09:30:00.000Z',
        updatedAt: '2026-12-05T09:30:00.000Z',
        lastMessageId: null,
        lastMessagePreview: null,
        lastMessageAt: null,
        lastSenderName: null,
        unreadCount: 0,
      },
    }),
  );

  render(
    <AgentsProvider>
      <SidebarTaskList projects={[]} selectedSession={null} searchFilter="" />
    </AgentsProvider>,
  );

  // 1. Click project row quick "项目群" button.
  const rowBtn = await screen.findByTestId('project-group-chat-trigger-proj-alpha');
  await act(async () => {
    fireEvent.click(rowBtn);
  });
  await waitFor(() => {
    assert.equal(mockOpenProjectGroupChat.mock.calls.length, 1);
    assert.equal(mockRefreshChannels.mock.calls.length, 1);
    assert.equal(mockOpenGroupChat.mock.calls[0]?.[0], 'project:local:proj-alpha');
  });

  // 2. Click "项目群" inside ProjectMembersPopover.
  fireEvent.click(screen.getByTestId('project-members-trigger-proj-alpha'));
  const popoverBtn = screen.getByTestId('project-members-group-chat-proj-alpha');
  await act(async () => {
    fireEvent.click(popoverBtn);
  });
  await waitFor(() => {
    assert.equal(mockOpenProjectGroupChat.mock.calls.length, 2);
    assert.equal(mockRefreshChannels.mock.calls.length, 2);
    assert.equal(mockOpenGroupChat.mock.calls[1]?.[0], 'project:local:proj-alpha');
    assert.equal(Boolean(screen.queryByTestId('project-members-popover-proj-alpha')), false);
  });
});
