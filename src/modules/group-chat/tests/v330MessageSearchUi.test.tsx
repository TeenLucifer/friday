import { useSyncExternalStore } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type {
  GroupChannelSummary,
  GroupMessage,
  GroupMessageSearchPayload,
} from '@/shared/types';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';

const mockSearchMessages = vi.fn();
const mockJumpToMessageAround = vi.fn();
const mockLoadHistoryBrowseBefore = vi.fn();
const mockLoadHistoryBrowseAfter = vi.fn();
const mockExitHistoryBrowse = vi.fn();
const mockRequestChatMessageSearch = vi.fn();
const mockClearChatMessageSearchRequest = vi.fn();

let mockHistoryBrowseState: {
  channelId: string;
  anchorMsgUid: string;
  messages: GroupMessage[];
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  isLoadingBefore: boolean;
  isLoadingAfter: boolean;
} | null = null;
const mockHistoryListeners = new Set<() => void>();
function setMockHistoryBrowse(next: typeof mockHistoryBrowseState) {
  mockHistoryBrowseState = next;
  for (const listener of mockHistoryListeners) listener();
}
function subscribeMockHistory(listener: () => void) {
  mockHistoryListeners.add(listener);
  return () => mockHistoryListeners.delete(listener);
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const SAMPLE_CHANNEL: GroupChannelSummary = {
  id: 'project:proj-1',
  kind: 'group',
  title: '任务管理系统 · 项目群',
  projectId: 'proj-1',
  projectNodeId: 'node-mac',
  projectStatus: 'in_progress',
  participants: [
    { key: 'user:global', kind: 'user', nodeId: 'node-mac', label: '黄皮耗子' },
    {
      key: 'agent:node-mac:eng-2',
      kind: 'task',
      nodeId: 'node-mac',
      nodeName: 'MacBook',
      taskId: 'eng-2',
      label: '工程 2 号',
      sessionId: 'sess-2',
    },
  ],
  rev: 1,
  deletedAt: null,
  hidden: false,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-12T10:00:00.000Z',
  lastMessageSortKey: '1797074000000_0000_node-mac:1',
  lastMessagePreview: '最新一条实时消息',
  lastMessageAt: '2026-12-12T11:30:00.000Z',
  lastSenderName: '工程 2 号',
  unreadCount: 0,
};

const LIVE_MESSAGES: GroupMessage[] = [
  {
    msgUid: 'msg-live-1',
    sortKey: '1797074000000_0000_node-mac:1',
    channelId: 'project:proj-1',
    senderType: 'member',
    senderName: '工程 2 号',
    nodeId: 'node-mac',
    nodeName: 'MacBook',
    taskId: 'eng-2',
    taskTitle: null,
    sessionId: 'sess-2',
    provider: 'claude',
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '最新一条实时消息',
    artifacts: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: '2026-12-12T11:30:00.000Z',
  },
];

const HISTORY_MESSAGES: GroupMessage[] = [
  {
    msgUid: 'msg-old-1',
    sortKey: '1797000000000_0000_node-mac:1',
    channelId: 'project:proj-1',
    senderType: 'member',
    senderName: '工程 2 号',
    nodeId: 'node-mac',
    nodeName: 'MacBook',
    taskId: 'eng-2',
    taskTitle: null,
    sessionId: 'sess-2',
    provider: 'claude',
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '这是历史锚点消息：v3.3.0 [P0] 修复完成',
    artifacts: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: '2026-12-10T09:00:00.000Z',
  },
];

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [{ id: 'node-mac', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' }],
    onlineNodes: [{ id: 'node-mac', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' }],
    activeNodeId: 'node-mac',
    selfPeerId: 'node-mac',
    isLoading: false,
    isNodeOffline: () => false,
  }),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: [],
    localFridayTask: null,
    availableRepos: [],
    getNodeSnapshot: () => ({ tasks: [], availableRepos: [] }),
    setFocusedTask: vi.fn(),
    workspaceActions: {
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
      openTaskFile: vi.fn(),
      openKanban: vi.fn(),
    },
  }),
  SessionInlineRenameControl: () => null,
  TaskContextQuickActions: () => null,
}));

vi.mock('@/modules/group-chat/chatImageAssets', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    loadAuthenticatedAssetImageUrl: vi.fn(async () => 'blob:mock-search-image'),
    loadAuthenticatedChatImageUrl: vi.fn(async () => 'blob:mock-search-image'),
    loadAuthenticatedSyncBlobUrl: vi.fn(async () => 'blob:mock-search-image'),
  };
});

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const actualApi = actual.api as Record<string, unknown>;
  const actualGroupChat = actualApi.groupChat as Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...actualApi,
      groupChat: {
        ...actualGroupChat,
        searchMessages: (...args: unknown[]) => mockSearchMessages(...args),
      },
    },
  };
});

vi.mock('@/modules/group-chat/context/GroupChatContext', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const buildValue = () => ({
    isOpen: true,
    channels: [SAMPLE_CHANNEL],
    activeChannelId: SAMPLE_CHANNEL.id,
    activeChannel: SAMPLE_CHANNEL,
    messagesByChannel: { [SAMPLE_CHANNEL.id]: LIVE_MESSAGES },
    messages: LIVE_MESSAGES,
    hasMore: false,
    isLoading: false,
    isLoadingChannels: false,
    isLoadingMembers: false,
    isLoadingOlder: false,
    isSending: false,
    error: null,
    unreadCount: 0,
    totalUnreadCount: 0,
    connectionStatus: 'connected' as const,
    notifications: [],
    members: [],
    unassignedTasks: [],
    memberNodes: [{ nodeId: 'node-mac', nodeName: 'MacBook', reachable: true, isLocal: true, platform: 'darwin' }],
    agentAvatarIndex: { byAgentId: new Map(), bySessionId: new Map(), byTaskKey: new Map(), byNodeTask: new Map() },
    blobSyncVersion: 0,
    sendNotice: null,
    clearSendNotice: vi.fn(),
    selectChannel: vi.fn(),
    setChannelHidden: vi.fn(),
    startDmChannel: vi.fn(async () => null),
    openGroupChat: vi.fn(),
    setPanelActive: vi.fn(),
    registerOpenGroupChatPanel: vi.fn(() => () => {}),
    refreshChannels: vi.fn(async () => {}),
    refreshMembers: vi.fn(async () => {}),
    refreshAgentAvatars: vi.fn(async () => {}),
    refreshMessages: vi.fn(async () => {}),
    loadOlderMessages: vi.fn(async () => {}),
    sendMessage: vi.fn(async () => null),
    markRead: vi.fn(async () => {}),
    resumeAutoWakeup: vi.fn(async () => null),
    dismissNotification: vi.fn(),
    pendingFilesDrawerRequest: null,
    requestChatFilesDrawer: vi.fn(),
    clearChatFilesDrawerRequest: vi.fn(),
    pendingSearchRequest: null,
    requestChatMessageSearch: (...args: unknown[]) => mockRequestChatMessageSearch(...args),
    clearChatMessageSearchRequest: (...args: unknown[]) => mockClearChatMessageSearchRequest(...args),
    historyBrowse: mockHistoryBrowseState,
    jumpToMessageAround: (...args: unknown[]) => mockJumpToMessageAround(...args),
    loadHistoryBrowseBefore: (...args: unknown[]) => mockLoadHistoryBrowseBefore(...args),
    loadHistoryBrowseAfter: (...args: unknown[]) => mockLoadHistoryBrowseAfter(...args),
    exitHistoryBrowse: (...args: unknown[]) => mockExitHistoryBrowse(...args),
  });
  return {
    ...actual,
    useGroupChat: () => {
      useSyncExternalStore(subscribeMockHistory, () => mockHistoryBrowseState);
      return buildValue();
    },
    useGroupChatOptional: () => {
      useSyncExternalStore(subscribeMockHistory, () => mockHistoryBrowseState);
      return buildValue();
    },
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

const {
  GroupChatChannelSidebar,
  GroupChatMessageCard,
  GroupChatPanel,
  GroupChatSearchPanel,
} = await import('@/modules/group-chat');

beforeEach(() => {
  setCurrentSelfPeerId('node-mac');
  mockHistoryBrowseState = null;
  mockSearchMessages.mockReset();
  mockJumpToMessageAround.mockReset();
  mockLoadHistoryBrowseBefore.mockReset();
  mockLoadHistoryBrowseAfter.mockReset();
  mockExitHistoryBrowse.mockReset();
  mockRequestChatMessageSearch.mockReset();
  mockClearChatMessageSearchRequest.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('v3.3.0 Message History Search UI (Track C)', () => {
  test('GroupChatSearchPanel skips empty query, debounces 250ms, highlights keyword, filters kind/sender/time, previews image lightbox, and paginates', async () => {
    vi.useFakeTimers();

    const firstPage: GroupMessageSearchPayload = {
      ok: true,
      total: 2,
      hasMore: true,
      channelSummary: [{ channelId: 'project:proj-1', matchCount: 2 }],
      items: [
        {
          ...HISTORY_MESSAGES[0]!,
          msgUid: 'hit-img-1',
          content: '截图确认 v3.3.0 [P0] 已经修复',
          attachments: [
            {
              kind: 'image',
              name: 'fix-proof.png',
              filename: 'fix-proof.png',
              url: '/api/assets/images/fix-proof.png',
              sha256: 'abc123',
            },
          ],
        },
      ],
    };
    const secondPage: GroupMessageSearchPayload = {
      ok: true,
      total: 2,
      hasMore: false,
      channelSummary: [{ channelId: 'project:proj-1', matchCount: 2 }],
      items: [
        {
          ...HISTORY_MESSAGES[0]!,
          msgUid: 'hit-2',
          content: '第二页 v3.3.0 [P0] 归档记录',
        },
      ],
    };

    mockSearchMessages
      .mockImplementationOnce(async () => jsonRes(firstPage))
      .mockImplementationOnce(async () => jsonRes(secondPage))
      .mockImplementation(async () => jsonRes({ ok: true, items: [], total: 0, hasMore: false, channelSummary: [] }));

    const onJumpToMessage = vi.fn();
    render(
      <GroupChatSearchPanel
        open
        channelId="project:proj-1"
        channelTitle="任务管理系统"
        senderOptions={[{ value: '工程 2 号', label: '工程 2 号' }]}
        onJumpToMessage={onJumpToMessage}
        onClose={vi.fn()}
      />,
    );

    // Empty query never fires searchMessages.
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(mockSearchMessages).not.toHaveBeenCalled();

    // Type keyword -> fires after 250ms debounce.
    fireEvent.change(screen.getByTestId('chat-search-input'), { target: { value: 'v3.3.0 [P0]' } });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(mockSearchMessages).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(60);
      await Promise.resolve();
    });
    expect(mockSearchMessages).toHaveBeenCalledTimes(1);
    expect(mockSearchMessages.mock.calls[0]?.[0]).toMatchObject({
      q: 'v3.3.0 [P0]',
      channelId: 'project:proj-1',
      limit: 50,
      offset: 0,
    });

    vi.useRealTimers();

    // Keyword highlighted inside <mark>, thumbnail opens lightbox without triggering jump.
    const highlight = await screen.findByTestId('chat-search-highlight');
    expect(highlight.textContent).toBe('v3.3.0 [P0]');

    const thumbBtn = await screen.findByTestId('chat-search-thumb-hit-img-1');
    await waitFor(() => {
      expect(thumbBtn.querySelector('img')).toBeTruthy();
    });
    fireEvent.click(thumbBtn);
    expect(onJumpToMessage).not.toHaveBeenCalled();
    expect(screen.getByTestId('image-lightbox-img').getAttribute('alt')).toBe('fix-proof.png');

    // Load more appends second page.
    fireEvent.click(screen.getByTestId('chat-search-load-more'));
    await screen.findByTestId('chat-search-item-hit-2');
    expect(mockSearchMessages.mock.calls[1]?.[0]).toMatchObject({ offset: 1, limit: 50 });

    // Clicking result card triggers jumpToMessage with msgUid.
    fireEvent.click(screen.getByTestId('chat-search-item-hit-2'));
    expect(onJumpToMessage).toHaveBeenCalledWith('hit-2');

    // Filter switching sends kind='image', sender (via FridaySelect listbox), and ISO 'from' for 7d.
    fireEvent.click(screen.getByTestId('chat-search-kind-image'));
    fireEvent.click(screen.getByTestId('chat-search-sender-select'));
    fireEvent.click(await screen.findByRole('option', { name: '工程 2 号' }));
    fireEvent.click(screen.getByTestId('chat-search-range-7d'));
    await waitFor(() => {
      const lastArgs = mockSearchMessages.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
      expect(lastArgs?.kind).toBe('image');
      expect(lastArgs?.sender).toBe('工程 2 号');
      expect(typeof lastArgs?.from).toBe('string');
    });

    // R2-P1-7: clearing keyword while kind='image' or sender is active STILL browses matching messages.
    const callsBeforeClear = mockSearchMessages.mock.calls.length;
    fireEvent.click(screen.getByTestId('chat-search-clear'));
    await waitFor(() => {
      expect(mockSearchMessages.mock.calls.length).toBeGreaterThan(callsBeforeClear);
    });
    const browseArgs = mockSearchMessages.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
    expect(browseArgs?.q).toBeUndefined();
    expect(browseArgs?.kind).toBe('image');
  });

  test('Cmd/Ctrl+F opens in-chat search in GroupChatPanel while NEVER hijacking focus inside .xterm, and history browse mode highlights target & exits cleanly', async () => {
    mockJumpToMessageAround.mockResolvedValue(true);
    mockSearchMessages.mockImplementation(async () =>
      jsonRes({
        ok: true,
        total: 1,
        hasMore: false,
        channelSummary: [{ channelId: 'project:proj-1', matchCount: 1 }],
        items: HISTORY_MESSAGES,
      }),
    );

    render(
      <div>
        <div className="xterm">
          <textarea data-testid="fake-xterm-input" />
        </div>
        <div className="cm-editor">
          <div tabIndex={0} data-testid="fake-cm-editor" />
        </div>
        <div role="dialog">
          <button type="button" data-testid="fake-dialog-btn">dialog</button>
        </div>
        <input data-testid="fake-plain-input" />
        <GroupChatPanel isActive />
      </div>,
    );

    // 1. Focus inside .xterm, .cm-editor, [role="dialog"], or <input> -> Cmd/Ctrl+F MUST NOT be hijacked!
    for (const testId of ['fake-xterm-input', 'fake-cm-editor', 'fake-dialog-btn', 'fake-plain-input']) {
      const el = screen.getByTestId(testId);
      el.focus();
      const blockedEvent = new KeyboardEvent('keydown', {
        key: 'f',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      el.dispatchEvent(blockedEvent);
      expect(blockedEvent.defaultPrevented).toBe(false);
      expect(screen.queryByTestId('group-chat-search-panel')).toBeNull();
      el.blur();
    }

    // 2. Focus outside blocked controls -> Ctrl+F opens in-chat search panel and prevents browser default find.
    const chatPanel = screen.getByTestId('group-chat-panel');
    const chatKeyEvent = new KeyboardEvent('keydown', {
      key: 'f',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    chatPanel.dispatchEvent(chatKeyEvent);
    expect(chatKeyEvent.defaultPrevented).toBe(true);
    await screen.findByTestId('group-chat-search-panel');

    // 3. Search and click hit -> triggers jumpToMessageAround.
    fireEvent.change(screen.getByTestId('chat-search-input'), { target: { value: '锚点' } });
    const searchItem = await screen.findByTestId('chat-search-item-msg-old-1');
    fireEvent.click(searchItem);
    await waitFor(() => {
      expect(mockJumpToMessageAround).toHaveBeenCalledWith('project:proj-1', 'msg-old-1');
    });

    // 4. Simulate context entering history browse mode -> banner + highlighted bubble + "回到底部最新" button.
    act(() => {
      setMockHistoryBrowse({
        channelId: 'project:proj-1',
        anchorMsgUid: 'msg-old-1',
        messages: HISTORY_MESSAGES,
        hasMoreBefore: true,
        hasMoreAfter: true,
        isLoadingBefore: false,
        isLoadingAfter: false,
      });
    });

    expect(screen.getByTestId('chat-history-browse-banner')).toBeTruthy();
    expect(screen.getByTestId('group-message-msg-old-1').getAttribute('data-highlighted')).toBe('true');
    const returnLatestBtn = screen.getByTestId('group-chat-scroll-to-bottom');
    expect(returnLatestBtn.textContent).toContain('回到底部最新');

    // 5. Clicking 回到底部最新 exits history browse mode.
    fireEvent.click(returnLatestBtn);
    expect(mockExitHistoryBrowse).toHaveBeenCalledTimes(1);
  });

  test('GroupChatChannelSidebar splits global search into 群聊与联系人 and 聊天记录 and opens channel search on click', async () => {
    mockSearchMessages.mockImplementation(async () =>
      jsonRes({
        ok: true,
        total: 3,
        hasMore: false,
        items: [],
        channelSummary: [
          {
            channelId: 'project:proj-1',
            matchCount: 3,
            latestPreview: '关于热切换引擎的讨论记录',
          },
        ],
      }),
    );

    const onSelectChannel = vi.fn();
    render(
      <GroupChatChannelSidebar
        channels={[SAMPLE_CHANNEL]}
        activeChannelId={null}
        members={[]}
        unassignedTasks={[]}
        onlineMemberCount={1}
        externalSearchQuery="热切换"
        onSelectChannel={onSelectChannel}
        onStartDm={vi.fn(async () => null)}
      />,
    );

    const hitBtn = await screen.findByTestId('sidebar-search-channel-hit-project:proj-1');
    expect(screen.getByTestId('sidebar-search-messages-section')).toBeTruthy();
    expect(hitBtn.textContent).toContain('3 条');
    expect(hitBtn.textContent).toContain('关于热切换引擎的讨论记录');

    fireEvent.click(hitBtn);
    expect(mockRequestChatMessageSearch).toHaveBeenCalledWith({
      channelId: 'project:proj-1',
      initialQuery: '热切换',
    });
    expect(onSelectChannel).toHaveBeenCalledWith('project:proj-1');
  });

  test('Single-image BubbleAssetImage drops shrink-0 with max-w-full containment and message scroll container enforces overflow-x-hidden', async () => {
    const wideImageMessage: GroupMessage = {
      ...LIVE_MESSAGES[0]!,
      msgUid: 'msg-wide-img',
      senderType: 'user',
      senderName: '黄皮耗子',
      content: '[图片]',
      attachments: [
        {
          kind: 'image',
          name: 'ultrawide-terminal.png',
          filename: 'ultrawide-terminal.png',
          url: '/api/assets/images/ultrawide-terminal.png',
          sha256: 'wide-sha',
        },
      ],
    };

    render(
      <div>
        <GroupChatMessageCard message={wideImageMessage} onOpenArtifact={vi.fn()} />
        <GroupChatPanel isActive />
      </div>,
    );

    const thumbBtn = await screen.findByTestId('group-chat-image-thumb');
    const thumbClasses = thumbBtn.className.split(/\s+/);
    expect(thumbClasses).not.toContain('shrink-0');
    expect(thumbClasses).toContain('max-w-full');
    expect(thumbClasses).toContain('min-w-0');

    const imgGrid = screen.getByTestId('group-chat-image-grid');
    expect(imgGrid.className).toContain('max-w-[320px]');
    expect(imgGrid.className).toContain('min-w-0');

    const img = thumbBtn.querySelector('img');
    expect(img?.className).toContain('object-contain');
    expect(img?.className).toContain('max-w-full');

    const messageList = screen.getByTestId('group-chat-message-list');
    expect(messageList.className).toContain('overflow-x-hidden');

    // R2-P1-9: Markdown tables wrap in overflow-x-auto max-w-full so overflow-x-hidden never clips wide tables.
    cleanup();
    const wideTableMessage: GroupMessage = {
      ...LIVE_MESSAGES[0]!,
      msgUid: 'msg-wide-table',
      content: '| ColA | ColB | ColC |\n| --- | --- | --- |\n| 1 | 2 | 3 |',
    };
    render(<GroupChatMessageCard message={wideTableMessage} onOpenArtifact={vi.fn()} />);
    const tableWrap = screen.getByTestId('group-chat-markdown-table-wrap');
    expect(tableWrap.className).toContain('overflow-x-auto');
    expect(tableWrap.className).toContain('max-w-full');
    expect(tableWrap.querySelector('table')).toBeTruthy();
  });
});
