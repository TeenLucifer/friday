import assert from 'node:assert/strict';

import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import type { SyncDeltaEvent } from '@shared/sync-contract';
import { resolveChannelOwnerNodeId } from '@/modules/group-chat/channelDisplay';
import {
  GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY,
  GROUP_CHAT_DRAFTS_STORAGE_KEY,
  GROUP_MAIN_CHANNEL_ID,
  GroupChatProvider,
  useGroupChat,
  useGroupChatDrafts,
} from '@/modules/group-chat/context/GroupChatContext';
import { GroupChatChannelSidebar } from '@/modules/group-chat/GroupChatChannelSidebar';
import { GroupChatHeader } from '@/modules/group-chat/GroupChatHeader';
import { EMPTY_AGENT_AVATAR_INDEX } from '@/modules/group-chat/agentAvatarIndex';
import {
  FRIDAY_NODE_UNPAIRED_EVENT,
  FRIDAY_SYNC_DELTA_EVENT,
  setCurrentSelfPeerId,
} from '@/shared/nodeRouting';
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
  SessionInlineRenameControl: () => <button type="button" data-testid="mock-session-inline-rename">rename</button>,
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
      setChannelHidden: vi.fn(),
      artifactImage: vi.fn(),
    },
  },
  getFreshAgentsSnapshot: () => null,
  subscribeAgentsSnapshot: () => () => undefined,
  readApiErrorMessage: () => null,
  readApiJson: async (resp: Response) => resp.json(),
}));

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const LINUX_DM_CHANNEL_ID = 'dm:agent:peer-linux:linux-eng__user:global';

const BASE_CHANNELS: GroupChannelSummary[] = [
  {
    id: GROUP_MAIN_CHANNEL_ID,
    kind: 'group',
    title: '总工作群',
    participants: [],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-11T00:00:00.000Z',
    lastMessageSortKey: '0000000000001:0000:msg-1',
    lastMessagePreview: '欢迎',
    lastMessageAt: '2026-12-11T00:00:00.000Z',
    lastSenderName: '阿尔宙斯',
    unreadCount: 0,
  },
  {
    id: LINUX_DM_CHANNEL_ID,
    kind: 'dm',
    title: 'Linux 工程师',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'peer-mac', label: '黄皮耗子' },
      {
        key: 'agent:peer-linux:linux-eng',
        kind: 'session',
        nodeId: 'peer-linux',
        nodeName: 'Linux 开发机',
        taskId: 'proj-linux',
        agentId: 'linux-eng',
        label: 'Linux 工程师',
      },
    ],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-11T01:00:00.000Z',
    lastMessageSortKey: '0000000000010:0000:msg-10',
    lastMessagePreview: '远端旧消息',
    lastMessageAt: '2026-12-11T01:00:00.000Z',
    lastSenderName: 'Linux 工程师',
    unreadCount: 1,
  },
];

describe('v3.0.0 Phase 2 Code Review regression fixes (group-chat)', () => {
  const OriginalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    setCurrentSelfPeerId('peer-mac');
    createdSockets.length = 0;
    window.localStorage.removeItem(GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY);
    window.localStorage.removeItem(GROUP_CHAT_DRAFTS_STORAGE_KEY);

    mocks.nodes = [
      { id: 'peer-mac', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'peer-win', name: 'Win工作机', displayName: 'Win工作机', status: 'offline', isLocal: false, platform: 'win32' },
      { id: 'peer-linux', name: 'Linux开发机', displayName: 'Linux开发机', status: 'online', isLocal: false, platform: 'linux' },
    ];

    mocks.listChannels.mockReset().mockResolvedValue(
      makeJsonResponse({ channels: BASE_CHANNELS, totalUnreadCount: 1 }),
    );
    mocks.listMembers.mockReset().mockResolvedValue(
      makeJsonResponse({
        members: [],
        unassignedTasks: [],
        nodes: [
          { nodeId: 'peer-mac', nodeName: 'MacBook', isLocal: true, reachable: true, platform: 'darwin' },
          { nodeId: 'peer-win', nodeName: 'Win工作机', isLocal: false, reachable: false, platform: 'win32' },
          { nodeId: 'peer-linux', nodeName: 'Linux开发机', isLocal: false, reachable: true, platform: 'linux' },
        ] satisfies GroupMemberNodeStatus[],
      }),
    );
    mocks.listAgents.mockReset().mockResolvedValue(makeJsonResponse({ agents: [] }));
    mocks.listMessages.mockReset().mockImplementation(async (params?: { channelId?: string }) => {
      const chId = params?.channelId || GROUP_MAIN_CHANNEL_ID;
      const msg: GroupMessage = {
        msgUid: `msg-${chId}-1`,
        sortKey: '0000000000010:0000:msg-10',
        channelId: chId,
        senderType: 'member',
        senderName: 'Linux 工程师',
        nodeId: chId === LINUX_DM_CHANNEL_ID ? 'peer-linux' : 'peer-mac',
        nodeName: chId === LINUX_DM_CHANNEL_ID ? 'Linux开发机' : 'MacBook',
        taskId: 'proj-linux',
        taskTitle: 'Linux 项目',
        sessionId: 'sess-linux',
        provider: 'claude',
        kind: 'chat',
        background: null,
        conclusion: null,
        content: `hello from ${chId}`,
        artifacts: [],
        attachments: [],
        mentions: [],
        needsUserAttention: false,
        createdAt: '2026-12-11T01:00:00.000Z',
      };
      return makeJsonResponse({ channelId: chId, messages: [msg], hasMore: false });
    });
    mocks.syncGetChanges.mockReset();

    class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor() {
        createdSockets.push(this);
      }
    }
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    cleanup();
    globalThis.WebSocket = OriginalWebSocket;
  });

  test('P1-1: catchUpSyncChanges queues concurrent higher sync_delta, paginates >500 truncated ops, strips read_cursor @ prefix, and resets on seq rollback', async () => {
    let resolveFirstPage!: (resp: Response) => void;
    const firstPagePromise = new Promise<Response>((resolve) => {
      resolveFirstPage = resolve;
    });

    const receivedDeltaEvents: SyncDeltaEvent[] = [];
    const onDelta = (e: Event) => {
      receivedDeltaEvents.push((e as CustomEvent<SyncDeltaEvent>).detail);
    };
    window.addEventListener(FRIDAY_SYNC_DELTA_EVENT, onDelta);

    try {
      mocks.syncGetChanges.mockImplementation((sinceSeq: number) => {
        if (sinceSeq === 10) return firstPagePromise;
        if (sinceSeq === 510) {
          return Promise.resolve(
            makeJsonResponse({
              latestSeq: 620,
              sinceSeq: 510,
              hasMore: false,
              domains: ['message', 'read_cursor'],
              changedChannels: [],
              ops: [
                {
                  originPeerId: 'peer-win',
                  originEpoch: 'ep-1',
                  originSeq: 600,
                  hlc: '0000000000600:0000:peer-win',
                  domain: 'read_cursor',
                  entityKey: 'user:global@dm:clean-channel',
                  opType: 'upsert',
                  payload: {},
                  localChangeSeq: 600,
                },
                {
                  originPeerId: 'peer-win',
                  originEpoch: 'ep-1',
                  originSeq: 620,
                  hlc: '0000000000620:0000:peer-win',
                  domain: 'message',
                  entityKey: 'msg-620',
                  opType: 'append',
                  payload: { channelId: 'group' },
                  localChangeSeq: 620,
                },
              ],
            }),
          );
        }
        if (sinceSeq === 620) {
          return Promise.resolve(
            makeJsonResponse({
              latestSeq: 650,
              sinceSeq: 620,
              hasMore: false,
              domains: ['blob'],
              changedChannels: [],
              ops: [
                {
                  originPeerId: 'peer-win',
                  originEpoch: 'ep-1',
                  originSeq: 650,
                  hlc: '0000000000650:0000:peer-win',
                  domain: 'blob',
                  entityKey: 'sha-1',
                  opType: 'upsert',
                  payload: {},
                  localChangeSeq: 650,
                },
              ],
            }),
          );
        }
        return Promise.resolve(
          makeJsonResponse({ latestSeq: sinceSeq, sinceSeq, hasMore: false, domains: [], changedChannels: [], ops: [] }),
        );
      });

      const ctxRef: { current: ReturnType<typeof useGroupChat> | null } = { current: null };
      function Probe() {
        const ctx = useGroupChat();
        useEffect(() => {
          ctxRef.current = ctx;
        }, [ctx]);
        return null;
      }

      render(
        <GroupChatProvider>
          <Probe />
        </GroupChatProvider>,
      );

      await waitFor(() => {
        assert.equal(createdSockets.length, 1);
      });
      const sock = createdSockets[0]!;

      // Initial WS connect sets watermark to 10.
      act(() => {
        sock.onopen?.();
        sock.onmessage?.({
          data: JSON.stringify({
            type: 'group_chat.connected',
            selfPeerId: 'peer-mac',
            localChangeSeq: 10,
            channels: BASE_CHANNELS,
          }),
        });
      });

      // Gap jump 10 -> 620 triggers first catchUpSyncChanges(10) (in-flight).
      act(() => {
        sock.onmessage?.({
          data: JSON.stringify({
            type: 'sync_delta',
            localChangeSeq: 620,
            domains: ['message'],
            changedChannels: ['group'],
          }),
        });
      });
      assert.deepEqual(mocks.syncGetChanges.mock.calls.map((c) => c[0]), [10]);

      // While getChanges(10) is still in-flight, an even higher sync_delta (650) arrives -> MUST be queued!
      act(() => {
        sock.onmessage?.({
          data: JSON.stringify({
            type: 'sync_delta',
            localChangeSeq: 650,
            domains: ['blob'],
            changedChannels: [],
          }),
        });
      });
      assert.equal(mocks.syncGetChanges.mock.calls.length, 1);

      // Resolve page 1 (truncated at 510 with hasMore: true) -> must paginate to 510, then auto-drain queued target 650!
      await act(async () => {
        resolveFirstPage(
          makeJsonResponse({
            latestSeq: 620,
            sinceSeq: 10,
            hasMore: true,
            domains: ['agent'],
            changedChannels: [],
            ops: [
              {
                originPeerId: 'peer-win',
                originEpoch: 'ep-1',
                originSeq: 510,
                hlc: '0000000000510:0000:peer-win',
                domain: 'agent',
                entityKey: 'peer-win:eng-1',
                opType: 'upsert',
                payload: {},
                localChangeSeq: 510,
              },
            ],
          }),
        );
      });

      await waitFor(() => {
        assert.deepEqual(mocks.syncGetChanges.mock.calls.map((c) => c[0]), [10, 510, 620]);
      });

      // Verify paginated batch merged all domains & stripped `user:global@` from read_cursor entityKey.
      const batchEvent = receivedDeltaEvents.find((ev) => ev.localChangeSeq === 620);
      assert.ok(batchEvent, 'Expected merged sync_delta event at seq 620');
      assert.ok(batchEvent.domains.includes('agent'));
      assert.ok(batchEvent.domains.includes('message'));
      assert.ok(batchEvent.domains.includes('read_cursor'));
      assert.ok(batchEvent.changedChannels.includes('dm:clean-channel'));
      assert.equal(batchEvent.changedChannels.includes('user:global@dm:clean-channel'), false);

      // Verify queued 650 catch-up also applied blob domain -> incremented blobSyncVersion.
      await waitFor(() => {
        assert.ok((ctxRef.current?.blobSyncVersion ?? 0) >= 1);
      });

      // Server DB rebuild: incoming sync_delta seq rolls back from 650 -> 3 -> forces full refresh & resets watermark.
      const channelsCallsBeforeReset = mocks.listChannels.mock.calls.length;
      act(() => {
        sock.onmessage?.({
          data: JSON.stringify({
            type: 'sync_delta',
            localChangeSeq: 3,
            domains: ['channel'],
            changedChannels: [],
          }),
        });
      });

      await waitFor(() => {
        assert.ok(mocks.listChannels.mock.calls.length > channelsCallsBeforeReset);
      });
      const resetEvent = receivedDeltaEvents[receivedDeltaEvents.length - 1];
      assert.equal(resetEvent?.localChangeSeq, 3);
      assert.ok(resetEvent?.domains.includes('node'));
      assert.ok(resetEvent?.domains.includes('message'));

      // Next sequential delta (seq 4) applies normally (watermark was NOT stuck at 650!).
      act(() => {
        sock.onmessage?.({
          data: JSON.stringify({
            type: 'sync_delta',
            localChangeSeq: 4,
            domains: ['task'],
            changedChannels: [],
          }),
        });
      });
      const seq4Event = receivedDeltaEvents[receivedDeltaEvents.length - 1];
      assert.equal(seq4Event?.localChangeSeq, 4);
      assert.deepEqual(seq4Event?.domains, ['task']);
    } finally {
      window.removeEventListener(FRIDAY_SYNC_DELTA_EVENT, onDelta);
    }
  });

  test('P1-4: unpairing the active remote node immediately switches activeChannelId back to group and clears cached messages and draft', async () => {
    const stateRef: {
      chat: ReturnType<typeof useGroupChat> | null;
      drafts: ReturnType<typeof useGroupChatDrafts> | null;
    } = { chat: null, drafts: null };

    function Probe() {
      const chat = useGroupChat();
      const drafts = useGroupChatDrafts();
      useEffect(() => {
        stateRef.chat = chat;
        stateRef.drafts = drafts;
      }, [chat, drafts]);
      return null;
    }

    render(
      <GroupChatProvider>
        <Probe />
      </GroupChatProvider>,
    );

    await waitFor(() => {
      assert.ok(stateRef.chat?.channels.some((ch) => ch.id === LINUX_DM_CHANNEL_ID));
    });

    // Switch to Linux DM channel, wait for messages to load, and write a composer draft.
    act(() => {
      stateRef.chat!.selectChannel(LINUX_DM_CHANNEL_ID);
      stateRef.drafts!.setChannelDraftText(LINUX_DM_CHANNEL_ID, '未发送的草稿');
    });

    await waitFor(() => {
      assert.equal(stateRef.chat?.activeChannelId, LINUX_DM_CHANNEL_ID);
      assert.equal(stateRef.chat?.messagesByChannel[LINUX_DM_CHANNEL_ID]?.length, 1);
      assert.equal(stateRef.drafts?.draftsByChannel[LINUX_DM_CHANNEL_ID]?.text, '未发送的草稿');
    });

    // Backend returns only main group after unpair.
    mocks.listChannels.mockResolvedValue(
      makeJsonResponse({ channels: [BASE_CHANNELS[0]], totalUnreadCount: 0 }),
    );

    // Unpair peer-linux -> active channel MUST switch back to 'group' & purge messages + draft!
    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_NODE_UNPAIRED_EVENT, { detail: { peerId: 'peer-linux' } }),
      );
    });

    await waitFor(() => {
      assert.equal(stateRef.chat?.activeChannelId, GROUP_MAIN_CHANNEL_ID);
      assert.equal(stateRef.chat?.activeChannel.id, GROUP_MAIN_CHANNEL_ID);
      assert.equal(Boolean(stateRef.chat?.messagesByChannel[LINUX_DM_CHANNEL_ID]), false);
      assert.equal(Boolean(stateRef.drafts?.draftsByChannel[LINUX_DM_CHANNEL_ID]), false);
      assert.equal(stateRef.chat?.channels.some((ch) => ch.id === LINUX_DM_CHANNEL_ID), false);
    });
  });

  test('P1-5: GroupChatHeader locks project avatar edit when offline/archived, locks offline DM inline rename, and disables only offline node terminal in dual-agent DM', () => {
    const onOpenProjectAvatarPicker = vi.fn();
    const onOpenMessageTerminal = vi.fn();

    const baseHeaderProps = {
      members: [],
      nodes: [
        { nodeId: 'peer-mac', nodeName: 'MacBook', isLocal: true, reachable: true, platform: 'darwin' },
        { nodeId: 'peer-win', nodeName: 'Win工作机', isLocal: false, reachable: false, platform: 'win32' },
      ] satisfies GroupMemberNodeStatus[],
      agentAvatarIndex: EMPTY_AGENT_AVATAR_INDEX,
      busyChannelByMember: new Map<string, string>(),
      isActiveDmPinned: false,
      membersSidebarOpen: false,
      mobileChannelsOpen: false,
      connectionStatus: 'connected' as const,
      projectGroupTarget: null,
      primaryDmTarget: null,
      dmPersonalContext: null,
      isDmPersonalDirActive: false,
      onToggleMobileChannels: vi.fn(),
      onOpenProjectAvatarPicker,
      onRefreshMembersAndChannels: vi.fn(),
      onToggleRepoDrawer: vi.fn(),
      onOpenTaskFile: vi.fn(),
      onToggleMembersSidebar: vi.fn(),
      onToggleChannelPin: vi.fn(),
      onOpenMessageTerminal,
    };

    // 1. Offline project group: avatar picker button is disabled.
    const offlineProjectChannel: GroupChannelSummary = {
      id: 'project:a1d4a500-7b2e-4c91-8a11-000000000099',
      kind: 'group',
      title: 'Win 离线项目群',
      projectId: 'win-proj',
      projectNodeId: 'peer-win',
      ownerOffline: true,
      participants: [],
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
      lastMessageSortKey: null,
      lastMessagePreview: null,
      lastMessageAt: null,
      lastSenderName: null,
      unreadCount: 0,
    };

    const { rerender } = render(
      <GroupChatHeader
        {...baseHeaderProps}
        activeChannel={offlineProjectChannel}
        activeChannelId={offlineProjectChannel.id}
        channelDisplay={{
          title: 'Win 离线项目群',
          badge: null,
          avatarMode: 'group',
          primaryAgent: null,
          secondaryAgent: null,
          focusAgent: null,
        }}
        headerSubtitle="项目专属群聊"
        agentParticipants={[]}
        isProjectGroup
        isArchivedProjectGroup={false}
        isOwnerOffline
        isGroupChannel
        isTransparentAgentDm={false}
      />,
    );

    const avatarTrigger = screen.getByTestId('project-group-avatar-trigger') as HTMLButtonElement;
    assert.equal(avatarTrigger.disabled, true);
    fireEvent.click(avatarTrigger);
    assert.equal(onOpenProjectAvatarPicker.mock.calls.length, 0);

    // 1b. Archived online project group: avatar picker button is ALSO disabled.
    rerender(
      <GroupChatHeader
        {...baseHeaderProps}
        activeChannel={{ ...offlineProjectChannel, ownerOffline: false, projectStatus: 'archived' }}
        activeChannelId={offlineProjectChannel.id}
        channelDisplay={{
          title: '已结项项目群',
          badge: null,
          avatarMode: 'group',
          primaryAgent: null,
          secondaryAgent: null,
          focusAgent: null,
        }}
        headerSubtitle="已结项项目群"
        agentParticipants={[]}
        isProjectGroup
        isArchivedProjectGroup
        isOwnerOffline={false}
        isGroupChannel
        isTransparentAgentDm={false}
      />,
    );
    const archivedAvatarTrigger = screen.getByTestId('project-group-avatar-trigger') as HTMLButtonElement;
    assert.equal(archivedAvatarTrigger.disabled, true);
    fireEvent.click(archivedAvatarTrigger);
    assert.equal(onOpenProjectAvatarPicker.mock.calls.length, 0);

    // 2. Offline 1v1 DM: renders read-only label instead of SessionInlineRenameControl.
    const offlineDmChannel: GroupChannelSummary = {
      id: 'dm:agent:peer-win:win-eng__user:global',
      kind: 'dm',
      title: 'Win 工程师',
      ownerOffline: true,
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'peer-mac', label: '黄皮耗子' },
        {
          key: 'agent:peer-win:win-eng',
          kind: 'session',
          nodeId: 'peer-win',
          taskId: 'proj-win',
          sessionId: 'sess-win-1',
          label: 'Win 工程师',
        },
      ],
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
      lastMessageSortKey: null,
      lastMessagePreview: null,
      lastMessageAt: null,
      lastSenderName: null,
      unreadCount: 0,
    };

    rerender(
      <GroupChatHeader
        {...baseHeaderProps}
        activeChannel={offlineDmChannel}
        activeChannelId={offlineDmChannel.id}
        channelDisplay={{
          title: 'Win 工程师',
          badge: null,
          avatarMode: 'single',
          primaryAgent: offlineDmChannel.participants[1]!,
          secondaryAgent: null,
          focusAgent: offlineDmChannel.participants[1]!,
        }}
        headerSubtitle="单聊 · Win工作机"
        agentParticipants={[offlineDmChannel.participants[1]!]}
        isProjectGroup={false}
        isArchivedProjectGroup={false}
        isOwnerOffline
        isGroupChannel={false}
        isTransparentAgentDm={false}
        primaryDmTarget={{
          taskId: 'proj-win',
          nodeId: 'peer-win',
          sessionId: 'sess-win-1',
          provider: 'claude',
          isOwner: false,
          taskTitle: 'Win 项目',
          sessionLabel: 'Win 工程师',
          hasExplicitLabel: true,
          hasResolvedTask: true,
        }}
      />,
    );

    assert.equal(Boolean(screen.queryByTestId('mock-session-inline-rename')), false);
    assert.equal(screen.getByTestId('chat-header-session-rename-readonly').textContent, 'Win 工程师');

    // 3. Cross-node Dual-Agent DM (Mac online + Win offline): Mac terminal enabled, Win terminal disabled.
    const dualParticipants = [
      {
        key: 'agent:peer-mac:mac-eng',
        kind: 'session' as const,
        nodeId: 'peer-mac',
        taskId: 'task-mac',
        sessionId: 'sess-mac',
        label: 'Mac 工程',
      },
      {
        key: 'agent:peer-win:win-eng',
        kind: 'session' as const,
        nodeId: 'peer-win',
        taskId: 'task-win',
        sessionId: 'sess-win',
        label: 'Win 工程',
      },
    ];
    const dualDmChannel: GroupChannelSummary = {
      id: 'dm:agent:peer-mac:mac-eng__agent:peer-win:win-eng',
      kind: 'dm',
      title: 'Mac 工程 ↔ Win 工程',
      participants: dualParticipants,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
      lastMessageSortKey: null,
      lastMessagePreview: null,
      lastMessageAt: null,
      lastSenderName: null,
      unreadCount: 0,
    };

    rerender(
      <GroupChatHeader
        {...baseHeaderProps}
        activeChannel={dualDmChannel}
        activeChannelId={dualDmChannel.id}
        channelDisplay={{
          title: 'Mac 工程 ↔ Win 工程',
          badge: null,
          avatarMode: 'dual',
          primaryAgent: dualParticipants[0]!,
          secondaryAgent: dualParticipants[1]!,
          focusAgent: dualParticipants[0]!,
        }}
        headerSubtitle="透明围观中"
        agentParticipants={dualParticipants}
        isProjectGroup={false}
        isArchivedProjectGroup={false}
        isOwnerOffline={false}
        isGroupChannel={false}
        isTransparentAgentDm
      />,
    );

    fireEvent.click(screen.getByTestId('chat-header-more-menu-trigger'));
    const macBtn = screen.getByTestId('chat-header-open-terminal-task-mac-sess-mac') as HTMLButtonElement;
    const winBtn = screen.getByTestId('chat-header-open-terminal-task-win-sess-win') as HTMLButtonElement;
    assert.equal(macBtn.disabled, false);
    assert.equal(winBtn.disabled, true);

    fireEvent.click(winBtn);
    assert.equal(onOpenMessageTerminal.mock.calls.length, 0);
    fireEvent.click(macBtn);
    assert.equal(onOpenMessageTerminal.mock.calls.length, 1);
    assert.equal(onOpenMessageTerminal.mock.calls[0]?.[0]?.nodeId, 'peer-mac');
  });

  test('P1-5, P2-1, P2-2: canonical DM owner parsing, offline project sidebar context menu locks edit-badge while allowing read-only project detail, and collapsed node unread excludes archived projects', () => {
    // P2-1: resolveChannelOwnerNodeId uses @shared/sync-contract canonical DM parsing cleanly.
    const canonicalDmNoParticipants: GroupChannelSummary = {
      id: 'dm:agent:peer-win:eng-4__user:global',
      kind: 'dm',
      title: 'Win 工程 4 号',
      participants: [],
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
      lastMessageSortKey: null,
      lastMessagePreview: null,
      lastMessageAt: null,
      lastSenderName: null,
      unreadCount: 0,
    };
    assert.equal(resolveChannelOwnerNodeId(canonicalDmNoParticipants), 'peer-win');

    // P1-5 & P2-2: GroupChatChannelSidebar context menu & collapsed node unread count.
    const winActiveProject: GroupChannelSummary = {
      id: 'project:a1d4a500-7b2e-4c91-8a11-000000000010',
      kind: 'group',
      title: 'Win 活跃项目',
      projectId: 'win-active',
      projectNodeId: 'peer-win',
      projectStatus: 'in_progress',
      ownerOffline: true,
      participants: [],
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
      lastMessageSortKey: '0000000000020:0000:msg-20',
      lastMessagePreview: '活跃未读',
      lastMessageAt: '2026-12-11T00:00:00.000Z',
      lastSenderName: 'Win 工程',
      unreadCount: 2,
    };
    const winArchivedProject: GroupChannelSummary = {
      id: 'project:a1d4a500-7b2e-4c91-8a11-000000000011',
      kind: 'group',
      title: 'Win 已归档项目',
      projectId: 'win-archived',
      projectNodeId: 'peer-win',
      projectStatus: 'archived',
      ownerOffline: true,
      participants: [],
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:00.000Z',
      lastMessageSortKey: '0000000000005:0000:msg-5',
      lastMessagePreview: '归档旧未读',
      lastMessageAt: '2026-12-09T00:00:00.000Z',
      lastSenderName: 'Win 工程',
      unreadCount: 7,
    };

    render(
      <GroupChatChannelSidebar
        channels={[BASE_CHANNELS[0]!, winActiveProject, winArchivedProject]}
        activeChannelId={GROUP_MAIN_CHANNEL_ID}
        members={[]}
        unassignedTasks={[]}
        nodes={[
          { nodeId: 'peer-mac', nodeName: 'MacBook', isLocal: true, reachable: true, platform: 'darwin' },
          { nodeId: 'peer-win', nodeName: 'Win工作机', isLocal: false, reachable: false, platform: 'win32' },
        ]}
        onlineMemberCount={1}
        onSelectChannel={vi.fn()}
        onStartDm={async () => null}
      />,
    );

    // Active offline Win project is visible in flat list with unread=2; archived project is collapsed under `chat-archived-section`.
    assert.equal(screen.getByTestId(`chat-channel-unread-${winActiveProject.id}`).textContent?.trim(), '2');
    assert.equal(screen.queryByTestId(`chat-channel-item-${winArchivedProject.id}`), null);

    // Open context menu on offline active project group.
    fireEvent.contextMenu(screen.getByTestId(`chat-channel-item-${winActiveProject.id}`), {
      clientX: 120,
      clientY: 160,
    });
    const menu = screen.getByTestId('chat-channel-context-menu');
    const detailBtn = within(menu).getByText('打开项目详情（离线只读）').closest('button') as HTMLButtonElement;
    const dirBtn = within(menu).getByText('打开项目目录（节点离线）').closest('button') as HTMLButtonElement;
    assert.equal(detailBtn.disabled, false);
    assert.equal(dirBtn.disabled, true);
    assert.equal(within(menu).queryByText(/修改群徽章/), null);
    assert.equal(within(menu).queryByText(/归档项目/), null);
  });
});
