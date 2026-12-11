import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { EMPTY_AGENT_AVATAR_INDEX } from '@/modules/group-chat/agentAvatarIndex';
import type { GroupChannelSummary } from '@/shared/types';

const PROJECT_CHANNEL: GroupChannelSummary = {
  id: 'project:11111111-2222-4333-8444-555555555555',
  kind: 'group',
  title: 'Agent 任务管理系统 · 项目群',
  projectNodeId: 'local',
  projectId: 'task-management',
  participants: [
    { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
    {
      key: 'session:local:_friday:sess-fri',
      kind: 'session',
      nodeId: 'local',
      taskId: '_friday',
      sessionId: 'sess-fri',
      label: '星期五 · high',
    },
    {
      key: 'session:local:task-management:sess-eng3',
      kind: 'session',
      nodeId: 'local',
      taskId: 'task-management',
      sessionId: 'sess-eng3',
      label: '工程 3 号',
    },
  ],
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
  lastMessageSortKey: '0000000000001:0000:msg-1',
  lastMessagePreview: '测试',
  lastMessageAt: '2026-12-06T00:00:00.000Z',
  lastSenderName: '黄皮耗子',
  unreadCount: 0,
};

const DM_CHANNEL: GroupChannelSummary = {
  id: 'dm:session:local:task-management:sess-eng3__user:global',
  kind: 'dm',
  title: '工程 3 号',
  participants: [
    { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
    {
      key: 'session:local:task-management:sess-eng3',
      kind: 'session',
      nodeId: 'local',
      taskId: 'task-management',
      sessionId: 'sess-eng3',
      label: '工程 3 号',
    },
  ],
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
  lastMessageSortKey: null,
  lastMessagePreview: null,
  lastMessageAt: null,
  lastSenderName: null,
  unreadCount: 0,
};

let currentActiveChannel: GroupChannelSummary = PROJECT_CHANNEL;

vi.mock('@/modules/group-chat/context/GroupChatContext', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useGroupChat: () => ({
      isOpen: true,
      channels: [PROJECT_CHANNEL, DM_CHANNEL],
      activeChannelId: currentActiveChannel.id,
      activeChannel: currentActiveChannel,
      messagesByChannel: {},
      messages: [],
      hasMore: false,
      isLoading: false,
      isLoadingMembers: false,
      isLoadingOlder: false,
      isSending: false,
      error: null,
      connectionStatus: 'connected',
      members: [],
      unassignedTasks: [],
      memberNodes: [{ nodeId: 'local', nodeName: 'MacBook', reachable: true }],
      agentAvatarIndex: EMPTY_AGENT_AVATAR_INDEX,
      selectChannel: vi.fn(),
      startDmChannel: vi.fn(async () => null),
      refreshChannels: vi.fn(async () => undefined),
      refreshMembers: vi.fn(async () => undefined),
      refreshAgentAvatars: vi.fn(async () => undefined),
      loadOlderMessages: vi.fn(async () => undefined),
      sendMessage: vi.fn(async () => true),
      markRead: vi.fn(async () => undefined),
    }),
    useGroupChatDrafts: () => ({
      draftsByChannel: {},
      setChannelDraftText: vi.fn(),
      setChannelDraftImages: vi.fn(),
      clearChannelDraft: vi.fn(),
    }),
    useGroupChatDraftsOptional: () => ({
      draftsByChannel: {},
      setChannelDraftText: vi.fn(),
      setChannelDraftImages: vi.fn(),
      clearChannelDraft: vi.fn(),
    }),
  };
});

vi.mock('@/modules/group-chat/FeishuChannelSyncButton', () => ({
  FeishuChannelSyncButton: () => <div data-testid="mock-feishu-sync-btn" />,
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [{ id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' }],
    activeNodeId: 'local',
    activeNode: { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
    setActiveNodeId: vi.fn(),
    refreshNodes: vi.fn(),
  }),
}));

vi.mock('@/modules/tasks', () => ({
  SessionInlineRenameControl: () => null,
  TaskContextQuickActions: () => null,
  useTasks: () => ({
    tasks: [],
    localFridayTask: null,
    availableRepos: [],
    getNodeSnapshot: () => ({ tasks: [], availableRepos: [], workbenchRoot: '/workbench' }),
    setFocusedTask: vi.fn(),
    activeRepoDrawer: null,
    toggleRepoDrawer: vi.fn(),
    workspaceActions: {
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      openNewTerminal: vi.fn(),
      openSettings: vi.fn(),
    },
  }),
}));

const {
  GROUP_CHAT_MEMBERS_COLLAPSED_STORAGE_KEY,
  GroupChatPanel,
} = await import('@/modules/group-chat/GroupChatSidebar');

beforeEach(() => {
  currentActiveChannel = PROJECT_CHANNEL;
  window.localStorage.removeItem(GROUP_CHAT_MEMBERS_COLLAPSED_STORAGE_KEY);
});

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(GROUP_CHAT_MEMBERS_COLLAPSED_STORAGE_KEY);
});

test('GroupChatPanel shows strictly one pixel chevron toggle at a time (>> in members sidebar when expanded, << in header when collapsed) and persists in localStorage', () => {
  const { unmount } = render(<GroupChatPanel isActive />);

  // 1. Expanded by default on group channels: ONLY the members-sidebar `>>` collapse button exists (no duplicate header button).
  assert.ok(screen.getByTestId('group-chat-members-sidebar'));
  const collapseBtn = screen.getByTestId('group-chat-members-sidebar-collapse');
  assert.equal(collapseBtn.getAttribute('title'), '收起群成员');
  assert.ok(collapseBtn.querySelector('[data-pixel-icon="chevrons-right"]'));
  assert.equal(screen.queryByTestId('group-chat-toggle-members-sidebar'), null);

  // 2. Clicking `>>` collapses right members sidebar, persists to localStorage, and reveals ONLY the header `<<` expand button.
  fireEvent.click(collapseBtn);
  assert.equal(screen.queryByTestId('group-chat-members-sidebar'), null);
  assert.equal(screen.queryByTestId('group-chat-members-sidebar-collapse'), null);
  const expandBtn = screen.getByTestId('group-chat-toggle-members-sidebar');
  assert.equal(expandBtn.getAttribute('title'), '展开群成员');
  assert.ok(expandBtn.querySelector('[data-pixel-icon="chevrons-left"]'));
  assert.equal(window.localStorage.getItem(GROUP_CHAT_MEMBERS_COLLAPSED_STORAGE_KEY), 'true');

  // 3. Clicking `<<` expands right members sidebar, clears persisted flag, and hides the header expand button again.
  fireEvent.click(expandBtn);
  assert.ok(screen.getByTestId('group-chat-members-sidebar'));
  assert.ok(screen.getByTestId('group-chat-members-sidebar-collapse'));
  assert.equal(screen.queryByTestId('group-chat-toggle-members-sidebar'), null);
  assert.equal(window.localStorage.getItem(GROUP_CHAT_MEMBERS_COLLAPSED_STORAGE_KEY), null);

  // 4. Remounting with persisted collapsed flag starts collapsed with ONLY header `<<` expand button.
  fireEvent.click(screen.getByTestId('group-chat-members-sidebar-collapse'));
  assert.equal(window.localStorage.getItem(GROUP_CHAT_MEMBERS_COLLAPSED_STORAGE_KEY), 'true');
  unmount();
  render(<GroupChatPanel isActive />);
  assert.equal(screen.queryByTestId('group-chat-members-sidebar'), null);
  assert.ok(screen.getByTestId('group-chat-toggle-members-sidebar'));
});

test('GroupChatPanel hides members sidebar and toggle buttons on DM channels', () => {
  currentActiveChannel = DM_CHANNEL;
  render(<GroupChatPanel isActive />);

  assert.equal(screen.queryByTestId('group-chat-toggle-members-sidebar'), null);
  assert.equal(screen.queryByTestId('group-chat-members-sidebar'), null);
  assert.equal(screen.queryByTestId('group-chat-members-sidebar-collapse'), null);
});
