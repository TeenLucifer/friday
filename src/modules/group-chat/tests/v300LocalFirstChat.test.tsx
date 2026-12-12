import assert from 'node:assert/strict';

import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import {
  GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY,
  GROUP_CHAT_DRAFTS_STORAGE_KEY,
  GroupChatProvider,
  useGroupChat,
} from '@/modules/group-chat/context/GroupChatContext';
import { GroupChatChannelSidebar } from '@/modules/group-chat/GroupChatChannelSidebar';
import { GroupChatPanel } from '@/modules/group-chat/GroupChatSidebar';
import { getComposerText, setComposerText } from '@/modules/group-chat/tests/tiptapTestHelpers';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMessage,
  WorkbenchNodeInfo,
} from '@/shared/types';

type MockSocketInstance = {
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  send: ReturnType<typeof vi.fn>;
  close: () => void;
};

const mocks = vi.hoisted(() => ({
  listChannels: vi.fn(),
  listMembers: vi.fn(),
  listMessages: vi.fn(),
  sendMessage: vi.fn(),
  markRead: vi.fn(),
  listAgents: vi.fn(),
  ensureDmChannel: vi.fn(),
  syncGetChanges: vi.fn(),
  nodes: [] as WorkbenchNodeInfo[],
}));

const createdSockets: MockSocketInstance[] = [];

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    token: 'test-token',
    user: { id: 1, username: '黄皮耗子' },
  }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    nodes: mocks.nodes,
    onlineNodes: mocks.nodes.filter((n) => n.isLocal || n.status === 'online'),
    activeNodeId: 'local',
    isLoading: false,
    isNodeOffline: (nodeId?: string | null) => {
      const target = (nodeId ?? '').trim();
      const matched = mocks.nodes.find((n) => n.id === target);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
  }),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: [],
    localFridayTask: null,
    availableRepos: [],
    snapshotsByNode: {},
    getNodeSnapshot: () => null,
    setFocusedTask: vi.fn(),
    workspaceActions: {
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      openKanban: vi.fn(),
      openSettings: vi.fn(),
    },
    activeRepoDrawer: null,
    toggleRepoDrawer: vi.fn(),
  }),
  SessionInlineRenameControl: () => null,
  TaskContextQuickActions: () => null,
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSetOptional: () => new Set<string>(),
}));

vi.mock('@/shared/authToken', () => ({
  expireAuthSession: vi.fn(),
  isAuthTokenExpired: () => false,
}));

vi.mock('@/shared/api', () => ({
  api: {
    agents: {
      list: (...args: unknown[]) => mocks.listAgents(...args),
    },
    assets: {
      uploadImages: vi.fn(),
      image: vi.fn(),
    },
    sync: {
      getChanges: (...args: unknown[]) => mocks.syncGetChanges(...args),
    },
    groupChat: {
      listChannels: (...args: unknown[]) => mocks.listChannels(...args),
      listMembers: (...args: unknown[]) => mocks.listMembers(...args),
      listMessages: (...args: unknown[]) => mocks.listMessages(...args),
      sendMessage: (...args: unknown[]) => mocks.sendMessage(...args),
      markRead: (...args: unknown[]) => mocks.markRead(...args),
      ensureDmChannel: (...args: unknown[]) => mocks.ensureDmChannel(...args),
      updateChannelAvatar: vi.fn(),
      artifactImage: vi.fn(),
    },
  },
  getFreshAgentsSnapshot: () => null,
  subscribeAgentsSnapshot: () => () => undefined,
  readApiErrorMessage: (payload: unknown) => {
    if (!payload || typeof payload !== 'object') return null;
    const obj = payload as { error?: { message?: unknown } | string; message?: unknown };
    if (typeof obj.error === 'string') return obj.error;
    if (obj.error && typeof obj.error === 'object' && typeof obj.error.message === 'string') {
      return obj.error.message;
    }
    return typeof obj.message === 'string' ? obj.message : null;
  },
  readApiJson: async (resp: Response) => resp.json(),
}));

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const OFFLINE_PROJECT_ID = 'project:node-linux:offline-lab';

const TEST_CHANNELS: GroupChannelSummary[] = [
  {
    id: 'group',
    kind: 'group',
    title: '总工作群',
    participants: [],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-11T00:00:00.000Z',
    lastMessageSortKey: '0000000000001:0000:msg-1',
    lastMessagePreview: '欢迎来到 v3',
    lastMessageAt: '2026-12-11T00:00:00.000Z',
    lastSenderName: '阿尔宙斯',
    unreadCount: 0,
  },
  {
    id: OFFLINE_PROJECT_ID,
    kind: 'group',
    title: 'Linux 离线实验 · 项目群',
    projectId: 'offline-lab',
    projectNodeId: 'node-linux',
    projectStatus: 'in_progress',
    ownerOffline: true,
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'agent:node-linux:linux-eng',
        kind: 'session',
        nodeId: 'node-linux',
        nodeName: '小新 Linux',
        taskId: 'offline-lab',
        sessionId: 'sess-linux',
        label: 'Linux 工程',
      },
    ],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-11T01:00:00.000Z',
    lastMessageSortKey: '0000000000202:0000:msg-202',
    lastMessagePreview: '离线前的历史结论',
    lastMessageAt: '2026-12-11T01:00:00.000Z',
    lastSenderName: 'Linux 工程',
    unreadCount: 2,
  },
];

const TEST_MEMBER_NODES: GroupMemberNodeStatus[] = [
  { nodeId: 'local', nodeName: 'MacBook', platform: 'darwin', reachable: true, isLocal: true },
  { nodeId: 'node-linux', nodeName: '小新 Linux', platform: 'linux', reachable: false, isLocal: false },
];

const OFFLINE_MIRROR_MESSAGES: GroupMessage[] = [
  {
    sortKey: '0000000000201:0000:msg-201',
    msgUid: 'uid-offline-201',
    channelId: OFFLINE_PROJECT_ID,
    senderType: 'member',
    senderName: 'Linux 工程',
    nodeId: 'node-linux',
    nodeName: '小新 Linux',
    taskId: 'offline-lab',
    taskTitle: 'Linux 离线实验',
    sessionId: 'sess-linux',
    provider: 'claude',
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '镜像历史消息 #1：已完成本地基准测试',
    artifacts: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: '2026-12-11T00:58:00.000Z',
  },
  {
    sortKey: '0000000000202:0000:msg-202',
    msgUid: 'uid-offline-202',
    channelId: OFFLINE_PROJECT_ID,
    senderType: 'member',
    senderName: 'Linux 工程',
    nodeId: 'node-linux',
    nodeName: '小新 Linux',
    taskId: 'offline-lab',
    taskTitle: 'Linux 离线实验',
    sessionId: 'sess-linux',
    provider: 'claude',
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '镜像历史消息 #2：离线前的历史结论',
    artifacts: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: '2026-12-11T01:00:00.000Z',
  },
];

function ChatWorkspaceHost() {
  const {
    channels,
    activeChannelId,
    members,
    unassignedTasks,
    memberNodes,
    selectChannel,
    startDmChannel,
    setPanelActive,
  } = useGroupChat();

  useEffect(() => {
    setPanelActive(true);
  }, [setPanelActive]);

  return (
    <div className="flex">
      <GroupChatChannelSidebar
        channels={channels}
        activeChannelId={activeChannelId}
        members={members}
        unassignedTasks={unassignedTasks}
        nodes={memberNodes}
        onlineMemberCount={1}
        onSelectChannel={selectChannel}
        onStartDm={startDmChannel}
      />
      <GroupChatPanel isActive />
    </div>
  );
}

describe('v3.0.0 local-first group-chat contracts', () => {
  beforeEach(() => {
    setCurrentSelfPeerId('local');
    window.localStorage.removeItem(GROUP_CHAT_DRAFTS_STORAGE_KEY);
    window.localStorage.removeItem(GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY);
    createdSockets.length = 0;

    mocks.nodes = [
      { id: 'local', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'node-linux', displayName: '小新 Linux', status: 'offline', isLocal: false, platform: 'linux' },
    ];

    class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      send = vi.fn();
      constructor() {
        createdSockets.push(this);
      }
      close() {
        this.readyState = 3;
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);

    mocks.listChannels.mockReset().mockResolvedValue(
      makeJsonResponse({ channels: TEST_CHANNELS, totalUnreadCount: 2 }),
    );
    mocks.listMembers.mockReset().mockResolvedValue(
      makeJsonResponse({
        members: [],
        unassignedTasks: [],
        nodes: TEST_MEMBER_NODES,
        queriedAt: '2026-12-11T01:05:00.000Z',
      }),
    );
    mocks.listMessages.mockReset().mockImplementation(async (params?: { channelId?: string }) => {
      const chId = params?.channelId ?? 'group';
      if (chId === OFFLINE_PROJECT_ID) {
        return makeJsonResponse({
          channelId: chId,
          messages: OFFLINE_MIRROR_MESSAGES,
          hasMore: false,
          latestSortKey: '0000000000202:0000:msg-202',
          unreadCount: 2,
          totalUnreadCount: 2,
        });
      }
      return makeJsonResponse({
        channelId: chId,
        messages: [],
        hasMore: false,
        latestSortKey: null,
        unreadCount: 0,
        totalUnreadCount: 2,
      });
    });
    mocks.markRead.mockReset().mockImplementation(async (body?: { channelId?: string; lastReadSortKey?: string }) =>
      makeJsonResponse({
        channelId: body?.channelId ?? 'group',
        readerId: 'user:global',
        lastReadSortKey: body?.lastReadSortKey ?? null,
        unreadCount: 0,
        totalUnreadCount: 0,
      }),
    );
    mocks.sendMessage.mockReset().mockResolvedValue(makeJsonResponse({ ok: true }));
    mocks.listAgents.mockReset().mockResolvedValue(makeJsonResponse({ agents: [] }));
    mocks.syncGetChanges.mockReset().mockResolvedValue(
      makeJsonResponse({
        latestSeq: 1,
        domains: [],
        changedChannels: [],
        ops: [],
        resetRequired: false,
      }),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  test('offline paired channel stays readable from local mirror and markRead clears its unread badge', async () => {
    render(
      <GroupChatProvider>
        <ChatWorkspaceHost />
      </GroupChatProvider>,
    );

    const offlineRow = await screen.findByTestId(`chat-channel-item-${OFFLINE_PROJECT_ID}`);
    assert.equal(offlineRow.getAttribute('data-owner-offline'), 'true');
    assert.equal(screen.getByTestId(`chat-channel-unread-${OFFLINE_PROJECT_ID}`).textContent, '2');

    // Selecting the offline paired channel renders mirrored history and calls markRead with lastReadSortKey!
    fireEvent.click(offlineRow);

    await screen.findByTestId('group-message-uid-offline-201');
    assert.ok(screen.getByTestId('group-message-uid-offline-202').textContent?.includes('离线前的历史结论'));

    await waitFor(() => {
      assert.ok(
        mocks.markRead.mock.calls.some(
          (args) =>
            args[0]?.channelId === OFFLINE_PROJECT_ID
            && args[0]?.lastReadSortKey === '0000000000202:0000:msg-202',
        ),
      );
      assert.equal(Boolean(screen.queryByTestId(`chat-channel-unread-${OFFLINE_PROJECT_ID}`)), false);
    });
  });

  test('OWNER_NODE_OFFLINE (403) preserves composer draft verbatim and surfaces warning message', async () => {
    // Channel starts online so the user can type a draft, then the remote node disconnects right before POST!
    mocks.nodes = [
      { id: 'local', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'node-linux', displayName: '小新 Linux', status: 'online', isLocal: false, platform: 'linux' },
    ];
    mocks.listChannels.mockResolvedValue(
      makeJsonResponse({
        channels: [
          TEST_CHANNELS[0],
          { ...TEST_CHANNELS[1], ownerOffline: false, unreadCount: 0 },
        ],
        totalUnreadCount: 0,
      }),
    );
    mocks.listMembers.mockResolvedValue(
      makeJsonResponse({
        members: [],
        unassignedTasks: [],
        nodes: [
          { nodeId: 'local', nodeName: 'MacBook', platform: 'darwin', reachable: true, isLocal: true },
          { nodeId: 'node-linux', nodeName: '小新 Linux', platform: 'linux', reachable: true, isLocal: false },
        ],
        queriedAt: '2026-12-11T01:05:00.000Z',
      }),
    );
    mocks.sendMessage.mockResolvedValueOnce(
      makeJsonResponse(
        {
          error: {
            code: 'OWNER_NODE_OFFLINE',
            message: '所属节点当前离线，仅支持查看历史记录，草稿已为你保留',
          },
        },
        403,
      ),
    );

    render(
      <GroupChatProvider>
        <ChatWorkspaceHost />
      </GroupChatProvider>,
    );

    const targetRow = await screen.findByTestId(`chat-channel-item-${OFFLINE_PROJECT_ID}`);
    fireEvent.click(targetRow);
    await screen.findByTestId('group-message-uid-offline-202');

    const editor = screen.getByTestId('group-chat-tiptap-editor');
    setComposerText(editor, '节点突然断线时的宝贵草稿内容');
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));

    await waitFor(() => {
      assert.equal(mocks.sendMessage.mock.calls.length, 1);
      assert.ok(screen.getByText('所属节点当前离线，仅支持查看历史记录，草稿已为你保留'));
    });

    // Channel flips to compact read-only offline banner while preserving draft in sidebar/context.
    assert.ok(screen.getByTestId('group-chat-offline-readonly-banner'));
    assert.equal(
      screen.getByTestId(`chat-channel-item-${OFFLINE_PROJECT_ID}`).getAttribute('data-owner-offline'),
      'true',
    );
    // Switch away to main group: preserved draft shows verbatim in channel sidebar preview.
    fireEvent.click(screen.getByTestId('chat-channel-item-group'));
    assert.equal(
      screen.getByTestId(`chat-channel-draft-preview-${OFFLINE_PROJECT_ID}`).textContent,
      '节点突然断线时的宝贵草稿内容',
    );
  });

  test('localChangeSeq jump on /ws/group triggers /api/sync/changes catch-up and refreshes missed messages', async () => {
    const syncMessage: GroupMessage = {
      sortKey: '0000000000501:0000:msg-501',
      msgUid: 'uid-sync-501',
      channelId: 'group',
      senderType: 'owner',
      senderName: '阿尔宙斯',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: '_friday',
      taskTitle: '星期五',
      sessionId: 'sess-friday',
      provider: 'agy',
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '通过 localChangeSeq catch-up 补齐的漏消息',
      artifacts: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-11T01:10:00.000Z',
    };

    let hasCaughtUp = false;
    mocks.listMessages.mockImplementation(async (params?: { channelId?: string }) =>
      makeJsonResponse({
        channelId: params?.channelId ?? 'group',
        messages: hasCaughtUp ? [syncMessage] : [],
        hasMore: false,
        latestSortKey: hasCaughtUp ? syncMessage.sortKey : null,
        unreadCount: 0,
        totalUnreadCount: 0,
      }),
    );
    mocks.syncGetChanges.mockImplementation(async () => {
      hasCaughtUp = true;
      return makeJsonResponse({
        latestSeq: 9,
        domains: ['message'],
        changedChannels: ['group'],
        ops: [{ seq: 9, domain: 'message', entityKey: 'uid-sync-501', payload: { channelId: 'group' } }],
        resetRequired: false,
      });
    });

    render(
      <GroupChatProvider>
        <ChatWorkspaceHost />
      </GroupChatProvider>,
    );

    await waitFor(() => {
      assert.equal(createdSockets.length, 1);
    });

    // Establish baseline localChangeSeq = 5 via group_chat.connected, then jump to localChangeSeq = 9 via sync_delta (gap of 3!).
    act(() => {
      createdSockets[0]!.onmessage?.({
        data: JSON.stringify({ type: 'group_chat.connected', localChangeSeq: 5 }),
      });
      createdSockets[0]!.onmessage?.({
        data: JSON.stringify({ type: 'sync_delta', localChangeSeq: 9, domains: ['message'] }),
      });
    });

    await waitFor(() => {
      assert.ok(mocks.syncGetChanges.mock.calls.some((args) => args[0] === 5));
    });
    const caughtUpCard = await screen.findByTestId('group-message-uid-sync-501');
    assert.ok(caughtUpCard.textContent?.includes('通过 localChangeSeq catch-up 补齐的漏消息'));
  });
});
