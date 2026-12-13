import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import {
  FRIDAY_GROUP_MESSAGE_DELETED_EVENT,
  EMPTY_AGENT_AVATAR_INDEX,
  GROUP_MAIN_CHANNEL_ID,
  type GroupChatContextValue,
  type SelectedComposerMention,
} from '@/modules/group-chat';
import type * as GroupChatModule from '@/modules/group-chat';
import { MobileChatInfoView } from '@/modules/mobile-chat/MobileChatInfoView';
import { MobileChatSearchView } from '@/modules/mobile-chat/MobileChatSearchView';
import {
  encodeStructuredMentionsInText,
  MobileComposer,
  pruneStaleMentions,
} from '@/modules/mobile-chat/MobileComposer';
import { MobileConversationView } from '@/modules/mobile-chat/MobileConversationView';
import {
  clearMobileFilePreviewProjectCache,
  MobileFilePreviewView,
} from '@/modules/mobile-chat/MobileFilePreviewView';
import {
  MobileMessageBubble,
  shouldMergeConsecutiveMessages,
  shouldShowTimestampDivider,
} from '@/modules/mobile-chat/MobileMessageBubble';
import type * as ApiModule from '@/shared/api';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupMessage,
} from '@/shared/types';

const mockGroupChatState = vi.hoisted(() => ({
  value: null as GroupChatContextValue | null,
}));

const mockApi = vi.hoisted(() => ({
  projects: vi.fn(),
  readFile: vi.fn(),
  readFileBlob: vi.fn(),
  assets: {
    uploadImages: vi.fn(),
    image: vi.fn(),
  },
  groupChat: {
    searchMessages: vi.fn(),
    artifactImage: vi.fn(),
  },
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = await importOriginal<typeof GroupChatModule>();
  return {
    ...actual,
    useGroupChat: () => {
      if (!mockGroupChatState.value) {
        throw new Error('mockGroupChatState.value not initialized');
      }
      return mockGroupChatState.value;
    },
    useGroupChatDraftsOptional: () => null,
  };
});

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      projects: (...args: unknown[]) => mockApi.projects(...args),
      readFile: (...args: unknown[]) => mockApi.readFile(...args),
      readFileBlob: (...args: unknown[]) => mockApi.readFileBlob(...args),
      assets: {
        ...actual.api.assets,
        uploadImages: (...args: unknown[]) => mockApi.assets.uploadImages(...args),
        image: (...args: unknown[]) => mockApi.assets.image(...args),
      },
      groupChat: {
        ...actual.api.groupChat,
        searchMessages: (...args: unknown[]) => mockApi.groupChat.searchMessages(...args),
        artifactImage: (...args: unknown[]) => mockApi.groupChat.artifactImage(...args),
      },
    },
  };
});

function makeProjectChannel(overrides: Partial<GroupChannelSummary> = {}): GroupChannelSummary {
  return {
    id: 'project:a1d4a500-7b2e-4c91-8a11-000000000003',
    kind: 'group',
    title: 'Agent 任务管理系统 · 项目群',
    projectId: 'task-management',
    projectNodeId: 'local',
    participants: [
      {
        key: 'agent:local:friday-high',
        kind: 'owner',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: '_friday',
        taskTitle: '星期五',
        agentId: 'friday-high',
        sessionId: 'sess-arceus',
        sessionLabel: '阿尔宙斯',
        label: '阿尔宙斯',
        avatarPokemonId: 493,
      },
      {
        key: 'agent:local:eng-3',
        kind: 'session',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        agentId: 'eng-3',
        sessionId: 'sess-eng3',
        sessionLabel: '工程 3 号',
        label: '工程 3 号',
        avatarPokemonId: 132,
      },
    ],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-12T10:00:00.000Z',
    lastMessageSortKey: '0000000000010:0000:msg-1',
    lastMessagePreview: '你好',
    lastMessageAt: '2026-12-12T10:00:00.000Z',
    lastSenderName: '阿尔宙斯',
    unreadCount: 0,
    ...overrides,
  };
}

function makeSampleMembers(): GroupMemberRecord[] {
  return [
    {
      memberId: 'agent:local:friday-high',
      role: 'owner',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: '_friday',
      taskTitle: '星期五',
      taskStatus: 'in_progress',
      repos: [],
      agentId: 'friday-high',
      sessionId: 'sess-arceus',
      sessionLabel: '阿尔宙斯',
      provider: 'agy',
      alive: true,
      busy: true,
      state: 'running',
      lastMessageAt: '2026-12-12T10:00:00.000Z',
      messageCount: 10,
      mentionHandle: '@阿尔宙斯',
      avatarPokemonId: 493,
    },
    {
      memberId: 'agent:local:eng-3',
      role: 'member',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: 'task-management',
      taskTitle: 'Agent 任务管理系统',
      taskStatus: 'in_progress',
      repos: ['friday'],
      agentId: 'eng-3',
      sessionId: 'sess-eng3',
      sessionLabel: '工程 3 号',
      provider: 'agy',
      alive: true,
      busy: false,
      state: 'idle',
      lastMessageAt: '2026-12-12T09:50:00.000Z',
      messageCount: 5,
      mentionHandle: '@工程 3 号',
      avatarPokemonId: 132,
    },
  ];
}

const SAMPLE_NODES: GroupMemberNodeStatus[] = [
  { nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true, platform: 'darwin' },
];

function makeMessage(overrides: Partial<GroupMessage> = {}): GroupMessage {
  return {
    msgUid: 'msg-1',
    channelId: 'project:a1d4a500-7b2e-4c91-8a11-000000000003',
    sortKey: '0000000000001:0000:msg-1',
    senderType: 'owner',
    senderName: '阿尔宙斯',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: '_friday',
    taskTitle: '星期五',
    agentId: 'friday-high',
    sessionId: 'sess-arceus',
    provider: 'agy',
    kind: 'chat',
    content: '第一条测试消息',
    background: null,
    conclusion: null,
    mentions: [],
    artifacts: [],
    attachments: [],
    needsUserAttention: false,
    createdAt: '2026-12-12T10:00:00.000Z',
    ...overrides,
  };
}

function makeMockGroupChatContext(
  overrides: Partial<GroupChatContextValue> = {},
): GroupChatContextValue {
  const channel = makeProjectChannel();
  const messages = [
    makeMessage({ msgUid: 'msg-1', content: '大家好，开始 v3.4.0 开发' }),
    makeMessage({
      msgUid: 'msg-2',
      senderType: 'user',
      senderName: '黄皮耗子',
      taskId: null,
      agentId: null,
      sessionId: null,
      content: '收到，准备就绪',
      createdAt: '2026-12-12T10:01:00.000Z',
    }),
  ];

  return {
    isOpen: true,
    channels: [channel],
    activeChannelId: channel.id,
    activeChannel: channel,
    messagesByChannel: { [channel.id]: messages },
    messages,
    hasMore: false,
    isLoading: false,
    isLoadingChannels: false,
    isLoadingMembers: false,
    isLoadingOlder: false,
    isSending: false,
    error: null,
    unreadCount: 0,
    totalUnreadCount: 0,
    connectionStatus: 'connected',
    notifications: [],
    members: makeSampleMembers(),
    unassignedTasks: [],
    memberNodes: SAMPLE_NODES,
    agentAvatarIndex: EMPTY_AGENT_AVATAR_INDEX,
    blobSyncVersion: 0,
    sendNotice: null,
    clearSendNotice: vi.fn(),
    selectChannel: vi.fn(),
    setChannelHidden: vi.fn(async () => undefined),
    startDmChannel: vi.fn(async () => ({
      ...channel,
      id: 'dm:user:global__agent:local:friday-high',
      kind: 'dm' as const,
      title: '阿尔宙斯',
    })),
    openGroupChat: vi.fn(),
    setPanelActive: vi.fn(),
    registerOpenGroupChatPanel: vi.fn(() => () => undefined),
    refreshChannels: vi.fn(async () => undefined),
    refreshMembers: vi.fn(async () => undefined),
    refreshAgentAvatars: vi.fn(async () => undefined),
    refreshMessages: vi.fn(async () => undefined),
    loadOlderMessages: vi.fn(async () => undefined),
    sendMessage: vi.fn(async () => makeMessage({ msgUid: 'msg-sent', senderType: 'user' })),
    markRead: vi.fn(async () => undefined),
    resumeAutoWakeup: vi.fn(async () => null),
    dismissNotification: vi.fn(),
    historyBrowse: null,
    jumpToMessageAround: vi.fn(async (_cid: string, _uid: string) => true),
    loadHistoryBrowseBefore: vi.fn(async () => undefined),
    loadHistoryBrowseAfter: vi.fn(async () => undefined),
    exitHistoryBrowse: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  setCurrentSelfPeerId('local');
  clearMobileFilePreviewProjectCache();
  vi.clearAllMocks();
  mockGroupChatState.value = makeMockGroupChatContext();
  mockApi.groupChat.searchMessages.mockResolvedValue({
    ok: true,
    json: async () => ({ ok: true, items: [], total: 0, hasMore: false }),
  });
  mockApi.projects.mockResolvedValue({
    ok: true,
    json: async () => [{ name: 'workbench', path: '/Users/wangjintao/workbench' }],
  });
  mockApi.readFile.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      content: '# Spec\n\n[External](https://example.com)\n\n| ColA | ColB |\n| --- | --- |\n| 1 | 2 |',
    }),
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('MobileMessageBubble', () => {
  test('renders group sender name without role/level pills, hides name in DM, and merges within 3 min', () => {
    const msgA = makeMessage({ msgUid: 'm-a', createdAt: '2026-12-12T10:00:00.000Z' });
    const msgB = makeMessage({ msgUid: 'm-b', createdAt: '2026-12-12T10:02:30.000Z' });
    const msgC = makeMessage({ msgUid: 'm-c', createdAt: '2026-12-12T10:08:00.000Z' });

    assert.equal(shouldMergeConsecutiveMessages(msgA, msgB), true);
    assert.equal(shouldMergeConsecutiveMessages(msgA, msgC), false);
    assert.equal(shouldShowTimestampDivider(msgA.createdAt, msgB.createdAt), false);
    assert.equal(shouldShowTimestampDivider(msgA.createdAt, msgC.createdAt), true);

    const { rerender } = render(
      <MobileMessageBubble
        message={msgA}
        channelId={msgA.channelId}
        isGroupChannel={true}
        grouped={false}
      />,
    );
    assert.equal(screen.getByTestId('mobile-message-sender-m-a').textContent, '阿尔宙斯');
    assert.equal(screen.queryByText(/Lv\./i), null);
    assert.equal(screen.queryByText(/MAC|WIN/i), null);

    // DM channel must NOT show sender name above bubble
    rerender(
      <MobileMessageBubble
        message={msgA}
        channelId="dm:user:global__agent:local:friday-high"
        isGroupChannel={false}
        grouped={false}
      />,
    );
    assert.equal(screen.queryByTestId('mobile-message-sender-m-a'), null);

    // Self bubble uses soft translucent primary surface (no harsh solid #2563EB), zero avatar, zero sender name
    const selfMsg = makeMessage({
      msgUid: 'm-self',
      senderType: 'user',
      senderName: '黄皮耗子',
      content: '@阿尔宙斯 请看下 `README.md`',
      artifacts: ['/Users/wangjintao/workbench/tasks/task-management/README.md'],
    });
    rerender(
      <MobileMessageBubble
        message={selfMsg}
        channelId={msgA.channelId}
        isGroupChannel={true}
        grouped={false}
      />,
    );
    assert.equal(screen.queryByTestId('mobile-message-avatar-m-self'), null);
    assert.equal(screen.queryByTestId('mobile-message-sender-m-self'), null);
    const selfBubble = screen.getByTestId('mobile-message-bubble-m-self');
    assert.ok(selfBubble.className.includes('border-primary/25'));
    assert.ok(selfBubble.className.includes('bg-[var(--surface-self-bubble)]'));
    assert.ok(selfBubble.className.includes('text-foreground'));
    assert.equal(selfBubble.className.includes('bg-[#2563EB]'), false);
    assert.equal(selfBubble.className.includes('text-white'), false);
    const selfFileCard = screen.getByTestId('mobile-bubble-file-m-self');
    assert.ok(selfFileCard.className.includes('text-foreground'));
    assert.equal(selfFileCard.className.includes('text-white'), false);
  });

  test('copy snapshots only a selection inside this bubble and otherwise copies full text', () => {
    const onCopy = vi.fn();
    const message = makeMessage({ msgUid: 'range', content: '先看代码再验收' });
    render(<MobileMessageBubble message={message} channelId={message.channelId} isGroupChannel
      onCopyMessage={onCopy} actionBarOpen />);
    const selection = window.getSelection()!;
    const bubble = screen.getByTestId('mobile-message-bubble-range');
    const text = within(bubble).getByText(message.content).firstChild!;
    const range = document.createRange();
    range.setStart(text, 2);
    range.setEnd(text, 4);
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent.contextMenu(bubble);
    selection.removeAllRanges();
    const copy = screen.getByTestId('mobile-bubble-action-copy-range');
    fireEvent.click(copy);
    assert.equal(onCopy.mock.calls[0][0], '代码');
    selection.selectAllChildren(copy);
    fireEvent.contextMenu(bubble);
    fireEvent.click(copy);
    assert.equal(onCopy.mock.calls[1][0], message.content);
    selection.removeAllRanges();
  });

  test('M-P1-4 & M-P0-1: long-press pill uses w-max whitespace-nowrap, cancels on >10px drag, suppresses trailing click, and offers only copy, quote and delete', () => {
    vi.useFakeTimers();
    const onOpenActionBar = vi.fn();
    const onCopy = vi.fn();
    const onQuote = vi.fn();
    const onDelete = vi.fn();
    const onOpenFile = vi.fn();

    // Message with missing taskId/sessionId but valid agentId must still produce canonical `agent:...` mention ID
    const msg = makeMessage({
      msgUid: 'm-lp',
      senderType: 'member',
      senderName: '工程 3 号',
      taskId: null,
      sessionId: null,
      agentId: 'eng-3',
      content: 'OK',
      artifacts: ['/Users/wangjintao/workbench/tasks/task-management/SPEC.md'],
    });
    const { rerender } = render(
      <MobileMessageBubble
        message={msg}
        channelId={msg.channelId}
        isGroupChannel={true}
        actionBarOpen={false}
        onOpenActionBar={onOpenActionBar}
        onCopyMessage={onCopy}
        onQuoteMessage={onQuote}
        onDeleteMessage={onDelete}
        onOpenFile={onOpenFile}
      />,
    );

    const bubble = screen.getByTestId('mobile-message-bubble-m-lp');

    // Moving >10px before 400ms cancels long-press (protects scrolling)
    fireEvent.touchStart(bubble, { touches: [{ clientX: 50, clientY: 100 }] });
    fireEvent.touchMove(bubble, { touches: [{ clientX: 50, clientY: 120 }] });
    act(() => {
      vi.advanceTimersByTime(450);
    });
    assert.equal(onOpenActionBar.mock.calls.length, 0);

    // Steady hold for 400ms opens floating pill bar AND suppresses trailing click on file card
    fireEvent.touchStart(bubble, { touches: [{ clientX: 50, clientY: 100 }] });
    act(() => {
      vi.advanceTimersByTime(410);
    });
    assert.equal(onOpenActionBar.mock.calls.length, 1);
    assert.equal(onOpenActionBar.mock.calls[0][0], 'm-lp');

    fireEvent.click(screen.getByTestId('mobile-bubble-file-m-lp'));
    assert.equal(onOpenFile.mock.calls.length, 0);

    // Render with actionBarOpen=true and verify w-max whitespace-nowrap + canonical agentId
    rerender(
      <MobileMessageBubble
        message={msg}
        channelId={msg.channelId}
        isGroupChannel={true}
        actionBarOpen={true}
        onOpenActionBar={onOpenActionBar}
        onCopyMessage={onCopy}
        onQuoteMessage={onQuote}
        onDeleteMessage={onDelete}
        onOpenFile={onOpenFile}
      />,
    );
    const pill = screen.getByTestId('mobile-bubble-actions-m-lp');
    assert.ok(pill.className.includes('w-max'));
    assert.ok(pill.className.includes('whitespace-nowrap'));

    fireEvent.click(screen.getByTestId('mobile-bubble-action-copy-m-lp'));
    assert.equal(onCopy.mock.calls[0][0], 'OK');

    fireEvent.click(screen.getByTestId('mobile-bubble-action-quote-m-lp'));
    assert.equal(onQuote.mock.calls[0][0].msgUid, 'm-lp');

    assert.deepEqual(within(pill).getAllByRole('button').map((button) => button.textContent), ['复制', '引用', '删除']);
    fireEvent.click(screen.getByTestId('mobile-bubble-action-delete-m-lp'));
    assert.equal(onDelete.mock.calls[0][0], 'm-lp');

    // Self bubbles offer the same actions
    const selfMsg = makeMessage({ msgUid: 'm-self-lp', senderType: 'user', content: '我的消息' });
    rerender(
      <MobileMessageBubble
        message={selfMsg}
        channelId={msg.channelId}
        isGroupChannel={true}
        actionBarOpen={true}
      />,
    );
    assert.ok(screen.getByTestId('mobile-bubble-action-copy-m-self-lp'));
    assert.ok(screen.getByTestId('mobile-bubble-action-quote-m-self-lp'));
    assert.equal(within(screen.getByTestId('mobile-bubble-actions-m-self-lp')).getAllByRole('button').length, 3);
  });

  test('M-R2-P1-2 & M-R2-P1-3: toolbar clicks work immediately (<600ms) after text long-press, and malformed empty mention targets hide @TA', () => {
    vi.useFakeTimers();
    const onCopy = vi.fn();

    function BubbleToolbarHarness() {
      const [open, setOpen] = useState(false);
      return (
        <MobileMessageBubble
          message={makeMessage({ msgUid: 'm-text-lp', content: '纯文本长按复制' })}
          channelId="project:a1d4a500-7b2e-4c91-8a11-000000000003"
          isGroupChannel={true}
          actionBarOpen={open}
          onOpenActionBar={() => setOpen(true)}
          onCloseActionBar={() => setOpen(false)}
          onCopyMessage={onCopy}
        />
      );
    }

    const { rerender } = render(<BubbleToolbarHarness />);
    const bubble = screen.getByTestId('mobile-message-bubble-m-text-lp');

    // Trigger 400ms long-press (arms 600ms click suppression on bubble body)
    fireEvent.touchStart(bubble, { touches: [{ clientX: 40, clientY: 100 }] });
    act(() => {
      vi.advanceTimersByTime(410);
    });

    // Clicking toolbar action within 100ms (inside the 600ms window!) must NOT be swallowed
    fireEvent.click(screen.getByTestId('mobile-bubble-action-copy-m-text-lp'));
    assert.equal(onCopy.mock.calls.length, 1);
    assert.equal(onCopy.mock.calls[0][0], '纯文本长按复制');

    // Malformed sender lacking agentId/taskId/sessionId must hide @TA instead of emitting `task:<nodeId>:`
    const orphanMsg = makeMessage({
      msgUid: 'm-orphan',
      senderType: 'member',
      senderName: '无身份消息',
      agentId: null,
      taskId: null,
      sessionId: null,
    });
    rerender(
      <MobileMessageBubble
        message={orphanMsg}
        channelId={orphanMsg.channelId}
        isGroupChannel={true}
        actionBarOpen={true}
      />,
    );
    assert.ok(screen.getByTestId('mobile-bubble-action-copy-m-orphan'));
    assert.equal(screen.queryByTestId('mobile-bubble-action-mention-m-orphan'), null);
  });

  test('wraps wide markdown tables in overflow-x-auto and opens artifact files via onOpenFile', () => {
    const onOpenFile = vi.fn();
    const msg = makeMessage({
      msgUid: 'm-table',
      content: '| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |',
      artifacts: ['/Users/wangjintao/workbench/tasks/task-management/SPEC.md'],
    });

    render(
      <MobileMessageBubble
        message={msg}
        channelId={msg.channelId}
        isGroupChannel={true}
        onOpenFile={onOpenFile}
      />,
    );

    const tableWrap = screen.getByTestId('group-chat-markdown-table-wrap');
    assert.ok(tableWrap.className.includes('overflow-x-auto'));

    fireEvent.click(screen.getByTestId('mobile-bubble-file-m-table'));
    assert.equal(onOpenFile.mock.calls.length, 1);
    assert.equal(onOpenFile.mock.calls[0][0].title, 'SPEC.md');
  });
});

describe('MobileComposer', () => {
  test('M-P0-1: encodes Chinese colon & zero-space CJK mentions, preserves cross-node same-name agents in order, and prunes deleted mentions', () => {
    const macFriday: SelectedComposerMention = {
      id: 'agent:node-mac:friday',
      displayName: '星期五',
      nodeTag: 'MAC',
      nodeId: 'node-mac',
      taskId: '_friday',
      isOwner: true,
    };
    const winFriday: SelectedComposerMention = {
      id: 'agent:node-win:friday',
      displayName: '星期五',
      nodeTag: 'WIN',
      nodeId: 'node-win',
      taskId: '_friday',
      isOwner: true,
    };
    const arceus: SelectedComposerMention = {
      id: 'agent:local:friday-high',
      displayName: '阿尔宙斯',
      nodeTag: null,
      nodeId: 'local',
      taskId: '_friday',
      isOwner: true,
    };

    // Full-width colon `：` and zero-space CJK follow-up must encode & wake
    const cnColon = encodeStructuredMentionsInText('@阿尔宙斯：请看下 @阿尔宙斯帮我复核', [arceus]);
    assert.deepEqual(cnColon.mentionIds, ['agent:local:friday-high']);
    assert.equal(
      cnColon.content,
      '@{agent:local:friday-high}：请看下 @{agent:local:friday-high}帮我复核',
    );

    // Cross-node same-name agents map sequentially without `/g` swallowing second node
    const dualNode = encodeStructuredMentionsInText(
      '@星期五：先查 Mac @星期五帮看 Win',
      [macFriday, winFriday],
    );
    assert.deepEqual(dualNode.mentionIds, ['agent:node-mac:friday', 'agent:node-win:friday']);
    assert.equal(
      dualNode.content,
      '@{agent:node-mac:friday}：先查 Mac @{agent:node-win:friday}帮看 Win',
    );

    // Deleting first `@星期五` from text prunes stale entry
    const prunedAll = pruneStaleMentions('清空了', [macFriday]);
    assert.deepEqual(prunedAll, []);
    const prunedOne = pruneStaleMentions('@星期五帮看', [macFriday, winFriday]);
    assert.equal(prunedOne.length, 1);

    // M-R2-P1-3: malformed mention ID (`task:local:`) is rejected and never pushed into `mentionIds`
    const malformed: SelectedComposerMention = {
      id: 'task:local:',
      displayName: '幽灵成员',
      nodeTag: null,
      nodeId: 'local',
      taskId: '',
    };
    const safeEncoded = encodeStructuredMentionsInText('@幽灵成员 你好', [malformed]);
    assert.deepEqual(safeEncoded.mentionIds, []);
    assert.equal(safeEncoded.content, '@幽灵成员 你好');
  });

  test('M-P1-7: enforces >=16px font size, Enter=newline, synchronous iOS focus on @ pick, and structured @ mention send', async () => {
    const channel = makeProjectChannel();
    const members = makeSampleMembers();
    const onSend = vi.fn(
      async (_payload: { content: string; mentions: string[]; artifacts?: string[] }) => true,
    );

    function ComposerHarness() {
      const [draftText, setDraftText] = useState('');
      const [draftMentions, setDraftMentions] = useState<SelectedComposerMention[]>([]);
      return (
        <MobileComposer
          channel={channel}
          isGroupChannel={true}
          members={members}
          unassignedTasks={[]}
          memberNodes={SAMPLE_NODES}
          isSending={false}
          draftText={draftText}
          draftMentions={draftMentions}
          pendingImages={[]}
          replyQuote={null}
          onDraftTextChange={setDraftText}
          onDraftMentionsChange={setDraftMentions}
          onPendingImagesChange={() => undefined}
          onClearReplyQuote={() => undefined}
          onSend={onSend}
        />
      );
    }

    render(<ComposerHarness />);
    const input = screen.getByTestId('mobile-composer-input') as HTMLTextAreaElement;
    const focusSpy = vi.spyOn(input, 'focus');

    // >= 16px font size prevents iOS Safari zoom
    assert.ok(input.className.includes('text-[16px]'));
    // v3.4.1: Image upload button sits on the RIGHT of the textarea (flush left writing edge)
    const imageBtn = screen.getByTestId('mobile-composer-image-btn');
    assert.ok(
      Boolean(input.compareDocumentPosition(imageBtn) & Node.DOCUMENT_POSITION_FOLLOWING),
      'mobile-composer-image-btn must follow mobile-composer-input so textarea aligns flush left',
    );
    // Resting bottom safe-area blends cleanly with max(10px, env(safe-area-inset-bottom))
    const composerRoot = screen.getByTestId('mobile-composer');
    assert.ok(composerRoot.style.paddingBottom.includes('max(10px, env(safe-area-inset-bottom))'));
    // Send button hidden when empty
    assert.equal(screen.queryByTestId('mobile-composer-send-btn'), null);

    // Typing `@` opens floating mention picker
    fireEvent.change(input, { target: { value: '@', selectionStart: 1 } });
    const picker = screen.getByTestId('mobile-mention-picker');
    const row = screen.getByTestId('mobile-composer-row');
    assert.equal(row.dataset.dimmed, 'true');
    assert.equal(within(picker).queryByText('提及成员'), null);
    const option = within(picker).getByText('阿尔宙斯');
    fireEvent.click(option);
    assert.equal(screen.getByTestId('mobile-composer-row').dataset.dimmed, 'false');

    // Synchronous `.focus()` was invoked inside the click handler stack (no rAF delay)
    assert.ok(focusSpy.mock.calls.length >= 1);

    // User backspaces trailing space and types Chinese directly (`@阿尔宙斯：你好`)
    fireEvent.change(input, { target: { value: '@阿尔宙斯：你好', selectionStart: 8 } });

    // Press Enter inside textarea -> MUST NOT submit (Enter = newline on mobile)
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    assert.equal(onSend.mock.calls.length, 0);

    // Send button is visible; clicking sends structured mention ID
    fireEvent.click(screen.getByTestId('mobile-composer-send-btn'));

    await waitFor(() => {
      assert.equal(onSend.mock.calls.length, 1);
    });
    const payload = onSend.mock.calls[0][0];
    assert.ok(payload.mentions.length >= 1);
    assert.ok(payload.mentions[0].startsWith('agent:'));
    assert.equal(payload.content, `@{${payload.mentions[0]}}：你好`);
  });

  test('shows read-only bar for archived/oversight channels instead of input', () => {
    render(
      <MobileComposer
        channel={makeProjectChannel()}
        isGroupChannel={true}
        members={[]}
        unassignedTasks={[]}
        memberNodes={SAMPLE_NODES}
        isSending={false}
        readOnlyReason="oversight"
        draftText=""
        draftMentions={[]}
        pendingImages={[]}
        replyQuote={null}
        onDraftTextChange={() => undefined}
        onDraftMentionsChange={() => undefined}
        onPendingImagesChange={() => undefined}
        onClearReplyQuote={() => undefined}
        onSend={async () => true}
      />,
    );
    assert.ok(screen.getByTestId('mobile-composer-readonly').textContent?.includes('旁观'));
    assert.equal(screen.queryByTestId('mobile-composer-input'), null);
  });
});

describe('MobileConversationView', () => {
  test('pending deletion blocks duplicate submit, Cancel, backdrop, Escape and repeated hardware Back', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const deleteMessage = vi.fn(async () => {
      await pending;
      return { ok: true, msgUid: 'msg-1', channelId: makeProjectChannel().id };
    });
    mockGroupChatState.value = Object.assign(makeMockGroupChatContext(), { deleteMessage });
    let dismiss: (() => void) | null = null;
    const back = () => {
      // MobileChatShell consumes the current handler before invoking it.
      const handler = dismiss;
      dismiss = null;
      assert.ok(handler, 'hardware Back must not pop the conversation while deleting');
      act(() => { handler(); });
    };
    render(<MobileConversationView
      channelId={makeProjectChannel().id}
      onBack={vi.fn()} onOpenInfo={vi.fn()} onOpenFile={vi.fn()}
      registerOverlayDismiss={(fn) => { dismiss = fn; }}
    />);
    fireEvent.contextMenu(screen.getByTestId('mobile-message-bubble-msg-1'));
    fireEvent.click(screen.getByTestId('mobile-bubble-action-delete-msg-1'));
    const dialog = screen.getByTestId('mobile-delete-message');
    const confirm = screen.getByTestId('mobile-delete-message-confirm');
    const cancel = screen.getByTestId('mobile-delete-message-cancel');
    fireEvent.click(confirm);
    assert.ok(confirm.hasAttribute('disabled') && cancel.hasAttribute('disabled'));
    fireEvent.click(confirm);
    fireEvent.click(cancel);
    fireEvent.click(dialog.previousElementSibling!);
    fireEvent.keyDown(document, { key: 'Escape' });
    assert.ok(dialog.isConnected);
    back();
    back();
    assert.ok(dialog.isConnected);
    assert.deepEqual(deleteMessage.mock.calls, [['msg-1', makeProjectChannel().id]]);
    await act(async () => { finish(); await pending; });
    assert.equal(dialog.isConnected, false);
    assert.equal(dismiss, null);
  });

  test('deletion requires confirmation, keeps failed messages and supports Back before confirming', async () => {
    const target = { msgUid: 'msg-1', channelId: makeProjectChannel().id };
    const deleteMessage = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ...target, ok: false, error: '频道已归档' })
      .mockResolvedValueOnce({ ...target, ok: true });
    mockGroupChatState.value = Object.assign(makeMockGroupChatContext(), { deleteMessage });
    let dismiss: (() => void) | null = null;
    render(<MobileConversationView
      channelId={makeProjectChannel().id}
      onBack={vi.fn()} onOpenInfo={vi.fn()} onOpenFile={vi.fn()} onStartDmChannel={vi.fn()}
      registerOverlayDismiss={(fn) => { dismiss = fn; }}
    />);
    const open = () => {
      fireEvent.contextMenu(screen.getByTestId('mobile-message-bubble-msg-1'));
      fireEvent.click(screen.getByTestId('mobile-bubble-action-delete-msg-1'));
      return within(screen.getByTestId('mobile-delete-message'));
    };
    open();
    act(() => { dismiss?.(); });
    assert.equal(!!screen.queryByTestId('mobile-delete-message'), false);
    fireEvent.click(open().getByText('取消'));
    assert.equal(deleteMessage.mock.calls.length, 0);
    fireEvent.click(open().getByText('删除'));
    await screen.findByText('删除失败，请重试');
    assert.ok(screen.getByTestId('mobile-message-msg-1'));
    fireEvent.click(open().getByText('删除'));
    await waitFor(() => assert.equal(!!screen.queryByTestId('mobile-delete-message'), false));
    await screen.findByText('频道已归档');
    assert.ok(screen.getByTestId('mobile-message-msg-1'));
    fireEvent.click(open().getByText('删除'));
    await waitFor(() => assert.equal(!!screen.queryByTestId('mobile-delete-message'), false));
    assert.deepEqual(deleteMessage.mock.calls, Array(3).fill(['msg-1', target.channelId]));
  });


  test('M-P1-5 & M-P1-6 & M-P1-2: busy sprites, group avatar tap pushes DM with toAgentId, overlay dismisses pill bar, and unmount exits history browse', async () => {
    const channel = makeProjectChannel();
    const jumpToMessageAround = vi.fn(async (_cid: string, _uid: string) => true);
    const exitHistoryBrowse = vi.fn();
    const startDmChannel = vi.fn(async () => ({
      ...channel,
      id: 'dm:user:global__agent:local:friday-high',
      kind: 'dm' as const,
      title: '阿尔宙斯',
    }));
    const onBack = vi.fn();
    const onOpenInfo = vi.fn();
    const onStartDmChannel = vi.fn();
    let registeredDismiss: (() => void) | null = null;
    const registerOverlayDismiss = vi.fn((fn: (() => void) | null) => {
      registeredDismiss = fn;
    });

    mockGroupChatState.value = makeMockGroupChatContext({
      jumpToMessageAround,
      exitHistoryBrowse,
      startDmChannel,
      historyBrowse: {
        channelId: channel.id,
        anchorMsgUid: 'msg-1',
        messages: [makeMessage({ msgUid: 'msg-1', content: '历史命中消息' })],
        hasMoreBefore: false,
        hasMoreAfter: true,
        isLoadingBefore: false,
        isLoadingAfter: false,
      },
    });

    const { unmount } = render(
      <MobileConversationView
        channelId={channel.id}
        highlightMsgUid="msg-1"
        onBack={onBack}
        onOpenInfo={onOpenInfo}
        onOpenFile={vi.fn()}
        onStartDmChannel={onStartDmChannel}
        registerOverlayDismiss={registerOverlayDismiss}
      />,
    );

    assert.ok(screen.getByTestId('mobile-composer-busy').getAttribute('aria-label')?.includes('阿尔宙斯'));
    assert.equal(screen.queryByTestId('mobile-conversation-busy-subtitle'), null);
    await waitFor(() => {
      assert.equal(jumpToMessageAround.mock.calls.length, 1);
      assert.equal(jumpToMessageAround.mock.calls[0][1], 'msg-1');
    });

    // Group avatar tap starts DM with toAgentId and forwards new DM channelId to shell
    fireEvent.click(screen.getByTestId('mobile-message-avatar-msg-1'));
    await waitFor(() => {
      assert.equal(startDmChannel.mock.calls.length, 1);
      assert.equal(onStartDmChannel.mock.calls.length, 1);
      assert.equal(onStartDmChannel.mock.calls[0][0], 'dm:user:global__agent:local:friday-high');
    });
    const dmArgs = (startDmChannel.mock.calls[0] as unknown as [{ toAgentId?: string }])[0];
    assert.equal(dmArgs.toAgentId, 'friday-high');

    // Opening long-press pill registers overlay dismiss callback, invoking it closes the pill
    fireEvent.contextMenu(screen.getByTestId('mobile-message-bubble-msg-1'));
    assert.ok(screen.getByTestId('mobile-bubble-actions-msg-1'));
    assert.equal(typeof registeredDismiss, 'function');
    act(() => {
      registeredDismiss?.();
    });
    assert.equal(screen.queryByTestId('mobile-bubble-actions-msg-1'), null);

    // History browse banner & return-to-latest
    assert.equal(screen.queryByTestId('mobile-history-browse-banner'), null);
    assert.equal(screen.getAllByTestId('mobile-jump-to-latest').length, 1);
    fireEvent.click(screen.getByTestId('mobile-jump-to-latest'));
    assert.equal(exitHistoryBrowse.mock.calls.length, 1);

    fireEvent.click(screen.getByTestId('mobile-conversation-info-btn'));
    assert.equal(onOpenInfo.mock.calls[0][0], channel.id);

    fireEvent.click(screen.getByTestId('mobile-conversation-back'));
    assert.equal(onBack.mock.calls.length, 1);

    // Unmounting while historyBrowse is still active cleans it up (M-P1-6)
    unmount();
    assert.ok(exitHistoryBrowse.mock.calls.length >= 2);
  });
});

describe('MobileChatInfoView', () => {
  test('M-P1-8: renders deduplicated 5-column Pokemon avatar grid, starts DM on group avatar tap, avoids duplicate push on DM info, and opens search & files', async () => {
    const mainGroup = makeProjectChannel({
      id: GROUP_MAIN_CHANNEL_ID,
      title: '全员群',
      participants: [
        {
          key: 'session:local:_friday:sess-arceus',
          kind: 'owner',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: '_friday',
          taskTitle: '星期五',
          sessionId: 'sess-arceus',
          sessionLabel: '阿尔宙斯',
          label: '阿尔宙斯',
        },
      ],
    });
    mockGroupChatState.value = makeMockGroupChatContext({
      channels: [mainGroup],
      activeChannelId: mainGroup.id,
      activeChannel: mainGroup,
    });

    const onOpenSearch = vi.fn();
    const onOpenFile = vi.fn();
    const onStartDmChannel = vi.fn();
    const onBack = vi.fn();

    mockApi.groupChat.searchMessages.mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        items: [
          makeMessage({
            msgUid: 'msg-file-1',
            channelId: mainGroup.id,
            artifacts: ['/Users/wangjintao/workbench/tasks/task-management/V340_MOBILE_CHAT_SPEC.md'],
          }),
        ],
        total: 1,
        hasMore: false,
      }),
    });

    const { rerender } = render(
      <MobileChatInfoView
        channelId={mainGroup.id}
        onBack={onBack}
        onOpenSearch={onOpenSearch}
        onOpenFile={onOpenFile}
        onStartDmChannel={onStartDmChannel}
      />,
    );

    // Same agent (`sess-arceus`) in both participants and members must be deduplicated -> 2 unique members, not 3!
    assert.equal(screen.getByTestId('mobile-chat-info-title').textContent, '聊天信息 (2)');
    assert.ok(screen.getByTestId('mobile-chat-info-member-grid').className.includes('grid-cols-5'));

    // Click member avatar -> starts 1v1 DM
    fireEvent.click(screen.getByTestId('mobile-info-member-eng-3'));
    await waitFor(() => {
      assert.equal(onStartDmChannel.mock.calls.length, 1);
      assert.equal(onStartDmChannel.mock.calls[0][0], 'dm:user:global__agent:local:friday-high');
    });

    // Click 查找聊天记录
    fireEvent.click(screen.getByTestId('mobile-info-search-row'));
    assert.equal(onOpenSearch.mock.calls[0][0], mainGroup.id);

    // Wait for file count and expand 聊天文件
    await waitFor(() => {
      assert.ok(screen.getByTestId('mobile-info-files-row').textContent?.includes('(1)'));
    });
    fireEvent.click(screen.getByTestId('mobile-info-files-row'));
    fireEvent.click(screen.getByTestId('mobile-info-file-item'));
    assert.equal(onOpenFile.mock.calls.length, 1);
    assert.equal(onOpenFile.mock.calls[0][0].title, 'V340_MOBILE_CHAT_SPEC.md');

    // In 1v1 DM info view, tapping partner avatar returns to active DM instead of pushing duplicate chat frame
    const dmChannel = makeProjectChannel({
      id: 'dm:user:global__agent:local:friday-high',
      kind: 'dm',
      title: '阿尔宙斯',
      participants: [makeProjectChannel().participants[0]],
    });
    mockGroupChatState.value = makeMockGroupChatContext({
      channels: [dmChannel],
      activeChannelId: dmChannel.id,
      activeChannel: dmChannel,
    });
    rerender(
      <MobileChatInfoView
        channelId={dmChannel.id}
        onBack={onBack}
        onOpenSearch={onOpenSearch}
        onOpenFile={onOpenFile}
        onStartDmChannel={onStartDmChannel}
      />,
    );
    fireEvent.click(screen.getByTestId('mobile-info-member-friday-high'));
    assert.equal(onBack.mock.calls.length, 1);
    assert.equal(onStartDmChannel.mock.calls.length, 1);
  });
});

describe('MobileChatSearchView', () => {
  test('duplicate deletion events remove only the target hit even when pagination returns late', async () => {
    const channelId = makeProjectChannel().id;
    const first = makeMessage({ channelId, msgUid: 'gone' });
    const second = makeMessage({ channelId, msgUid: 'kept' });
    const page = (hasMore: boolean) => ({
      ok: true,
      json: async () => ({ items: hasMore ? [first] : [first, second], total: 2, hasMore }),
    });
    let finish!: () => void;
    const late = new Promise<void>((resolve) => { finish = resolve; });
    mockApi.groupChat.searchMessages.mockResolvedValueOnce(page(true))
      .mockImplementationOnce(async () => { await late; return page(false); });
    render(<MobileChatSearchView channelId={channelId} onBack={vi.fn()} onSelectHit={vi.fn()} />);
    fireEvent.change(screen.getByTestId('mobile-chat-search-input'), { target: { value: 'test' } });
    fireEvent.click(await screen.findByTestId('mobile-search-load-more'));
    const remove = (id: string) => act(() => {
      window.dispatchEvent(new CustomEvent(FRIDAY_GROUP_MESSAGE_DELETED_EVENT, {
        detail: { channelId: id, msgUid: 'gone' },
      }));
    });
    remove('other');
    assert.ok(screen.getByTestId('mobile-search-hit-gone'));
    remove(channelId);
    remove(channelId);
    assert.equal(screen.queryByTestId('mobile-search-hit-gone'), null);
    assert.ok(screen.getByText('共 1 条'));
    await act(async () => { finish(); await late; });
    assert.ok(await screen.findByTestId('mobile-search-hit-kept'));
    assert.equal(screen.queryByTestId('mobile-search-hit-gone'), null);
    assert.ok(screen.getByText('共 1 条'));
  });

  test('M-P1-8: debounces search queries, deduplicates paginated hits with AbortSignal, highlights matches, and calls onSelectHit', async () => {
    const channel = makeProjectChannel();
    const onSelectHit = vi.fn();

    mockApi.groupChat.searchMessages
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          items: [
            makeMessage({
              msgUid: 'msg-hit-42',
              channelId: channel.id,
              content: '请确认移动端 v3.4.0 验收结果',
            }),
          ],
          total: 2,
          hasMore: true,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          items: [
            // Duplicate msgUid shifted by new incoming message + 1 fresh item
            makeMessage({
              msgUid: 'msg-hit-42',
              channelId: channel.id,
              content: '请确认移动端 v3.4.0 验收结果',
            }),
            makeMessage({
              msgUid: 'msg-hit-43',
              channelId: channel.id,
              content: '第二页 v3.4.0 记录',
            }),
          ],
          total: 2,
          hasMore: false,
        }),
      });

    render(
      <MobileChatSearchView
        channelId={channel.id}
        onBack={vi.fn()}
        onSelectHit={onSelectHit}
      />,
    );

    assert.equal(screen.queryByTestId('mobile-search-kind-all'), null);
    assert.equal(screen.queryByTestId('mobile-search-time-all'), null);
    for (const id of ['kind-image', 'time-7d']) {
      const toggle = screen.getByTestId('mobile-search-' + id);
      fireEvent.click(toggle);
      assert.equal(toggle.getAttribute('aria-pressed'), 'true');
      if (id === 'kind-image') {
        assert.ok(toggle.className.includes('friday-gba-btn-primary'));
        assert.ok(toggle.className.includes('bg-primary'));
        assert.ok(toggle.className.includes('text-primary-foreground'));
        assert.equal(toggle.className.includes('friday-gba-btn-secondary'), false);
      } else {
        assert.ok(toggle.className.includes('bg-[var(--gba-cta)]'));
        assert.ok(toggle.className.includes('text-[var(--gba-blue)]'));
      }
      fireEvent.click(toggle);
      assert.equal(toggle.getAttribute('aria-pressed'), 'false');
    }
    const input = screen.getByTestId('mobile-chat-search-input');
    assert.ok(input.className.includes('text-[16px]'));
    fireEvent.change(input, { target: { value: 'v3.4.0' } });

    await waitFor(
      () => {
        assert.ok(screen.getByTestId('mobile-search-hit-msg-hit-42'));
      },
      { timeout: 1500 },
    );

    assert.equal(screen.getByTestId('chat-search-highlight').textContent, 'v3.4.0');

    // Load more passes AbortSignal and deduplicates msg-hit-42
    fireEvent.click(screen.getByTestId('mobile-search-load-more'));
    await waitFor(() => {
      assert.ok(screen.getByTestId('mobile-search-hit-msg-hit-43'));
    });
    assert.equal(screen.getAllByTestId('mobile-search-hit-msg-hit-42').length, 1);
    const secondCallOpts = mockApi.groupChat.searchMessages.mock.calls[1]?.[1] as {
      signal?: AbortSignal;
    };
    assert.ok(secondCallOpts?.signal instanceof AbortSignal);

    fireEvent.click(screen.getByTestId('mobile-search-hit-msg-hit-42'));
    assert.equal(onSelectHit.mock.calls.length, 1);
    assert.equal(onSelectHit.mock.calls[0][0], channel.id);
    assert.equal(onSelectHit.mock.calls[0][1], 'msg-hit-42');
  });

  test('v3.4.3 Gate 2 P0: MobileMessageBubble and MobileChatSearchView ignore legacy artifacts when structured attachments exist (zero duplicate 404 gray box)', async () => {
    const sha = 'ce43d85211223344556677889900aabbccddeeff001122334455667788990011';
    const syncedMessage = makeMessage({
      msgUid: 'msg-synced-img-1',
      nodeId: 'remote-node',
      content: '跨机图片同步测试',
      attachments: [
        {
          kind: 'image',
          sha256: sha,
          filename: 'photo.png',
          name: 'photo.png',
          url: `/api/sync/blobs/${sha}`,
          blobUrl: `/api/sync/blobs/${sha}`,
          nodeId: 'remote-node',
        },
      ],
      artifacts: [`/tmp/friday-v343-qa/sync-blobs/${sha}.png`],
    });

    mockApi.groupChat.artifactImage.mockClear();
    const { container, unmount } = render(
      <MobileMessageBubble
        message={syncedMessage}
        channelId={makeProjectChannel().id}
        isGroupChannel
        selfPeerId="local"
      />,
    );

    // Must render exactly 1 image card from structured attachments, never a second 404 card from sync-blobs artifacts.
    assert.equal(
      container.querySelectorAll('[data-testid="mobile-bubble-image"], [data-testid="mobile-bubble-image-placeholder"]').length,
      1,
    );
    assert.equal(mockApi.groupChat.artifactImage.mock.calls.length, 0);
    unmount();

    // Legacy message with empty attachments still falls back cleanly to message.artifacts.
    const legacyMessage = makeMessage({
      msgUid: 'msg-legacy-art-1',
      content: '旧版产物图',
      attachments: [],
      artifacts: ['/tmp/legacy-shot.png', '/tmp/README.md'],
    });
    const { container: legacyContainer, unmount: unmountLegacy } = render(
      <MobileMessageBubble
        message={legacyMessage}
        channelId={makeProjectChannel().id}
        isGroupChannel
        selfPeerId="local"
      />,
    );
    assert.equal(
      legacyContainer.querySelectorAll('[data-testid="mobile-bubble-image"], [data-testid="mobile-bubble-image-placeholder"]').length,
      1,
    );
    assert.ok(legacyContainer.textContent?.includes('README.md'));
    unmountLegacy();

    // MobileChatSearchView follows the exact same contract: only 1 thumbnail, zero artifact-image calls.
    mockApi.groupChat.artifactImage.mockClear();
    const channel = makeProjectChannel();
    mockGroupChatState.value = makeMockGroupChatContext();
    mockApi.groupChat.searchMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        ok: true,
        items: [syncedMessage],
        nextCursor: null,
        hasMore: false,
      }),
    });

    const { container: searchContainer } = render(
      <MobileChatSearchView
        channelId={channel.id}
        onBack={vi.fn()}
        onSelectHit={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByTestId('mobile-chat-search-input'), { target: { value: '跨机图片' } });
    await waitFor(() => {
      assert.ok(screen.getByTestId('mobile-search-hit-msg-synced-img-1'));
    });
    assert.equal(
      searchContainer.querySelectorAll('[data-gallery-thumb]').length,
      1,
    );
    assert.equal(mockApi.groupChat.artifactImage.mock.calls.length, 0);
  });

  test('v3.4.4 Gate 2: MobileChatSearchView never fires HTTP 400 query on timeRange alone; handles time -> media -> clear media and keyword -> clear keyword cleanly', async () => {
    const channel = makeProjectChannel();
    mockGroupChatState.value = makeMockGroupChatContext();
    const hitFile = makeMessage({ msgUid: 'msg-time-file-1', channelId: channel.id, content: '附件报告.pdf' });
    const hitKw = makeMessage({ msgUid: 'msg-time-kw-1', channelId: channel.id, content: 'v3.4.4 验收通过' });

    const inFlightSignals: AbortSignal[] = [];
    mockApi.groupChat.searchMessages.mockImplementation(
      (params: { q?: string; kind?: string; from?: string }, opts?: { signal?: AbortSignal }) => {
        if (opts?.signal) inFlightSignals.push(opts.signal);
        if (params.kind === 'file') {
          return Promise.resolve({
            ok: true,
            json: async () => ({ items: [hitFile], total: 1, hasMore: false }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({ items: [hitKw], total: 1, hasMore: false }),
        });
      },
    );

    render(
      <MobileChatSearchView
        channelId={channel.id}
        onBack={vi.fn()}
        onSelectHit={vi.fn()}
      />,
    );

    const time7d = screen.getByTestId('mobile-search-time-7d');
    const time30d = screen.getByTestId('mobile-search-time-30d');
    const kindFile = screen.getByTestId('mobile-search-kind-file');
    const input = screen.getByTestId('mobile-chat-search-input');

    // 1. Time filter alone (7d / 30d) preserves active pill & prompt with ZERO network requests.
    fireEvent.click(time7d);
    assert.equal(time7d.getAttribute('aria-pressed'), 'true');
    assert.ok(screen.getByTestId('mobile-search-prompt'));
    await new Promise((r) => setTimeout(r, 320));
    assert.equal(mockApi.groupChat.searchMessages.mock.calls.length, 0);

    fireEvent.click(time30d);
    assert.equal(time30d.getAttribute('aria-pressed'), 'true');
    assert.equal(time7d.getAttribute('aria-pressed'), 'false');
    await new Promise((r) => setTimeout(r, 320));
    assert.equal(mockApi.groupChat.searchMessages.mock.calls.length, 0);

    // Switch back to 7d and combine with media filter ("文件").
    fireEvent.click(time7d);
    fireEvent.click(kindFile);
    assert.equal(time7d.getAttribute('aria-pressed'), 'true');
    assert.equal(kindFile.getAttribute('aria-pressed'), 'true');
    await waitFor(() => {
      assert.ok(screen.getByTestId('mobile-search-hit-msg-time-file-1'));
    }, { timeout: 1500 });
    assert.equal(mockApi.groupChat.searchMessages.mock.calls.length, 1);
    const firstParams = mockApi.groupChat.searchMessages.mock.calls[0][0] as {
      q?: string;
      kind?: string;
      from?: string;
    };
    assert.equal(firstParams.kind, 'file');
    assert.equal(firstParams.q, undefined);
    assert.ok(typeof firstParams.from === 'string' && firstParams.from.length > 0);

    // 2. Deselect media filter while keeping time7d -> aborts/clears results, shows prompt, ZERO new request.
    fireEvent.click(kindFile);
    assert.equal(kindFile.getAttribute('aria-pressed'), 'false');
    assert.equal(time7d.getAttribute('aria-pressed'), 'true');
    assert.equal(screen.queryByTestId('mobile-search-hit-msg-time-file-1'), null);
    assert.ok(screen.getByTestId('mobile-search-prompt'));
    assert.equal(inFlightSignals[0]?.aborted, true);
    await new Promise((r) => setTimeout(r, 320));
    assert.equal(mockApi.groupChat.searchMessages.mock.calls.length, 1);

    // 3. Combine time7d with keyword -> queries cleanly; clearing keyword restores prompt with ZERO new request.
    fireEvent.change(input, { target: { value: 'v3.4.4' } });
    await waitFor(() => {
      assert.ok(screen.getByTestId('mobile-search-hit-msg-time-kw-1'));
    }, { timeout: 1500 });
    assert.equal(mockApi.groupChat.searchMessages.mock.calls.length, 2);
    const secondParams = mockApi.groupChat.searchMessages.mock.calls[1][0] as {
      q?: string;
      kind?: string;
      from?: string;
    };
    assert.equal(secondParams.q, 'v3.4.4');
    assert.equal(secondParams.kind, 'all');
    assert.ok(typeof secondParams.from === 'string' && secondParams.from.length > 0);

    fireEvent.click(screen.getByTestId('mobile-chat-search-clear'));
    assert.equal(time7d.getAttribute('aria-pressed'), 'true');
    assert.equal(screen.queryByTestId('mobile-search-hit-msg-time-kw-1'), null);
    assert.ok(screen.getByTestId('mobile-search-prompt'));
    assert.equal(inFlightSignals[1]?.aborted, true);
    await new Promise((r) => setTimeout(r, 320));
    assert.equal(mockApi.groupChat.searchMessages.mock.calls.length, 2);
  });
});

describe('MobileFilePreviewView', () => {
  const originalCreateObjectUrl = URL.createObjectURL;
  const originalRevokeObjectUrl = URL.revokeObjectURL;

  beforeEach(() => {
    clearMobileFilePreviewProjectCache();
    mockApi.readFileBlob.mockReset();
    URL.createObjectURL = vi.fn(() => 'blob:http://127.0.0.1:3001/mobile-preview-blob');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectUrl;
    URL.revokeObjectURL = originalRevokeObjectUrl;
  });

  test('M-P1-8: enforces / prefix boundary, external links target=_blank, specific error on missing workspace, and handles 404', async () => {
    mockApi.projects.mockResolvedValueOnce({
      ok: true,
      json: async () => [
        { name: 'app', path: '/a/app' },
        { name: 'app-v2', path: '/a/app-v2' },
      ],
    });
    const onBack = vi.fn();

    const { rerender } = render(
      <MobileFilePreviewView
        filePath="/a/app-v2/SPEC.md"
        nodeId="local"
        title="SPEC.md"
        onBack={onBack}
      />,
    );

    await waitFor(() => {
      assert.equal(Boolean(screen.queryByTestId('file-viewer-markdown-body')), true);
    });
    // Must match `/a/app-v2` (not falsely prefix-match `/a/app`) and never show desktop Terminal Edit button.
    assert.equal(mockApi.readFile.mock.calls[0][0], 'app-v2');
    assert.equal(Boolean(screen.queryByTestId('file-viewer-open-terminal-btn')), false);
    assert.ok(screen.getByTestId('group-chat-markdown-table-wrap').className.includes('overflow-x-auto'));

    // External Markdown link opens in new tab so PWA is never hijacked.
    const link = screen.getByRole('link', { name: 'External' });
    assert.equal(link.getAttribute('target'), '_blank');
    assert.equal(link.getAttribute('rel'), 'noopener noreferrer');

    // Mobile back button invokes onBack.
    fireEvent.click(screen.getByTestId('mobile-file-preview-back'));
    assert.equal(onBack.mock.calls.length, 1);

    // 404 error
    mockApi.readFile.mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: async () => ({ error: 'File not found' }),
    });
    rerender(
      <MobileFilePreviewView
        filePath="/a/app-v2/MISSING.txt"
        nodeId="local"
        title="MISSING.txt"
        onBack={onBack}
      />,
    );
    await waitFor(() => {
      assert.equal(Boolean(screen.queryByTestId('file-viewer-error')), true);
    });
    assert.ok(screen.getByTestId('file-viewer-error').textContent?.includes('文件不存在'));

    // Failed project discovery shows specific workspace error instead of fake 404.
    clearMobileFilePreviewProjectCache();
    mockApi.projects.mockResolvedValueOnce({ ok: false, json: async () => null });
    rerender(
      <MobileFilePreviewView
        filePath="/a/app-v2/OTHER.txt"
        nodeId="local"
        title="OTHER.txt"
        onBack={onBack}
      />,
    );
    await waitFor(() => {
      assert.equal(Boolean(screen.queryByTestId('file-viewer-error')), true);
    });
    assert.ok(screen.getByTestId('file-viewer-error').textContent?.includes('工作区'));
  });

  test('v3.5.0 unified mobile preview: supports code wrap toggle, image lightbox, PDF, video, audio, and binary without calling readFile for non-text types', async () => {
    mockApi.projects.mockResolvedValue({
      ok: true,
      json: async () => [{ name: 'wb-1', path: '/Users/dev/workbench' }],
    });
    mockApi.readFile.mockResolvedValue({
      ok: true,
      json: async () => ({ content: 'export const x = 42;\n', fileRev: '100-21' }),
    });
    mockApi.readFileBlob.mockImplementation(
      async () => new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), { status: 200 }),
    );

    // 1. Code file: syntax highlight + wrap toggle + zero Terminal Edit button.
    const { rerender } = render(
      <MobileFilePreviewView
        filePath="/Users/dev/workbench/index.ts"
        nodeId="local"
        title="index.ts"
        onBack={vi.fn()}
      />,
    );
    await waitFor(() => {
      assert.equal(Boolean(screen.queryByTestId('file-viewer-code-body')), true);
    });
    assert.equal(screen.getByTestId('file-viewer-code-body').getAttribute('data-wrap-lines'), 'true');
    fireEvent.click(screen.getByTestId('mobile-file-preview-wrap-toggle'));
    assert.equal(screen.getByTestId('file-viewer-code-body').getAttribute('data-wrap-lines'), 'false');
    assert.equal(Boolean(screen.queryByTestId('file-viewer-open-terminal-btn')), false);

    mockApi.readFile.mockClear();
    mockApi.readFileBlob.mockClear();

    // 2. Image: uses readFileBlob (NOT readFile) and opens ImageLightboxModal on tap.
    rerender(
      <MobileFilePreviewView
        filePath="/Users/dev/workbench/photo.png"
        nodeId="local"
        title="photo.png"
        onBack={vi.fn()}
      />,
    );
    await waitFor(() => {
      assert.equal(Boolean(screen.queryByTestId('file-viewer-image-body')), true);
    });
    assert.equal(mockApi.readFile.mock.calls.length, 0);
    assert.equal(mockApi.readFileBlob.mock.calls.length, 1);
    assert.equal(Boolean(screen.queryByTestId('mobile-file-preview-wrap-toggle')), false);
    fireEvent.click(screen.getByRole('button', { name: '全屏预览 photo.png' }));
    assert.equal(Boolean(screen.queryByTestId('group-chat-image-lightbox')), true);
    assert.equal(Boolean(screen.queryByTestId('file-viewer-open-terminal-btn')), false);

    // 3. PDF: uses readFileBlob (NOT readFile) and renders iframe.
    rerender(
      <MobileFilePreviewView
        filePath="/Users/dev/workbench/spec.pdf"
        nodeId="local"
        title="spec.pdf"
        onBack={vi.fn()}
      />,
    );
    await waitFor(() => {
      assert.equal(Boolean(screen.queryByTestId('file-viewer-pdf-body')), true);
    });
    assert.equal(mockApi.readFile.mock.calls.length, 0);
    assert.equal(Boolean(screen.queryByTestId('file-viewer-open-terminal-btn')), false);

    // 4. Video: uses readFileBlob (NOT readFile) and renders native <video controls>.
    rerender(
      <MobileFilePreviewView
        filePath="/Users/dev/workbench/demo.mp4"
        nodeId="local"
        title="demo.mp4"
        onBack={vi.fn()}
      />,
    );
    await waitFor(() => {
      assert.equal(Boolean(screen.queryByTestId('file-viewer-video-body')), true);
    });
    assert.equal(Boolean(screen.getByTestId('file-viewer-video-body').querySelector('video[controls]')), true);
    assert.equal(mockApi.readFile.mock.calls.length, 0);

    // 5. Audio: uses readFileBlob (NOT readFile) and renders native <audio controls>.
    rerender(
      <MobileFilePreviewView
        filePath="/Users/dev/workbench/voice.mp3"
        nodeId="local"
        title="voice.mp3"
        onBack={vi.fn()}
      />,
    );
    await waitFor(() => {
      assert.equal(Boolean(screen.queryByTestId('file-viewer-audio-body')), true);
    });
    assert.equal(Boolean(screen.getByTestId('file-viewer-audio-body').querySelector('audio[controls]')), true);
    assert.equal(mockApi.readFile.mock.calls.length, 0);

    // 6. Unknown binary (.zip): renders binary fallback with download CTA and NEVER calls readFile.
    rerender(
      <MobileFilePreviewView
        filePath="/Users/dev/workbench/bundle.zip"
        nodeId="local"
        title="bundle.zip"
        onBack={vi.fn()}
      />,
    );
    await waitFor(() => {
      assert.equal(Boolean(screen.queryByTestId('file-viewer-binary-body')), true);
    });
    assert.ok(screen.getByTestId('file-viewer-binary-body').textContent?.includes('ZIP 文件'));
    assert.ok(screen.getByTestId('file-viewer-binary-body').textContent?.includes('下载到本地'));
    assert.equal(mockApi.readFile.mock.calls.length, 0);
    assert.equal(Boolean(screen.queryByTestId('file-viewer-open-terminal-btn')), false);
  });
});
