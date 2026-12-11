import assert from 'node:assert/strict';

import { useEffect } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import type { SyncDeltaEvent } from '@shared/sync-contract';
import { EMPTY_AGENT_AVATAR_INDEX } from '@/modules/group-chat/agentAvatarIndex';
import { resolveChannelDisplay, stripMarkdownForPreview } from '@/modules/group-chat/channelDisplay';
import { GroupChatProvider, useGroupChat } from '@/modules/group-chat/context/GroupChatContext';
import { buildOfflineRemoteNodeIdSet, mergeChatNodeStatuses } from '@/modules/group-chat/structuredMentions';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupMessage,
  WorkbenchNodeInfo,
} from '@/shared/types';

const mocks = vi.hoisted(() => ({
  listChannels: vi.fn(),
  listMembers: vi.fn(),
  listMessages: vi.fn(),
  ensureDmChannel: vi.fn(),
  listAgents: vi.fn(),
  syncGetChanges: vi.fn(),
  nodes: [] as WorkbenchNodeInfo[],
}));

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    token: 'test-token',
    user: { id: 1, username: 'boss' },
  }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'peer-mac',
    nodes: mocks.nodes,
    onlineNodes: mocks.nodes.filter((n) => n.isLocal || n.status === 'online'),
    activeNodeId: 'peer-mac',
    isLoading: false,
    isNodeOffline: (nodeId?: string | null) => {
      const target = (nodeId ?? '').trim();
      const matched = mocks.nodes.find((n) => n.id === target);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
  }),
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
      sendMessage: vi.fn(),
      markRead: vi.fn(),
      ensureDmChannel: (...args: unknown[]) => mocks.ensureDmChannel(...args),
      updateChannelAvatar: vi.fn(),
      setChannelHidden: vi.fn(),
      artifactImage: vi.fn(),
    },
  },
  getFreshAgentsSnapshot: () => null,
  subscribeAgentsSnapshot: () => () => undefined,
  readApiErrorMessage: () => null,
  readApiJson: async (resp: Response) => resp.json(),
}));

class MockWebSocket {
  static OPEN = 1;
  static instances: MockWebSocket[] = [];
  readyState = MockWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];

  constructor(_url: string) {
    MockWebSocket.instances.push(this);
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close() {
    this.readyState = 3;
  }
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const BASE_CHANNEL: GroupChannelSummary = {
  id: 'group',
  kind: 'group',
  title: '总工作群',
  participants: [],
  createdAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-10T00:00:00.000Z',
  lastMessageSortKey: '0000000000001_0000_peer-mac:1',
  lastMessagePreview: 'hello',
  lastMessageAt: '2026-12-10T00:00:00.000Z',
  lastSenderName: '阿尔宙斯',
  unreadCount: 0,
};

const BASE_MEMBERS: GroupMemberRecord[] = [
  {
    memberId: 'agent:peer-mac:_friday',
    nodeId: 'peer-mac',
    nodeName: 'MacBook',
    taskId: '_friday',
    taskTitle: '阿尔宙斯',
    taskStatus: 'in_progress',
    repos: [],
    agentId: '_friday',
    sessionId: 's1',
    sessionLabel: '阿尔宙斯',
    provider: 'agy',
    role: 'owner',
    mentionHandle: '阿尔宙斯',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: '2026-12-10T00:00:00.000Z',
    messageCount: 1,
  },
];

const BASE_MESSAGE: GroupMessage = {
  sortKey: '0000000000001_0000_peer-mac:1',
  msgUid: 'msg-1',
  channelId: 'group',
  senderType: 'owner',
  senderName: '阿尔宙斯',
  nodeId: 'peer-mac',
  nodeName: 'MacBook',
  taskId: '_friday',
  taskTitle: '阿尔宙斯',
  sessionId: 's1',
  provider: 'agy',
  kind: 'chat',
  background: null,
  conclusion: null,
  content: '初始消息',
  artifacts: [],
  mentions: [],
  needsUserAttention: false,
  createdAt: '2026-12-10T00:00:00.000Z',
};

const originalWebSocket = globalThis.WebSocket;

describe('v3.0.1 Track 1 stabilization', () => {
  beforeEach(() => {
    setCurrentSelfPeerId('peer-mac');
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    mocks.nodes = [
      {
        id: 'peer-mac',
        name: 'MacBook',
        displayName: 'MacBook',
        isLocal: true,
        status: 'online',
      },
      {
        id: 'peer-win',
        name: 'Win工作机',
        displayName: 'Win工作机',
        isLocal: false,
        status: 'online',
      },
    ];
    mocks.listChannels.mockReset();
    mocks.listMembers.mockReset();
    mocks.listMessages.mockReset();
    mocks.ensureDmChannel.mockReset();
    mocks.listAgents.mockReset();
    mocks.syncGetChanges.mockReset();

    mocks.listChannels.mockImplementation(async () =>
      jsonResponse({ channels: [BASE_CHANNEL], totalUnreadCount: 0 }),
    );
    mocks.listMembers.mockImplementation(async () =>
      jsonResponse({ members: BASE_MEMBERS, unassignedTasks: [], nodes: [] }),
    );
    mocks.listMessages.mockImplementation(async (params?: { channelId?: string }) =>
      jsonResponse({
        channelId: params?.channelId || 'group',
        messages: [BASE_MESSAGE],
        hasMore: false,
        unreadCount: 0,
        totalUnreadCount: 0,
      }),
    );
    mocks.listAgents.mockImplementation(async () => jsonResponse({ agents: [] }));
    mocks.syncGetChanges.mockImplementation(async () =>
      jsonResponse({ latestSeq: 1, domains: [], changedChannels: [], hasMore: false }),
    );
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.stubGlobal('WebSocket', originalWebSocket);
  });

  test('Task 1: single RPC timeout must NOT classify an online workbench peer as offline', () => {
    const workbenchNodes: WorkbenchNodeInfo[] = [
      { id: 'peer-mac', name: 'MacBook', displayName: 'MacBook', isLocal: true, status: 'online' },
      { id: 'peer-win', name: 'Win工作机', displayName: 'Win工作机', isLocal: false, status: 'online' },
      { id: 'peer-linux', name: 'Linux工作机', displayName: 'Linux工作机', isLocal: false, status: 'offline' },
    ];
    const memberNodes: GroupMemberNodeStatus[] = [
      { nodeId: 'peer-mac', nodeName: 'MacBook', isLocal: true, reachable: true },
      // Single RPC timeout while workbenchNodes still reports online!
      { nodeId: 'peer-win', nodeName: 'Win工作机', isLocal: false, reachable: false, reason: 'timeout' },
      { nodeId: 'peer-linux', nodeName: 'Linux工作机', isLocal: false, reachable: false, reason: 'disconnected' },
    ];

    const offlineSet = buildOfflineRemoteNodeIdSet(memberNodes, workbenchNodes);
    assert.equal(offlineSet.has('peer-win'), false, 'transient timeout on online peer must stay online');
    assert.equal(offlineSet.has('peer-linux'), true, 'offline peer must still be offline');

    const merged = mergeChatNodeStatuses(memberNodes, workbenchNodes);
    const mergedWin = merged.find((n) => n.nodeId === 'peer-win');
    const mergedLinux = merged.find((n) => n.nodeId === 'peer-linux');
    assert.equal(mergedWin?.reachable, true);
    assert.equal(mergedWin?.reason, 'timeout');
    assert.equal(mergedLinux?.reachable, false);

    // Genuine disconnect reason still marks offline even if workbenchNodes hasn't ticked yet.
    const disconnectedOfflineSet = buildOfflineRemoteNodeIdSet(
      [{ nodeId: 'peer-win', nodeName: 'Win工作机', isLocal: false, reachable: false, reason: 'disconnected' }],
      workbenchNodes,
    );
    assert.equal(disconnectedOfflineSet.has('peer-win'), true);
  });

  test('Task 3: stripMarkdownForPreview strips Markdown syntax and truncated markers without breaking snake_case or resolveChannelDisplay', () => {
    assert.equal(stripMarkdownForPreview(null), '');
    assert.equal(stripMarkdownForPreview('   '), '');
    assert.equal(
      stripMarkdownForPreview('### **双端总控自检全通过** — 详见 `pet-agent` 与 [验收单](https://example.com/a)'),
      '双端总控自检全通过 — 详见 pet-agent 与 验收单',
    );
    assert.equal(
      stripMarkdownForPreview('> - ~~旧方案~~ __新方案__ ![截图](https://example.com/1.png)'),
      '旧方案 新方案 截图',
    );
    // Truncated dangling bold / inline code markers at preview tail.
    assert.equal(stripMarkdownForPreview('**双端总控自检全...'), '双端总控自检全...');
    assert.equal(stripMarkdownForPreview('查完 `pet-ag'), '查完 pet-ag');
    // Preserve snake_case technical identifiers!
    assert.equal(
      stripMarkdownForPreview('更新 `task_management` 的 node_id 与 group_chat_sync 字段'),
      '更新 task_management 的 node_id 与 group_chat_sync 字段',
    );

    // resolveChannelDisplay remains untouched and works as before.
    const resolved = resolveChannelDisplay(
      {
        ...BASE_CHANNEL,
        id: 'group',
        kind: 'group',
        title: '总工作群',
      },
      EMPTY_AGENT_AVATAR_INDEX,
    );
    assert.equal(resolved.title, '总工作群');
  });

  test('Task 2: refreshChannels({ silent: true }) avoids loading flicker & preserves reference; bursty sync_delta coalesces silently', async () => {
    const loadingObserved: boolean[] = [];
    const box: {
      core: ReturnType<typeof useGroupChat> | null;
      renderCount: number;
    } = {
      core: null,
      renderCount: 0,
    };

    function Consumer() {
      const core = useGroupChat();
      loadingObserved.push(core.isLoadingChannels);
      useEffect(() => {
        box.core = core;
        box.renderCount += 1;
      });
      return null;
    }

    render(
      <GroupChatProvider>
        <Consumer />
      </GroupChatProvider>,
    );

    await waitFor(() => {
      assert.equal(box.core?.channels.length, 1);
      assert.equal(box.core?.isLoadingChannels, false);
      assert.equal(box.core?.isLoadingMembers, false);
    });

    const baselineChannelsRef = box.core!.channels;
    const baselineRenderCount = box.renderCount;
    loadingObserved.length = 0;

    // 1. Silent refresh with identical data must NOT flip isLoadingChannels or re-render or replace array ref.
    await act(async () => {
      await box.core!.refreshChannels({ silent: true });
    });
    assert.equal(loadingObserved.some(Boolean), false, 'silent refreshChannels must never flip isLoadingChannels=true');
    assert.equal(box.core!.channels, baselineChannelsRef, 'identical channels payload must preserve array reference');
    assert.equal(box.renderCount, baselineRenderCount, 'identical silent refreshChannels must trigger zero re-renders');

    // 2. Bursty WS sync_delta frames coalesce within debounce window into a single silent refresh.
    const ws = MockWebSocket.instances[0];
    assert.ok(ws, 'GroupChatProvider must open WebSocket');
    const channelsCallsBefore = mocks.listChannels.mock.calls.length;
    const membersCallsBefore = mocks.listMembers.mock.calls.length;
    loadingObserved.length = 0;

    const sendSyncDelta = (seq: number, domains: SyncDeltaEvent['domains']) => {
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'sync_delta',
          localChangeSeq: seq,
          domains,
          changedChannels: [],
        }),
      });
    };

    act(() => {
      sendSyncDelta(10, ['channel']);
      sendSyncDelta(11, ['read_cursor']);
      sendSyncDelta(12, ['channel', 'agent']);
      sendSyncDelta(13, ['task_member']);
    });

    await waitFor(
      () => {
        assert.equal(mocks.listChannels.mock.calls.length, channelsCallsBefore + 1);
        assert.equal(mocks.listMembers.mock.calls.length, membersCallsBefore + 1);
      },
      { timeout: 1_500 },
    );

    assert.equal(
      loadingObserved.some(Boolean),
      false,
      'background sync_delta channel refresh must stay silent with zero isLoadingChannels flicker',
    );
    assert.equal(box.core!.channels, baselineChannelsRef);

    // 3. P2-1: Non-message `updatedAt` bumps must NOT reorder channels (`lastMessageAt -> createdAt -> id`).
    const dmOlder: GroupChannelSummary = {
      ...BASE_CHANNEL,
      id: 'dm:agent:peer-mac:alpha__user:global',
      kind: 'dm',
      title: 'Alpha',
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-11T12:00:00.000Z', // newer updatedAt, but NO messages!
      lastMessageSortKey: null,
      lastMessagePreview: null,
      lastMessageAt: null,
      lastSenderName: null,
    };
    const dmNewerCreated: GroupChannelSummary = {
      ...BASE_CHANNEL,
      id: 'dm:agent:peer-mac:beta__user:global',
      kind: 'dm',
      title: 'Beta',
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
      lastMessageSortKey: null,
      lastMessagePreview: null,
      lastMessageAt: null,
      lastSenderName: null,
    };
    mocks.listChannels.mockImplementationOnce(async () =>
      jsonResponse({ channels: [BASE_CHANNEL, dmOlder, dmNewerCreated], totalUnreadCount: 0 }),
    );
    await act(async () => {
      await box.core!.refreshChannels({ silent: true });
    });
    assert.deepEqual(
      box.core!.channels.filter((ch) => ch.kind === 'dm').map((ch) => ch.id),
      [dmNewerCreated.id, dmOlder.id],
      'channels without messages must sort by createdAt -> id, ignoring non-message updatedAt bumps',
    );
  });
});
