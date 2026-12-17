// @vitest-environment jsdom
import assert from 'node:assert/strict';

import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import {
  FRIDAY_GROUP_MESSAGE_DELETED_EVENT,
  GroupChatProvider,
  useGroupChat,
  type DeleteGroupMessageEventDetail,
  type DeleteGroupMessageResult,
} from '@/modules/group-chat/context/GroupChatContext';
import { GroupChatMessageCard } from '@/modules/group-chat/GroupChatMessageCard';
import { GroupChatSearchPanel } from '@/modules/group-chat/GroupChatSearchPanel';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { GroupChannelSummary, GroupMessage } from '@/shared/types';

const mockState = vi.hoisted(() => ({
  listChannels: vi.fn(),
  listMembers: vi.fn(),
  listMessages: vi.fn(),
  searchMessages: vi.fn(),
  deleteMessage: vi.fn(),
  markRead: vi.fn(),
  wsInstances: [] as Array<{
    onmessage: ((event: { data: string }) => void) | null;
    onopen: (() => void) | null;
    onclose: (() => void) | null;
    readyState: number;
    send: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    user: { id: 'u-1', username: 'boss' },
    token: 'test-token',
    isLoading: false,
  }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [{ id: 'local', name: 'MacBook', isLocal: true, status: 'online' }],
    selfPeerId: 'local',
    isNodeOffline: () => false,
  }),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const createApi = actual.createApi as (fn: (...args: unknown[]) => unknown) => Record<string, unknown>;
  const proxied = createApi(vi.fn());
  const proxiedGroupChat = proxied.groupChat as Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...proxied,
      groupChat: {
        ...proxiedGroupChat,
        listChannels: (...args: unknown[]) => mockState.listChannels(...args),
        listMembers: (...args: unknown[]) => mockState.listMembers(...args),
        listMessages: (...args: unknown[]) => mockState.listMessages(...args),
        searchMessages: (...args: unknown[]) => mockState.searchMessages(...args),
        deleteMessage: (...args: unknown[]) => mockState.deleteMessage(...args),
        markRead: (...args: unknown[]) => mockState.markRead(...args),
      },
    },
  };
});

function makeJsonResponse(data: unknown, ok = true, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => data,
  } as unknown as Response;
}

const CHANNEL: GroupChannelSummary = {
  id: 'group',
  kind: 'group',
  title: '总工作群',
  participants: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-10T07:05:00.000Z',
  lastMessageSortKey: '0000000000002:0000:msg-2',
  lastMessagePreview: '第二条消息',
  lastMessageAt: '2026-12-10T07:05:00.000Z',
  lastSenderName: '黄皮耗子',
  unreadCount: 0,
};

const MSG_1: GroupMessage = {
  msgUid: 'msg-1',
  sortKey: '0000000000001:0000:msg-1',
  channelId: 'group',
  senderType: 'member',
  senderName: '工程 1 号',
  nodeId: 'local',
  nodeName: 'MacBook',
  taskId: 'task-1',
  taskTitle: '项目',
  agentId: 'eng-1',
  sessionId: 'sess-1',
  provider: 'claude',
  kind: 'chat',
  background: null,
  conclusion: null,
  content: '第一条保留消息 keyword-hit',
  artifacts: [],
  mentions: [],
  needsUserAttention: false,
  createdAt: '2026-12-10T07:00:00.000Z',
};

const MSG_2: GroupMessage = {
  ...MSG_1,
  msgUid: 'msg-2',
  sortKey: '0000000000002:0000:msg-2',
  senderType: 'user',
  senderName: '黄皮耗子',
  content: '第二条待删消息 keyword-hit',
  createdAt: '2026-12-10T07:05:00.000Z',
};

const ctxBox: { current: ReturnType<typeof useGroupChat> | null } = { current: null };

function Harness() {
  const ctx = useGroupChat();
  useEffect(() => {
    ctxBox.current = ctx;
  }, [ctx]);
  return (
    <div>
      <div data-testid="msg-uids">{ctx.messages.map((m) => m.msgUid).join(',')}</div>
      <div data-testid="channel-preview">{ctx.activeChannel.lastMessagePreview ?? ''}</div>
      <GroupChatSearchPanel
        open
        channelId="group"
        channelTitle="总工作群"
        senderOptions={[]}
        initialQuery="keyword-hit"
        focusToken={1}
        onJumpToMessage={vi.fn()}
        onClose={vi.fn()}
      />
    </div>
  );
}

beforeEach(() => {
  setCurrentSelfPeerId('local');
  vi.clearAllMocks();
  mockState.wsInstances = [];
  ctxBox.current = null;

  class FakeWebSocket {
    static OPEN = 1;
    readyState = 1;
    onmessage: ((event: { data: string }) => void) | null = null;
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    send = vi.fn();
    close = vi.fn();
    constructor() {
      mockState.wsInstances.push(this);
      setTimeout(() => this.onopen?.(), 0);
    }
  }
  vi.stubGlobal('WebSocket', FakeWebSocket);

  mockState.listChannels.mockResolvedValue(makeJsonResponse({ channels: [CHANNEL], totalUnreadCount: 0 }));
  mockState.listMembers.mockResolvedValue(makeJsonResponse({ members: [], unassignedTasks: [], nodes: [] }));
  mockState.listMessages.mockResolvedValue(
    makeJsonResponse({ channelId: 'group', messages: [MSG_1, MSG_2], hasMore: false, unreadCount: 0 }),
  );
  mockState.searchMessages.mockResolvedValue(
    makeJsonResponse({ ok: true, query: 'keyword-hit', items: [MSG_2, MSG_1], total: 2, hasMore: false, channelSummary: [] }),
  );
  mockState.markRead.mockResolvedValue(makeJsonResponse({ ok: true }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('v3.4.2 GroupChatContext.deleteMessage + Search Pruning + WS message_deleted', () => {
  test('failed deleteMessage preserves original message; successful delete removes from timeline, search panel, and emits deletion event; WS delete removes remote message', async () => {
    const deletedEvents: DeleteGroupMessageEventDetail[] = [];
    const onDeleted = (event: Event) => {
      deletedEvents.push((event as CustomEvent<DeleteGroupMessageEventDetail>).detail);
    };
    window.addEventListener(FRIDAY_GROUP_MESSAGE_DELETED_EVENT, onDeleted);

    try {
      render(
        <GroupChatProvider>
          <Harness />
        </GroupChatProvider>,
      );

      await waitFor(() => {
        assert.equal(screen.getByTestId('msg-uids').textContent, 'msg-1,msg-2');
      });
      await screen.findByText(/第二条待删消息/);
      assert.equal(screen.getByTestId('chat-search-total').textContent?.trim(), '找到 2 条相关记录');

      // 1. Request failure preserves original message untouched in timeline & search panel.
      mockState.deleteMessage.mockResolvedValueOnce(
        makeJsonResponse({ error: { message: '服务端拒绝删除' } }, false, 500),
      );
      let failRes: DeleteGroupMessageResult | undefined;
      await act(async () => {
        failRes = await ctxBox.current!.deleteMessage!('msg-2', 'group');
      });
      assert.equal(failRes?.ok, false);
      assert.equal(failRes?.error, '服务端拒绝删除');
      assert.equal(screen.getByTestId('msg-uids').textContent, 'msg-1,msg-2');
      assert.ok(screen.getByText(/第二条待删消息/));

      // 2. Successful delete removes msg-2 from timeline, updates channel preview, prunes search panel, and dispatches event.
      mockState.deleteMessage.mockResolvedValueOnce(
        makeJsonResponse({
          ok: true,
          msgUid: 'msg-2',
          channelId: 'group',
          deletedAt: '2026-12-10T07:10:00.000Z',
          channel: {
            ...CHANNEL,
            lastMessageSortKey: MSG_1.sortKey,
            lastMessagePreview: '第一条保留消息 keyword-hit',
            lastMessageAt: MSG_1.createdAt,
            lastSenderName: '工程 1 号',
          },
          totalUnreadCount: 0,
        }),
      );
      let okRes: DeleteGroupMessageResult | undefined;
      await act(async () => {
        okRes = await ctxBox.current!.deleteMessage!('msg-2', 'group');
      });
      assert.equal(okRes?.ok, true);
      assert.equal(okRes?.msgUid, 'msg-2');
      assert.equal(okRes?.channelId, 'group');
      assert.equal(screen.getByTestId('msg-uids').textContent, 'msg-1');
      assert.equal(screen.getByTestId('channel-preview').textContent, '第一条保留消息 keyword-hit');
      assert.equal(screen.queryByText(/第二条待删消息/), null);
      assert.equal(screen.getByTestId('chat-search-total').textContent?.trim(), '找到 1 条相关记录');
      assert.equal(deletedEvents.length, 1);
      assert.equal(deletedEvents[0]?.msgUid, 'msg-2');

      // 3. Incoming WS `group_chat.message_deleted` removes `msg-1` in real time across tabs/nodes.
      const ws = mockState.wsInstances[0];
      assert.ok(ws);
      act(() => {
        ws.onmessage?.({
          data: JSON.stringify({
            type: 'group_chat.message_deleted',
            channelId: 'group',
            msgUid: 'msg-1',
            deletedAt: '2026-12-10T07:11:00.000Z',
            channel: {
              ...CHANNEL,
              lastMessageSortKey: null,
              lastMessagePreview: null,
              lastMessageAt: null,
              lastSenderName: null,
            },
            totalUnreadCount: 0,
          }),
        });
      });

      await waitFor(() => {
        assert.equal(screen.getByTestId('msg-uids').textContent, '');
      });
      assert.equal(screen.getByTestId('channel-preview').textContent, '');
      assert.equal(screen.queryByText(/第一条保留消息/), null);
      assert.equal(deletedEvents.length, 2);
      assert.equal(deletedEvents[1]?.msgUid, 'msg-1');
    } finally {
      window.removeEventListener(FRIDAY_GROUP_MESSAGE_DELETED_EVENT, onDeleted);
    }
  });

  test('GroupChatSearchPanel filters late-arriving pagination responses against deleted msgUids', async () => {
    const msgPage2Keep: GroupMessage = {
      ...MSG_1,
      msgUid: 'msg-page2-keep',
      sortKey: '0000000000000:0000:msg-page2-keep',
      content: '第二页保留结果 keyword-hit',
    };
    const msgPage2Deleted: GroupMessage = {
      ...MSG_1,
      msgUid: 'msg-page2-deleted',
      sortKey: '0000000000000:0000:msg-page2-deleted',
      content: '第二页迟到已删结果 keyword-hit',
    };

    let resolvePage2!: (res: Response) => void;
    const page2Promise = new Promise<Response>((resolve) => {
      resolvePage2 = resolve;
    });

    mockState.searchMessages
      .mockResolvedValueOnce(
        makeJsonResponse({
          ok: true,
          query: 'keyword-hit',
          items: [MSG_2, MSG_1],
          total: 4,
          hasMore: true,
          channelSummary: [],
        }),
      )
      .mockReturnValueOnce(page2Promise);

    render(
      <GroupChatSearchPanel
        open
        channelId="group"
        channelTitle="总工作群"
        senderOptions={[]}
        initialQuery="keyword-hit"
        focusToken={1}
        onJumpToMessage={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await screen.findByText(/第二条待删消息/);
    const loadMoreBtn = await screen.findByTestId('chat-search-load-more');
    fireEvent.click(loadMoreBtn);

    // While page 2 is still in flight, msg-page2-deleted gets deleted elsewhere!
    act(() => {
      window.dispatchEvent(
        new CustomEvent<DeleteGroupMessageEventDetail>(FRIDAY_GROUP_MESSAGE_DELETED_EVENT, {
          detail: { msgUid: 'msg-page2-deleted', channelId: 'group' },
        }),
      );
    });

    // Late-arriving page 2 contains BOTH msg-page2-deleted and msg-page2-keep (and duplicate msg-1).
    await act(async () => {
      resolvePage2(
        makeJsonResponse({
          ok: true,
          query: 'keyword-hit',
          items: [MSG_1, msgPage2Deleted, msgPage2Keep],
          total: 4,
          hasMore: false,
          channelSummary: [],
        }),
      );
      await page2Promise;
    });

    await screen.findByText(/第二页保留结果/);
    assert.equal(screen.queryByText(/第二页迟到已删结果/), null);
    assert.equal(screen.getAllByTestId('chat-search-item-msg-1').length, 1);
  });

  test('read-only oversight DM & archived project channels strictly hide 引用 and 删除 in bubble context menu even inside GroupChatProvider', async () => {
    const archivedProjectChannel: GroupChannelSummary = {
      ...CHANNEL,
      id: 'project:proj-archived-ro',
      title: '已归档项目 · 项目群',
      projectId: 'proj-archived-ro',
      projectNodeId: 'local',
      projectStatus: 'archived',
    };
    const oversightChannel: GroupChannelSummary = {
      ...CHANNEL,
      id: 'dm:agent:local:eng-1__agent:local:eng-2',
      kind: 'dm',
      title: '工程 1 号 ↔ 工程 2 号',
      participants: [
        { key: 'agent:local:eng-1', kind: 'task', nodeId: 'local', taskId: 'task-1', agentId: 'eng-1', label: '工程 1 号' },
        { key: 'agent:local:eng-2', kind: 'task', nodeId: 'local', taskId: 'task-1', agentId: 'eng-2', label: '工程 2 号' },
      ],
    };

    mockState.listChannels.mockResolvedValue(
      makeJsonResponse({ channels: [CHANNEL, archivedProjectChannel, oversightChannel], totalUnreadCount: 0 }),
    );

    const archivedMsg: GroupMessage = { ...MSG_1, msgUid: 'ro-archived-msg', channelId: archivedProjectChannel.id };
    const oversightMsg: GroupMessage = { ...MSG_1, msgUid: 'ro-oversight-msg', channelId: oversightChannel.id };

    render(
      <GroupChatProvider>
        <GroupChatMessageCard
          message={archivedMsg}
          onOpenArtifact={vi.fn()}
          onQuoteMessage={vi.fn()}
        />
        <GroupChatMessageCard
          message={oversightMsg}
          onOpenArtifact={vi.fn()}
          onQuoteMessage={vi.fn()}
        />
      </GroupChatProvider>,
    );

    await waitFor(() => {
      assert.equal(mockState.listChannels.mock.calls.length > 0, true);
    });

    // Archived project bubble context menu: strictly ['复制'] (no 引用, no 删除 fallback from GroupChatContext).
    fireEvent.contextMenu(screen.getByTestId('group-message-bubble-ro-archived-msg'), { clientX: 60, clientY: 80 });
    const archivedMenu = screen.getByTestId('group-message-context-menu-ro-archived-msg');
    assert.deepEqual(
      within(archivedMenu).getAllByRole('menuitem').map((el) => el.textContent?.trim()),
      ['复制'],
    );
    fireEvent.keyDown(document, { key: 'Escape' });

    // Oversight A <-> B DM bubble context menu: strictly ['复制'] (no 引用, no 删除).
    fireEvent.contextMenu(screen.getByTestId('group-message-bubble-ro-oversight-msg'), { clientX: 60, clientY: 120 });
    const oversightMenu = screen.getByTestId('group-message-context-menu-ro-oversight-msg');
    assert.deepEqual(
      within(oversightMenu).getAllByRole('menuitem').map((el) => el.textContent?.trim()),
      ['复制'],
    );
  });
});
