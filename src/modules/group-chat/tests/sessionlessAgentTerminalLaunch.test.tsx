import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { buildAgentAvatarIndex, GroupChatPanel } from '@/modules/group-chat';
import { publishAgentsSnapshot } from '@/shared/api';
import type { GroupChannelSummary, GroupMessage } from '@/shared/types';

const mockOpenTaskSession = vi.fn();
const mockLaunchTaskTerminal = vi.fn();
const mockSetFocusedTask = vi.fn();
let mockActiveChannel: GroupChannelSummary;
let mockAgentAvatarIndex = buildAgentAvatarIndex([]);
let mockMessages: GroupMessage[] = [];

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [
      { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
    ],
    onlineNodes: [
      { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
    ],
    activeNodeId: 'local',
    setActiveNodeId: vi.fn(),
  }),
}));

vi.mock('@/modules/tasks', () => ({
  SessionInlineRenameControl: () => null,
  TaskContextQuickActions: () => null,
  useTasks: () => ({
    tasks: [
      {
        id: 'task-management',
        title: 'Agent 任务管理系统',
        status: 'in_progress',
        priority: 'medium',
        repos: ['friday'],
        sessions: [],
        checklist: { done: 0, total: 0 },
        artifacts: [],
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
        taskDir: '/workbench/tasks/task-management',
        readmePath: '/workbench/tasks/task-management/README.md',
        files: [],
      },
    ],
    localFridayTask: null,
    availableRepos: [{ name: 'friday', path: '/workbench/friday' }],
    getNodeSnapshot: () => ({
      tasks: [
        {
          id: 'task-management',
          title: 'Agent 任务管理系统',
          status: 'in_progress',
          priority: 'medium',
          repos: ['friday'],
          sessions: [],
          checklist: { done: 0, total: 0 },
          artifacts: [],
          createdAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
          taskDir: '/workbench/tasks/task-management',
          readmePath: '/workbench/tasks/task-management/README.md',
          files: [],
        },
      ],
      availableRepos: [{ name: 'friday', path: '/workbench/friday' }],
      workbenchRoot: '/workbench',
      workbenchProjectId: 'wb-local',
      repoGitSummaries: {},
      isLoading: false,
      error: null,
      isOffline: false,
    }),
    setFocusedTask: mockSetFocusedTask,
    activeRepoDrawer: null,
    toggleRepoDrawer: vi.fn(),
    workspaceActions: {
      openTaskSession: mockOpenTaskSession,
      launchTaskTerminal: mockLaunchTaskTerminal,
      openTaskFile: vi.fn(),
      openKanban: vi.fn(),
    },
  }),
}));

vi.mock('@/modules/group-chat/context/GroupChatContext', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useGroupChat: () => ({
      isOpen: true,
      channels: [mockActiveChannel],
      activeChannelId: mockActiveChannel.id,
      activeChannel: mockActiveChannel,
      messagesByChannel: { [mockActiveChannel.id]: mockMessages },
      messages: mockMessages,
      hasMore: false,
      isLoading: false,
      isLoadingMembers: false,
      isLoadingOlder: false,
      isSending: false,
      error: null,
      connectionStatus: 'connected',
      members: [],
      unassignedTasks: [],
      memberNodes: [{ nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true, platform: 'darwin' }],
      agentAvatarIndex: mockAgentAvatarIndex,
      selectChannel: vi.fn(),
      startDmChannel: vi.fn(async () => null),
      refreshChannels: vi.fn(async () => {}),
      refreshMembers: vi.fn(async () => {}),
      refreshAgentAvatars: vi.fn(async () => {}),
      loadOlderMessages: vi.fn(async () => {}),
      sendMessage: vi.fn(async () => null),
      markRead: vi.fn(async () => {}),
    }),
    useGroupChatOptional: () => null,
    useGroupChatDrafts: () => ({
      draftsByChannel: {},
      setChannelDraftDocument: vi.fn(),
      setChannelDraftText: vi.fn(),
      setChannelDraftImages: vi.fn(),
      setChannelDraftMentions: vi.fn(),
      setChannelDraftReplyQuote: vi.fn(),
      clearChannelDraft: vi.fn(),
    }),
    useGroupChatDraftsOptional: () => null,
  };
});

beforeEach(() => {
  mockOpenTaskSession.mockReset();
  mockLaunchTaskTerminal.mockReset();
  mockSetFocusedTask.mockReset();
  mockMessages = [];

  const palkiaAgent = {
    id: 'agent-2037e8',
    nodeId: 'local',
    nodeName: 'MacBook',
    name: '帕路奇亚',
    isCoordinator: false,
    provider: 'codex',
    sessionId: null,
    avatarPokemonId: 484,
    workspaceDir: '/workbench/agents/agent-2037e8',
    launchCwd: '/workbench/friday',
    status: 'active',
    alive: false,
    busy: false,
    createdAt: '2026-12-10T15:00:00.000Z',
    updatedAt: '2026-12-10T15:00:00.000Z',
    projects: [
      {
        projectId: 'task-management',
        projectNodeId: 'local',
        projectTitle: 'Agent 任务管理系统',
        projectStatus: 'in_progress',
        memberRole: 'member',
        joinedAt: '2026-12-10T15:00:00.000Z',
      },
    ],
  };

  publishAgentsSnapshot([palkiaAgent]);
  mockAgentAvatarIndex = buildAgentAvatarIndex([palkiaAgent]);
});

afterEach(() => {
  cleanup();
  publishAgentsSnapshot([]);
});

test('GroupChatPanel launches a new terminal via launchTaskTerminal (instead of setFocusedTask) when clicking a sessionless agent in project members sidebar or DM header', () => {
  // 1. Project group right-side members sidebar: clicking sessionId=null agent ("帕路奇亚") launches a terminal.
  mockActiveChannel = {
    id: 'project:a1d4a500-7b2e-4c91-8a11-000000000003',
    kind: 'group',
    title: 'Agent 任务管理系统 · 项目群',
    projectNodeId: 'local',
    projectId: 'task-management',
    projectStatus: 'in_progress',
    participants: [
      {
        key: 'agent:local:agent-2037e8',
        kind: 'session',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'task-management',
        sessionId: null,
        label: '帕路奇亚',
      },
    ],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };

  const { unmount } = render(<GroupChatPanel isActive />);
  mockSetFocusedTask.mockClear();

  const memberRow = screen.getByTestId('chat-member-row-local-task-management-agent-2037e8');
  fireEvent.contextMenu(memberRow);
  fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByText('打开终端'));

  assert.equal(mockLaunchTaskTerminal.mock.calls.length, 1);
  assert.deepEqual(mockLaunchTaskTerminal.mock.calls[0]?.[0], {
    taskId: 'task-management',
    provider: 'codex',
    nodeId: 'local',
    agentId: 'agent-2037e8',
    cwd: '/workbench/agents/agent-2037e8',
    label: '帕路奇亚',
  });
  assert.equal(mockOpenTaskSession.mock.calls.length, 0);
  assert.equal(mockSetFocusedTask.mock.calls.length, 0);

  // 2. DM top-bar open-terminal button for the same sessionless agent also launches a terminal cleanly.
  mockActiveChannel = {
    id: 'dm:local:agent:agent-2037e8',
    kind: 'dm',
    title: '帕路奇亚',
    participants: [
      {
        key: 'agent:local:agent-2037e8',
        kind: 'session',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'agent-2037e8',
        sessionId: null,
        label: '帕路奇亚',
      },
    ],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };

  unmount();
  render(<GroupChatPanel isActive />);
  fireEvent.click(screen.getByTestId('chat-header-more-menu-trigger'));
  fireEvent.click(screen.getByTestId('chat-header-open-terminal'));

  assert.equal(mockLaunchTaskTerminal.mock.calls.length, 2);
  assert.deepEqual(mockLaunchTaskTerminal.mock.calls[1]?.[0], {
    taskId: 'task-management',
    provider: 'codex',
    nodeId: 'local',
    agentId: 'agent-2037e8',
    cwd: '/workbench/agents/agent-2037e8',
    label: '帕路奇亚',
  });
  assert.equal(mockSetFocusedTask.mock.calls.length, 0);
});

test('named agent with active sessionId and a stale launchCwd opens terminal in personal cwd instead of project repo', () => {
  const deoxysAgent = {
    id: 'agent-e3b3ca',
    nodeId: 'local',
    nodeName: 'MacBook',
    name: '代欧奇希斯',
    isCoordinator: false,
    avatarPokemonId: 386,
    provider: 'codex' as const,
    sessionId: '01a26b19-5a89-7850-85cf-9487b203d60e',
    workspaceDir: '/workbench/agents/agent-e3b3ca',
    launchCwd: '/workbench/legacy',
    primaryProjectId: 'task-management',
    status: 'active' as const,
    projects: [
      { projectId: 'task-management', projectTitle: 'Agent 任务管理系统', projectStatus: 'in_progress', role: 'member' },
    ],
    level: 1,
    exp: 0,
    createdAt: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
  };
  publishAgentsSnapshot([deoxysAgent as never]);
  mockAgentAvatarIndex = buildAgentAvatarIndex([deoxysAgent as never]);

  // 1. Opening terminal from project group right members sidebar passes personal workspaceDir, NOT project repo `friday`.
  mockActiveChannel = {
    id: 'project:a1d4a500-7b2e-4c91-8a11-000000000003',
    kind: 'group',
    title: 'Agent 任务管理系统 · 项目群',
    projectNodeId: 'local',
    projectId: 'task-management',
    projectStatus: 'in_progress',
    participants: [
      {
        key: 'agent:local:agent-e3b3ca',
        kind: 'task',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'task-management',
        sessionId: '01a26b19-5a89-7850-85cf-9487b203d60e',
        label: '代欧奇希斯',
      },
    ],
    createdAt: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };

  const { unmount } = render(<GroupChatPanel isActive />);
  const memberRow = screen.getByTestId('chat-member-row-local-task-management-01a26b19-5a89-7850-85cf-9487b203d60e');
  fireEvent.contextMenu(memberRow);
  fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByText('打开终端'));

  assert.equal(mockOpenTaskSession.mock.calls.length, 1);
  assert.deepEqual(mockOpenTaskSession.mock.calls[0], [
    {
      provider: 'codex',
      id: '01a26b19-5a89-7850-85cf-9487b203d60e',
      label: '代欧奇希斯',
    },
    '/workbench/agents/agent-e3b3ca',
    'task-management',
    'local',
  ]);

  // 2. Opening terminal from DM right sidebar `详情` tab also passes personal workspaceDir, NOT project repo `friday`.
  mockActiveChannel = {
    id: 'dm:agent:local:agent-e3b3ca__user:global',
    kind: 'dm',
    title: '代欧奇希斯',
    participants: [
      {
        key: 'agent:local:agent-e3b3ca',
        kind: 'task',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'task-management',
        sessionId: '01a26b19-5a89-7850-85cf-9487b203d60e',
        label: '代欧奇希斯',
      },
    ],
    createdAt: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };

  unmount();
  render(<GroupChatPanel isActive />);
  fireEvent.click(screen.getByTestId('chat-header-more-menu-trigger'));
  fireEvent.click(screen.getByTestId('chat-header-open-terminal'));

  assert.equal(mockOpenTaskSession.mock.calls.length, 2);
  assert.deepEqual(mockOpenTaskSession.mock.calls[1], [
    {
      provider: 'codex',
      id: '01a26b19-5a89-7850-85cf-9487b203d60e',
      label: '代欧奇希斯',
    },
    '/workbench/agents/agent-e3b3ca',
    'task-management',
    'local',
  ]);
});

test('v3.5.2: after engine switch, clicking historical message avatar or stale member sidebar row opens authoritative new provider/session (never resurrects archived CLI)', () => {
  const mewSwitchedAgent = {
    id: 'utopia-miniprogram-pm',
    nodeId: 'local',
    nodeName: 'MacBook',
    name: '梦幻',
    isCoordinator: false,
    avatarPokemonId: 151,
    provider: 'agy' as const,
    sessionId: 'new-agy-session-999',
    workspaceDir: '/workbench/agents/utopia-miniprogram-pm',
    launchCwd: '/workbench/agents/utopia-miniprogram-pm',
    status: 'active' as const,
    alive: true,
    busy: false,
    projects: [
      { projectId: 'task-management', projectTitle: 'Agent 任务管理系统', projectStatus: 'in_progress', role: 'member' },
    ],
    createdAt: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-13T15:50:00.000Z',
  };
  publishAgentsSnapshot([mewSwitchedAgent as never]);
  mockAgentAvatarIndex = buildAgentAvatarIndex([mewSwitchedAgent as never]);

  // Channel participant snapshot AND historical message still carry pre-switch claude sessionId/provider!
  mockActiveChannel = {
    id: 'project:a1d4a500-7b2e-4c91-8a11-000000000003',
    kind: 'group',
    title: 'Agent 任务管理系统 · 项目群',
    projectNodeId: 'local',
    projectId: 'task-management',
    projectStatus: 'in_progress',
    participants: [
      {
        key: 'agent:local:utopia-miniprogram-pm',
        kind: 'task',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'utopia-miniprogram-pm',
        agentId: 'utopia-miniprogram-pm',
        sessionId: 'old-claude-session-111',
        label: '梦幻',
      },
    ],
    createdAt: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-13T15:50:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };
  mockMessages = [
    {
      msgUid: 'msg-old-claude-1',
      sortKey: '1797148000000_0000_local:1',
      channelId: mockActiveChannel.id,
      senderType: 'member',
      senderName: '梦幻',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'task-management',
      taskTitle: null,
      agentId: 'utopia-miniprogram-pm',
      sessionId: 'old-claude-session-111',
      provider: 'claude',
      avatarPokemonId: 151,
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '切换引擎前发的旧消息',
      artifacts: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-13T15:00:00.000Z',
    },
  ];

  const firstRender = render(<GroupChatPanel isActive />);

  // 1. Clicking historical message avatar (even when message.taskId is the projectId, not agentId)
  // opens the lightweight in-chat quick card, and clicking its 终端 button MUST open authoritative
  // new AGY session, NOT old claude session.
  const avatarButton = screen.getByTestId('group-message-avatar-card-msg-old-claude-1');
  fireEvent.click(avatarButton);
  assert.equal(screen.getByTestId('chat-agent-quick-card').getAttribute('data-agent-id'), 'utopia-miniprogram-pm');
  fireEvent.click(screen.getByTestId('chat-agent-quick-card-terminal'));
  assert.equal(mockOpenTaskSession.mock.calls.length, 1);
  assert.deepEqual(mockOpenTaskSession.mock.calls[0]?.[0], {
    provider: 'agy',
    id: 'new-agy-session-999',
    label: '梦幻',
  });

  // 2. Right members sidebar click MUST also open authoritative new AGY session, NOT stale participant snapshot.
  const memberRow = screen.getByTestId('chat-member-row-local-utopia-miniprogram-pm-old-claude-session-111');
  fireEvent.contextMenu(memberRow);
  fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByText('打开终端'));
  assert.equal(mockOpenTaskSession.mock.calls.length, 2);
  assert.deepEqual(mockOpenTaskSession.mock.calls[1]?.[0], {
    provider: 'agy',
    id: 'new-agy-session-999',
    label: '梦幻',
  });

  // 3. When switched agent has sessionId=null (not woken yet), clicking old message avatar -> 终端 launches fresh AGY terminal (never resurrects old-claude-session-111).
  firstRender.unmount();
  mockOpenTaskSession.mockClear();
  mockLaunchTaskTerminal.mockClear();
  const mewFreshUnwoken = { ...mewSwitchedAgent, sessionId: null, alive: false };
  publishAgentsSnapshot([mewFreshUnwoken as never]);
  mockAgentAvatarIndex = buildAgentAvatarIndex([mewFreshUnwoken as never]);

  render(<GroupChatPanel isActive />);
  fireEvent.click(screen.getByTestId('group-message-avatar-card-msg-old-claude-1'));
  fireEvent.click(screen.getByTestId('chat-agent-quick-card-terminal'));
  assert.equal(mockOpenTaskSession.mock.calls.length, 0);
  assert.equal(mockLaunchTaskTerminal.mock.calls.length, 1);
  assert.equal(mockLaunchTaskTerminal.mock.calls[0]?.[0]?.provider, 'agy');
  assert.equal(mockLaunchTaskTerminal.mock.calls[0]?.[0]?.agentId, 'utopia-miniprogram-pm');
});
