import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import {
  GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY,
  GROUP_CHAT_DRAFTS_STORAGE_KEY,
  GroupChatProvider,
  useGroupChat,
} from '@/modules/group-chat/context/GroupChatContext';
import { GroupChatChannelSidebar } from '@/modules/group-chat/GroupChatChannelSidebar';
import { GroupChatPanel } from '@/modules/group-chat/GroupChatSidebar';
import { HIDDEN_CHANNELS_STORAGE_KEY, hideChannel } from '@/modules/group-chat/hiddenChannelsStore';
import { setComposerText, getComposerText } from '@/modules/group-chat/tests/tiptapTestHelpers';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupMessage,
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
  nodes: [
    { id: 'local', name: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'node-win', name: 'Win主机', status: 'online', isLocal: false, platform: 'win32' },
    { id: 'node-linux', name: '小新Linux', status: 'offline', isLocal: false, platform: 'linux' },
  ] as Array<{ id: string; name: string; status: string; isLocal: boolean; platform?: string }>,
}));

const createdSockets: MockSocketInstance[] = [];

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    token: 'test-token',
    user: { id: 1, username: 'tester' },
  }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    nodes: mocks.nodes,
    onlineNodes: mocks.nodes.filter((n) => n.isLocal || n.status === 'online'),
    isLoading: false,
  }),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: [],
    localFridayTask: null,
    availableRepos: [],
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

vi.mock('@/modules/im-bridge', () => ({
  FeishuChannelSyncButton: () => null,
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
  readApiErrorMessage: () => null,
  readApiJson: async (resp: Response) => resp.json(),
}));

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeMessage(id: number, channelId: string, overrides: Partial<GroupMessage> = {}): GroupMessage {
  const ts = new Date(Date.parse('2026-12-11T00:00:00.000Z') + id * 1000).toISOString();
  return {
    sortKey: `${String(id).padStart(13, '0')}:0000:msg-${id}`,
    msgUid: `msg-${id}`,
    channelId,
    senderType: 'member',
    senderName: 'Worker',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'proj-a',
    taskTitle: 'Proj A',
    sessionId: 'sess-1',
    provider: 'claude',
    kind: 'chat',
    background: null,
    conclusion: null,
    content: `MSG_${id}`,
    artifacts: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: ts,
    ...overrides,
  };
}

const DEFAULT_CHANNELS: GroupChannelSummary[] = [
  {
    id: 'group',
    kind: 'group',
    title: '总工作群',
    participants: [],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    lastMessageSortKey: '0000000000001:0000:msg-1',
    lastMessagePreview: 'hello',
    lastMessageAt: '2026-12-10T00:00:00.000Z',
    lastSenderName: '黄皮耗子',
    unreadCount: 0,
  },
  {
    id: 'project:local:proj-archived',
    kind: 'group',
    title: '已归档项目 · 项目群',
    projectId: 'proj-archived',
    projectNodeId: 'local',
    projectStatus: 'archived',
    participants: [
      {
        key: 'agent:local:worker-1',
        kind: 'session',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'proj-archived',
        sessionId: 'sess-1',
        label: '工程 1 号',
      },
    ],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T01:00:00.000Z',
    lastMessageSortKey: '0000000000010:0000:msg-10',
    lastMessagePreview: '已结项',
    lastMessageAt: '2026-12-10T01:00:00.000Z',
    lastSenderName: '工程 1 号',
    unreadCount: 0,
  },
  {
    id: 'project:node-win:e2e-project-a',
    kind: 'group',
    title: 'E2E Project A · 项目群',
    projectId: 'e2e-project-a',
    projectNodeId: 'node-win',
    projectStatus: 'in_progress',
    participants: [
      {
        key: 'agent:node-win:e2e-worker-c',
        kind: 'session',
        nodeId: 'node-win',
        nodeName: 'Win主机',
        taskId: 'e2e-project-a',
        sessionId: 'sess-c',
        label: 'E2E Worker c',
      },
    ],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: new Date(Date.now() - 5_000).toISOString(),
    lastMessageSortKey: '0000000000050:0000:msg-50',
    lastMessagePreview: '@E2E Worker c 请处理',
    lastMessageAt: new Date(Date.now() - 5_000).toISOString(),
    lastSenderName: '黄皮耗子',
    unreadCount: 0,
  },
];

const DEFAULT_MEMBER_NODES: GroupMemberNodeStatus[] = [
  { nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true, platform: 'darwin' },
  { nodeId: 'node-win', nodeName: 'Win主机', reachable: true, isLocal: false, platform: 'win32' },
  { nodeId: 'node-linux', nodeName: '小新Linux', reachable: false, isLocal: false, platform: 'linux' },
];

describe('v2.10.0 group-chat fixes (B04, B12, B13, B15, B16, B18, B19, R01, R02)', () => {
  const originalInnerWidth = window.innerWidth;

  beforeEach(() => {
    setCurrentSelfPeerId('local');
    window.localStorage.removeItem(GROUP_CHAT_DRAFTS_STORAGE_KEY);
    window.localStorage.removeItem(GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY);
    window.localStorage.removeItem(HIDDEN_CHANNELS_STORAGE_KEY);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    createdSockets.length = 0;

    mocks.nodes = [
      { id: 'local', name: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'node-win', name: 'Win主机', status: 'online', isLocal: false, platform: 'win32' },
      { id: 'node-linux', name: '小新Linux', status: 'offline', isLocal: false, platform: 'linux' },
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
      makeJsonResponse({ channels: DEFAULT_CHANNELS, totalUnreadCount: 0 }),
    );
    mocks.listMembers.mockReset().mockResolvedValue(
      makeJsonResponse({
        members: [],
        unassignedTasks: [],
        nodes: DEFAULT_MEMBER_NODES,
        queriedAt: '2026-12-11T00:00:00.000Z',
      }),
    );
    mocks.listMessages.mockReset().mockImplementation(async (params?: { channelId?: string }) =>
      makeJsonResponse({
        channelId: params?.channelId ?? 'group',
        messages: [],
        hasMore: false,
        latestId: 0,
        unreadCount: 0,
        totalUnreadCount: 0,
      }),
    );
    mocks.sendMessage.mockReset().mockResolvedValue(makeJsonResponse({ ok: true }));
    mocks.markRead.mockReset().mockResolvedValue(
      makeJsonResponse({ channelId: 'group', readerId: 'user:global', lastMessageSortKey: null, unreadCount: 0, totalUnreadCount: 0 }),
    );
    mocks.listAgents.mockReset().mockResolvedValue(makeJsonResponse({ agents: [] }));
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test('B04 + Event Bridge + R02: WS agents_updated/agent_meta_updated/tasks_updated/read_cursor_updated dispatch events and sync unread', async () => {
    const channelsWithUnread: GroupChannelSummary[] = [
      { ...DEFAULT_CHANNELS[0], unreadCount: 0 },
      { ...DEFAULT_CHANNELS[2], unreadCount: 3 },
    ];
    mocks.listChannels.mockResolvedValue(
      makeJsonResponse({ channels: channelsWithUnread, totalUnreadCount: 3 }),
    );

    const agentsUpdatedEvents: CustomEvent[] = [];
    const tasksUpdatedEvents: CustomEvent[] = [];
    const onAgents = (e: Event) => agentsUpdatedEvents.push(e as CustomEvent);
    const onTasks = (e: Event) => tasksUpdatedEvents.push(e as CustomEvent);
    window.addEventListener('friday:agents-updated', onAgents);
    window.addEventListener('friday:tasks-updated', onTasks);

    const stateBox: { ctx: ReturnType<typeof useGroupChat> | null } = { ctx: null };
    function Probe() {
      const ctx = useGroupChat();
      useEffect(() => {
        stateBox.ctx = ctx;
      });
      return null;
    }

    try {
      render(
        <GroupChatProvider>
          <Probe />
        </GroupChatProvider>,
      );

      await waitFor(() => {
        assert.equal(createdSockets.length, 1);
        assert.equal(stateBox.ctx?.totalUnreadCount, 3);
      });

      const listAgentsBefore = mocks.listAgents.mock.calls.length;
      const listChannelsBefore = mocks.listChannels.mock.calls.length;

      // 1. agents_updated & agent_meta_updated dispatch friday:agents-updated and force-refresh avatars/members/channels.
      act(() => {
        createdSockets[0]!.onmessage?.({
          data: JSON.stringify({ type: 'agents_updated', nodeId: 'local', agentId: 'worker-b' }),
        });
        createdSockets[0]!.onmessage?.({
          data: JSON.stringify({ type: 'agent_meta_updated', nodeId: 'node-win', agentId: 'worker-c' }),
        });
      });
      assert.equal(agentsUpdatedEvents.length, 2);
      assert.equal(agentsUpdatedEvents[0]!.detail.nodeId, 'local');
      await waitFor(() => {
        assert.ok(mocks.listAgents.mock.calls.length > listAgentsBefore);
        assert.ok(mocks.listChannels.mock.calls.length > listChannelsBefore);
      });

      // 2. tasks_updated dispatches friday:tasks-updated with nodeId detail.
      act(() => {
        createdSockets[0]!.onmessage?.({
          data: JSON.stringify({ type: 'tasks_updated', nodeId: 'node-win', taskId: 'proj-x' }),
        });
      });
      assert.equal(tasksUpdatedEvents.length, 1);
      assert.equal(tasksUpdatedEvents[0]!.detail.nodeId, 'node-win');

      // 3. R02: read_cursor_updated immediately zeroes the channel's unreadCount and visible totalUnreadCount.
      act(() => {
        createdSockets[0]!.onmessage?.({
          data: JSON.stringify({
            type: 'read_cursor_updated',
            channelId: 'project:node-win:e2e-project-a',
            lastMessageSortKey: '0000000000050:0000:msg-50',
            unreadCount: 0,
            totalUnreadCount: 0,
          }),
        });
      });
      await waitFor(() => {
        assert.equal(stateBox.ctx?.totalUnreadCount, 0);
        const proj = stateBox.ctx?.channels.find((c) => c.id === 'project:node-win:e2e-project-a');
        assert.equal(proj?.unreadCount, 0);
      });
    } finally {
      window.removeEventListener('friday:agents-updated', onAgents);
      window.removeEventListener('friday:tasks-updated', onTasks);
    }
  });

  test('B12: archived project group locks composer in read-only mode with banner and blocks UI message submission', async () => {
    window.localStorage.setItem(GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY, 'project:local:proj-archived');

    render(
      <GroupChatProvider>
        <GroupChatPanel isActive />
      </GroupChatProvider>,
    );

    const banner = await screen.findByTestId('group-chat-archived-readonly-banner');
    assert.ok(banner.textContent?.includes('已结项归档'));
    assert.equal(screen.getByTestId('group-chat-composer-card').getAttribute('data-readonly'), 'true');

    const editor = screen.getByTestId('group-chat-tiptap-editor');
    assert.equal(editor.getAttribute('contenteditable'), 'false');
    assert.equal(editor.getAttribute('aria-disabled'), 'true');

    const sendBtn = screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement;
    const uploadBtn = screen.getByRole('button', { name: '上传图片' }) as HTMLButtonElement;
    const mentionBtn = screen.getByRole('button', { name: '插入 @' }) as HTMLButtonElement;
    assert.equal(sendBtn.disabled, true);
    assert.equal(uploadBtn.disabled, true);
    assert.equal(mentionBtn.disabled, true);

    fireEvent.click(sendBtn);
    assert.equal(mocks.sendMessage.mock.calls.length, 0);
  });

  test('B13: groupChatMarkdown.css enforces high-contrast pre surface and transparent pre code background', () => {
    const cssPath = path.resolve(process.cwd(), 'src/modules/group-chat/groupChatMarkdown.css');
    const css = fs.readFileSync(cssPath, 'utf8');
    assert.match(css, /\.group-chat-markdown pre\s*\{[\s\S]*background-color:\s*#1f2937/);
    assert.match(css, /\.group-chat-markdown pre\s*\{[\s\S]*color:\s*#e5e7eb/);
    assert.match(css, /\.group-chat-markdown pre code\s*\{[\s\S]*background-color:\s*transparent\s*!important/);
    assert.match(css, /\.group-chat-markdown pre code\s*\{[\s\S]*color:\s*inherit\s*!important/);
  });

  test('B15: persists activeChannelId and unsent draft to localStorage and restores both after refresh/remount', async () => {
    const targetChannelId = 'project:node-win:e2e-project-a';

    function ChannelSwitcher() {
      const { selectChannel } = useGroupChat();
      return (
        <button type="button" data-testid="switch-to-proj-a" onClick={() => selectChannel(targetChannelId)}>
          Switch
        </button>
      );
    }

    const firstMount = render(
      <GroupChatProvider>
        <ChannelSwitcher />
        <GroupChatPanel isActive />
      </GroupChatProvider>,
    );

    await screen.findByTestId('group-chat-tiptap-editor');
    fireEvent.click(screen.getByTestId('switch-to-proj-a'));
    await waitFor(() => {
      assert.equal(window.localStorage.getItem(GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY), targetChannelId);
    });

    const editorEl = screen.getByTestId('group-chat-tiptap-editor');
    setComposerText(editorEl, 'R2_DRAFT_PERSIST_SECOND 🦕');
    await waitFor(() => {
      const saved = window.localStorage.getItem(GROUP_CHAT_DRAFTS_STORAGE_KEY);
      assert.ok(saved && saved.includes('R2_DRAFT_PERSIST_SECOND 🦕'));
    });

    // Simulate full browser page refresh by unmounting and mounting fresh provider + panel.
    firstMount.unmount();

    const restoredBox: { activeChannelId: string | null } = { activeChannelId: null };
    function ReadActive() {
      const { activeChannelId } = useGroupChat();
      useEffect(() => {
        restoredBox.activeChannelId = activeChannelId;
      });
      return null;
    }

    render(
      <GroupChatProvider>
        <ReadActive />
        <GroupChatPanel isActive />
      </GroupChatProvider>,
    );

    await waitFor(() => {
      assert.equal(restoredBox.activeChannelId, targetChannelId);
      assert.equal(getComposerText(screen.getByTestId('group-chat-tiptap-editor')), 'R2_DRAFT_PERSIST_SECOND 🦕');
    });
  });

  test('B16: 390px narrow viewport auto-collapses members sidebar and opens it as an overlay drawer on toggle', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });

    render(
      <GroupChatProvider>
        <GroupChatPanel isActive />
      </GroupChatProvider>,
    );

    await screen.findByTestId('group-chat-panel');
    // Members sidebar is auto-collapsed at 390px so composer & message list have full width.
    assert.equal(screen.queryByTestId('group-chat-members-sidebar'), null);
    assert.equal(screen.queryByTestId('mobile-chat-members-drawer'), null);

    // Expanding opens the overlay drawer instead of squeezing the chat pane.
    fireEvent.click(screen.getByTestId('group-chat-toggle-members-sidebar'));
    const overlayDrawer = await screen.findByTestId('mobile-chat-members-drawer');
    assert.ok(within(overlayDrawer).getByTestId('group-chat-members-sidebar'));

    // Clicking backdrop closes the overlay cleanly.
    fireEvent.click(screen.getByTestId('mobile-chat-members-backdrop'));
    await waitFor(() => {
      assert.equal(screen.queryByTestId('mobile-chat-members-drawer'), null);
    });
  });

  test('B18: WS reconnect bridges 24-message offline gap via beforeId backfill without missing middle IDs or false history-end', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const channelId = 'project:node-win:e2e-project-a';
    window.localStorage.setItem(GROUP_CHAT_ACTIVE_CHANNEL_STORAGE_KEY, channelId);

    // Server initially has IDs 1..120; client loads latest 20 (101..120) with hasMore=true.
    let serverMaxId = 120;
    const allMessages = (maxId: number) =>
      Array.from({ length: maxId }, (_, i) => makeMessage(i + 1, channelId));

    mocks.listMessages.mockImplementation(async (params?: { channelId?: string; beforeCursor?: string; limit?: number }) => {
      const limit = params?.limit ?? 20;
      const full = allMessages(serverMaxId);
      const filtered = typeof params?.beforeCursor === 'string' && params.beforeCursor.length > 0
        ? full.filter((m) => m.sortKey < params.beforeCursor!)
        : full;
      const page = filtered.slice(-limit);
      const hasMore = filtered.length > limit;
      return makeJsonResponse({
        channelId: params?.channelId ?? channelId,
        messages: page,
        hasMore,
        latestSortKey: full[full.length - 1]?.sortKey ?? null,
        unreadCount: 0,
        totalUnreadCount: 0,
      });
    });

    const box: { ctx: ReturnType<typeof useGroupChat> | null } = { ctx: null };
    function Probe() {
      const ctx = useGroupChat();
      useEffect(() => {
        box.ctx = ctx;
      });
      return null;
    }

    render(
      <GroupChatProvider>
        <Probe />
      </GroupChatProvider>,
    );

    await waitFor(() => {
      assert.equal(createdSockets.length, 1);
      assert.equal(box.ctx?.messages.length, 20);
      assert.equal(box.ctx?.messages[0]?.msgUid, 'msg-101');
      assert.equal(box.ctx?.messages[19]?.msgUid, 'msg-120');
      assert.equal(box.ctx?.hasMore, true);
    });

    // Initial connect completes.
    act(() => {
      createdSockets[0]!.onopen?.();
    });

    // Disconnect; 24 new messages (121..144) arrive while offline!
    serverMaxId = 144;
    act(() => {
      createdSockets[0]!.onclose?.();
    });
    await act(async () => {
      vi.advanceTimersByTime(3_100);
    });
    assert.equal(createdSockets.length, 2);

    // Reconnect triggers refreshMessages -> latest 20 (125..144) has a 4-msg gap (121..124) -> auto-backfills via beforeCursor!
    act(() => {
      createdSockets[1]!.onopen?.();
    });

    await waitFor(() => {
      assert.equal(box.ctx?.messages.length, 44);
    });

    const msgUids = box.ctx!.messages.map((m) => m.msgUid);
    const expectedUids = Array.from({ length: 44 }, (_, i) => `msg-${101 + i}`);
    assert.deepEqual(msgUids, expectedUids);
    assert.equal(box.ctx?.hasMore, true);
  });

  test('B19: global totalUnreadCount includes visible paired offline channels and excludes hidden channels', async () => {
    const channelsWithOfflineUnread: GroupChannelSummary[] = [
      { ...DEFAULT_CHANNELS[0], unreadCount: 0 },
      {
        id: 'dm:agent:node-win:worker-win__user:global',
        kind: 'dm',
        title: 'Win 员工',
        participants: [
          { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
          { key: 'agent:node-win:worker-win', kind: 'session', nodeId: 'node-win', taskId: 'task-w', label: 'Win 员工' },
        ],
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T01:00:00.000Z',
        lastMessageSortKey: '0000000000012:0000:msg-12',
        lastMessagePreview: 'Win 未读',
        lastMessageAt: '2026-12-10T01:00:00.000Z',
        lastSenderName: 'Win 员工',
        unreadCount: 2,
      },
      {
        id: 'dm:agent:node-linux:_friday__user:global',
        kind: 'dm',
        title: '骑拉帝纳',
        participants: [
          { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
          { key: 'agent:node-linux:_friday', kind: 'owner', nodeId: 'node-linux', taskId: '_friday', label: '骑拉帝纳' },
        ],
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T02:00:00.000Z',
        lastMessageSortKey: '0000000000009:0000:msg-9',
        lastMessagePreview: '小新离线未读',
        lastMessageAt: '2026-12-10T02:00:00.000Z',
        lastSenderName: '骑拉帝纳',
        unreadCount: 1,
      },
    ];
    mocks.listChannels.mockResolvedValue(
      makeJsonResponse({ channels: channelsWithOfflineUnread, totalUnreadCount: 3 }),
    );

    const box: { ctx: ReturnType<typeof useGroupChat> | null } = { ctx: null };
    function Probe() {
      const ctx = useGroupChat();
      useEffect(() => {
        box.ctx = ctx;
      });
      return null;
    }

    render(
      <GroupChatProvider>
        <Probe />
      </GroupChatProvider>,
    );

    // v3 local-first: paired offline node-linux DM stays visible, so totalUnreadCount = 2 + 1 = 3.
    await waitFor(() => {
      assert.equal(box.ctx?.totalUnreadCount, 3);
    });

    // Hiding the online Win DM excludes its unread count -> 1 (node-linux DM still visible).
    act(() => {
      hideChannel('dm:agent:node-win:worker-win__user:global', '0000000000012:0000:msg-12');
    });
    await waitFor(() => {
      assert.equal(box.ctx?.totalUnreadCount, 1);
    });

    // Hiding the offline node-linux DM too drops totalUnreadCount -> 0.
    act(() => {
      hideChannel('dm:agent:node-linux:_friday__user:global', '0000000000009:0000:msg-9');
    });
    await waitFor(() => {
      assert.equal(box.ctx?.totalUnreadCount, 0);
    });
  });

  test('R01: project group busy status never leaks to main work group and never renders bare project ID as person name', async () => {
    const busyMembers: GroupMemberRecord[] = [
      // Real borrowed worker busy inside E2E Project A
      {
        memberId: 'node-win:e2e-project-a:sess-c',
        nodeId: 'node-win',
        nodeName: 'Win主机',
        taskId: 'e2e-project-a',
        taskTitle: 'E2E Project A',
        taskStatus: 'in_progress',
        repos: [],
        sessionId: 'sess-c',
        provider: 'claude',
        sessionLabel: 'E2E Worker c',
        role: 'member',
        agentId: 'e2e-worker-c',
        mentionHandle: '@E2E Worker c',
        alive: true,
        busy: true,
        state: 'running',
        lastMessageAt: new Date(Date.now() - 4_000).toISOString(),
        messageCount: 1,
      },
      // Ghost task-level PTY with bare project ID and no agentId/sessionLabel
      {
        memberId: 'node-win:e2e-project-a:ghost-pty',
        nodeId: 'node-win',
        nodeName: 'Win主机',
        taskId: 'e2e-project-a',
        taskTitle: 'e2e-project-a',
        taskStatus: 'in_progress',
        repos: [],
        sessionId: 'ghost-pty',
        provider: 'claude',
        sessionLabel: null,
        role: 'member',
        agentId: null,
        mentionHandle: '@e2e-project-a',
        alive: true,
        busy: true,
        state: 'running',
        lastMessageAt: null,
        messageCount: 0,
      },
    ];
    mocks.listMembers.mockResolvedValue(
      makeJsonResponse({
        members: busyMembers,
        unassignedTasks: [],
        nodes: DEFAULT_MEMBER_NODES,
        queriedAt: '2026-12-11T00:00:00.000Z',
      }),
    );
    mocks.listAgents.mockResolvedValue(
      makeJsonResponse({
        agents: [
          {
            id: 'e2e-worker-c',
            nodeId: 'node-win',
            name: 'E2E Worker c',
            sessionId: 'sess-c',
            role: '开发',
            avatarPokemonId: 25,
          },
        ],
      }),
    );

    function Switcher() {
      const { selectChannel } = useGroupChat();
      return (
        <button
          type="button"
          data-testid="goto-project-a"
          onClick={() => selectChannel('project:node-win:e2e-project-a')}
        >
          Go Project A
        </button>
      );
    }

    render(
      <GroupChatProvider>
        <Switcher />
        <GroupChatPanel isActive />
      </GroupChatProvider>,
    );

    // 1. On main work group: neither E2E Worker c (busy in project A) nor ghost `e2e-project-a` may leak here!
    await waitFor(() => {
      assert.equal(screen.getByTestId('chat-active-channel-title').textContent, '总工作群');
    });
    assert.equal(Boolean(screen.queryByTestId('chat-composer-nameplate')), false);
    assert.equal(Boolean(screen.queryByTestId('group-chat-typing-indicator')), false);

    // 2. Switching to E2E Project A shows the real worker name (never bare project ID `e2e-project-a`).
    fireEvent.click(screen.getByTestId('goto-project-a'));
    const indicator = await screen.findByTestId('group-chat-typing-indicator');
    assert.ok(indicator.textContent?.includes('E2E Worker c 正在处理中…'));
    assert.equal(indicator.textContent?.includes('e2e-project-a'), false);
  });

  test('B26: chat channel sidebar locks stable scrollbar-gutter to prevent horizontal shift when expanding/collapsing node groups', () => {
    const cssPath = path.resolve(process.cwd(), 'src/modules/group-chat/groupChatMarkdown.css');
    const css = fs.readFileSync(cssPath, 'utf8');
    assert.match(css, /\.friday-chat-channel-scroll\s*\{[\s\S]*scrollbar-gutter:\s*stable/);
    assert.match(css, /\.friday-chat-channel-scroll\s*\{[\s\S]*scrollbar-width:\s*thin/);

    render(
      <GroupChatChannelSidebar
        channels={DEFAULT_CHANNELS}
        activeChannelId="group"
        members={[]}
        unassignedTasks={[]}
        nodes={DEFAULT_MEMBER_NODES}
        onlineMemberCount={1}
        onSelectChannel={vi.fn()}
        onStartDm={vi.fn(async () => null)}
      />,
    );

    const scrollEl = screen.getByTestId('chat-channel-list-scroll');
    assert.ok(scrollEl.className.includes('friday-chat-channel-scroll'));
    assert.ok(scrollEl.className.includes('[scrollbar-gutter:stable]'));
    assert.ok(scrollEl.className.includes('overflow-y-auto'));
    assert.ok(scrollEl.className.includes('overflow-x-hidden'));

    // Toggling a node group collapse/expand preserves the exact scroll container classes without layout instability.
    const winToggle = screen.getByTestId('chat-node-toggle-node-win');
    assert.equal(winToggle.getAttribute('aria-expanded'), 'true');
    fireEvent.click(winToggle);
    assert.equal(winToggle.getAttribute('aria-expanded'), 'false');
    assert.ok(scrollEl.className.includes('[scrollbar-gutter:stable]'));
    fireEvent.click(winToggle);
    assert.equal(winToggle.getAttribute('aria-expanded'), 'true');
    assert.ok(scrollEl.className.includes('[scrollbar-gutter:stable]'));
  });
});
