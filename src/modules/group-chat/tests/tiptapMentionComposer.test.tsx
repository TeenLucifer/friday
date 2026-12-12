import assert from 'node:assert/strict';

import { useEffect } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import {
  GroupChatMessageCard,
  GroupChatPanel,
  GroupChatProvider,
  useGroupChat,
} from '@/modules/group-chat';
import {
  buildComposerDocFromDraft,
  FRIDAY_MENTION_NODE_NAME,
  plainTextToComposerDoc,
  serializeComposerDoc,
} from '@/modules/group-chat/tiptap/composerDocCodec';
import {
  appendComposerText,
  getComposerMentionIds,
  getComposerText,
  pressComposerBackspace,
  pressComposerKey,
  setComposerText,
} from '@/modules/group-chat/tests/tiptapTestHelpers';
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupMessage,
} from '@/shared/types';

const mockListChannels = vi.fn();
const mockEnsureDmChannel = vi.fn();
const mockListMembers = vi.fn();
const mockListMessages = vi.fn();
const mockSendMessage = vi.fn();
const mockMarkRead = vi.fn();
const mockUploadImages = vi.fn();
const mockAuthenticatedFetch = vi.fn();

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    token: 'test-token',
    user: { id: 1, username: 'tester' },
  }),
}));

vi.mock('@/modules/tasks/context/TasksContext', () => ({
  useTasks: () => ({
    tasks: [],
    localFridayTask: null,
    activeNodeId: 'local',
    focusedNodeId: 'local',
    availableRepos: [],
    workbenchRoot: '/workbench',
    selectedTaskId: '_friday',
    setSelectedTaskId: vi.fn(),
    setFocusedTask: vi.fn(),
    activeRepoDrawer: null,
    toggleRepoDrawer: vi.fn(),
    toggleRepoByName: vi.fn(),
    repoGitSummaries: {},
    updateTask: vi.fn(),
    renameSession: vi.fn(),
    workspaceActions: {
      openKanban: vi.fn(),
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
      syncSessionTabTitle: vi.fn(),
    },
  }),
}));

vi.mock('@/shared/api', () => ({
  api: {
    agents: {
      list: () => mockAuthenticatedFetch('/api/agents?scope=all', {}),
    },
    assets: {
      uploadImages: (...args: unknown[]) => mockUploadImages(...args),
      image: vi.fn(),
    },
    groupChat: {
      listChannels: (...args: unknown[]) => mockListChannels(...args),
      ensureDmChannel: (...args: unknown[]) => mockEnsureDmChannel(...args),
      listMembers: (...args: unknown[]) => mockListMembers(...args),
      listMessages: (...args: unknown[]) => mockListMessages(...args),
      sendMessage: (...args: unknown[]) => mockSendMessage(...args),
      markRead: (...args: unknown[]) => mockMarkRead(...args),
      updateChannelAvatar: vi.fn(),
      artifactImage: vi.fn(),
    },
  },
  authenticatedFetch: (...args: unknown[]) => mockAuthenticatedFetch(...args),
  getFreshAgentsSnapshot: () => null,
  subscribeAgentsSnapshot: () => () => undefined,
  readApiErrorMessage: (payload: unknown) =>
    payload && typeof payload === 'object' && 'error' in payload ? String((payload as { error?: unknown }).error ?? '') : null,
  readApiJson: async (response: Response) => response.json(),
}));

vi.mock('@/shared/authToken', () => ({
  expireAuthSession: vi.fn(),
  isAuthTokenExpired: () => false,
}));

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const TEST_NODES: GroupMemberNodeStatus[] = [
  { nodeId: 'local', nodeName: 'Dev MacBook', platform: 'darwin', reachable: true, isLocal: true },
  { nodeId: 'node-win', nodeName: 'DESKTOP-WIN', platform: 'win32', reachable: true, isLocal: false },
];

const TEST_MEMBERS: GroupMemberRecord[] = [
  {
    memberId: 'local:_friday:mac-friday-sess',
    agentId: 'friday-mac',
    mentionId: 'agent:local:friday-mac',
    nodeId: 'local',
    nodeName: 'Dev MacBook',
    taskId: '_friday',
    taskTitle: '星期五',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'mac-friday-sess',
    provider: 'agy',
    sessionLabel: null,
    role: 'owner',
    mentionHandle: '@星期五',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 3,
  },
  {
    memberId: 'node-win:_friday:win-friday-sess',
    agentId: 'friday-win',
    mentionId: 'agent:node-win:friday-win',
    nodeId: 'node-win',
    nodeName: 'DESKTOP-WIN',
    taskId: '_friday',
    taskTitle: '星期五',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'win-friday-sess',
    provider: 'codex',
    sessionLabel: null,
    role: 'owner',
    mentionHandle: '@星期五',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 2,
  },
  {
    memberId: 'local:proj-ui:eng-1-sess',
    agentId: 'eng-1',
    mentionId: 'agent:local:eng-1',
    nodeId: 'local',
    nodeName: 'Dev MacBook',
    taskId: 'proj-ui',
    taskTitle: '工程 1 号',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'eng-1-sess',
    provider: 'claude',
    sessionLabel: null,
    role: 'member',
    mentionHandle: '@工程 1 号',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 1,
  },
];

const TEST_CHANNELS: GroupChannelSummary[] = [
  {
    id: 'group',
    kind: 'group',
    title: '工作群',
    participants: [],
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  },
];

beforeEach(() => {
  mockListChannels.mockReset();
  mockEnsureDmChannel.mockReset();
  mockListMembers.mockReset();
  mockListMessages.mockReset();
  mockSendMessage.mockReset();
  mockMarkRead.mockReset();
  mockUploadImages.mockReset();
  mockAuthenticatedFetch.mockReset();

  mockListChannels.mockResolvedValue(makeJsonResponse({ channels: TEST_CHANNELS, totalUnreadCount: 0 }));
  mockListMembers.mockResolvedValue(
    makeJsonResponse({
      members: TEST_MEMBERS,
      unassignedTasks: [],
      nodes: TEST_NODES,
      queriedAt: '2026-12-10T01:30:00.000Z',
    }),
  );
  mockListMessages.mockImplementation(async (params?: { channelId?: string }) =>
    makeJsonResponse({
      channelId: params?.channelId || 'group',
      messages: [],
      hasMore: false,
      latestId: 0,
      cursor: { readerId: 'user:global', channelId: params?.channelId || 'group', lastMessageSortKey: null, updatedAt: '' },
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );
  mockMarkRead.mockResolvedValue(
    makeJsonResponse({ channelId: 'group', readerId: 'user:global', lastMessageSortKey: null, unreadCount: 0, totalUnreadCount: 0 }),
  );
  mockAuthenticatedFetch.mockResolvedValue(makeJsonResponse({ agents: [] }));
  mockUploadImages.mockResolvedValue(
    makeJsonResponse({ images: [{ path: '/Users/dev/.cloudcli/assets/pasted.png' }] }),
  );
  mockSendMessage.mockImplementation(async (body: { channelId?: string; content: string; mentions?: string[] }) =>
    makeJsonResponse({
      channelId: body.channelId || 'group',
      message: {
        id: 201,
        msgUid: 'uid-201',
        channelId: body.channelId || 'group',
        senderType: 'user',
        senderName: '黄皮耗子',
        nodeId: 'local',
        nodeName: 'Dev MacBook',
        taskId: null,
        taskTitle: null,
        sessionId: null,
        provider: null,
        kind: 'chat',
        background: null,
        conclusion: null,
        content: body.content,
        artifacts: [],
        mentions: body.mentions ?? [],
        needsUserAttention: false,
        createdAt: '2026-12-10T01:35:00.000Z',
      },
      deduplicated: false,
      unreadCount: 0,
      channelUnreadCount: 0,
      totalUnreadCount: 0,
    }),
  );

  class FakeWebSocket {
    static OPEN = 1;
    readyState = 1;
    send() {}
    close() {
      this.readyState = 3;
    }
  }
  vi.stubGlobal('WebSocket', FakeWebSocket);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function ActiveChatHost() {
  const { setPanelActive } = useGroupChat();
  useEffect(() => {
    setPanelActive(true);
  }, [setPanelActive]);
  return <GroupChatPanel isActive />;
}

test('composerDocCodec serializes inline mention pills cleanly, deduplicates structured IDs, ignores hand-typed @text, and round-trips drafts', () => {
  const doc = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: '请 ' },
          {
            type: FRIDAY_MENTION_NODE_NAME,
            attrs: {
              id: 'agent:local:friday-mac',
              label: '星期五',
              nodeTag: 'MAC',
              nodeId: 'local',
              taskId: '_friday',
              sessionId: 'mac-friday-sess',
              avatarPokemonId: 493,
              isOwner: true,
              isAll: false,
            },
          },
          { type: 'text', text: ' 和 @手打名字 一起看，再提醒一次 ' },
          {
            type: FRIDAY_MENTION_NODE_NAME,
            attrs: {
              id: 'agent:local:friday-mac',
              label: '星期五',
              nodeTag: 'MAC',
              nodeId: 'local',
              taskId: '_friday',
              sessionId: 'mac-friday-sess',
              avatarPokemonId: 493,
              isOwner: true,
              isAll: false,
            },
          },
          { type: 'hardBreak' },
          { type: 'text', text: '第二行同步 ' },
          {
            type: FRIDAY_MENTION_NODE_NAME,
            attrs: {
              id: 'agent:node-win:friday-win',
              label: '星期五',
              nodeTag: 'WIN',
              nodeId: 'node-win',
              taskId: '_friday',
              sessionId: 'win-friday-sess',
              avatarPokemonId: 493,
              isOwner: true,
              isAll: false,
            },
          },
        ],
      },
    ],
  };

  const serialized = serializeComposerDoc(doc);
  assert.equal(
    serialized.content,
    '请 @{agent:local:friday-mac} 和 @手打名字 一起看，再提醒一次 @{agent:local:friday-mac}\n第二行同步 @{agent:node-win:friday-win}',
  );
  assert.deepEqual(serialized.mentionIds, ['agent:local:friday-mac', 'agent:node-win:friday-win']);
  assert.equal(serialized.hasContent, true);

  const plainDoc = plainTextToComposerDoc('line1\nline2');
  assert.equal(serializeComposerDoc(plainDoc).content, 'line1\nline2');
  assert.deepEqual(serializeComposerDoc(plainDoc).mentionIds, []);

  const legacyDoc = buildComposerDocFromDraft('开工', [
    {
      id: 'all',
      displayName: '所有人',
      nodeTag: null,
      nodeId: 'local',
      taskId: 'all',
      isAll: true,
    },
  ]);
  const legacySerialized = serializeComposerDoc(legacyDoc);
  assert.equal(legacySerialized.content, '@{all} 开工');
  assert.deepEqual(legacySerialized.mentionIds, ['all']);
});

test('Tiptap composer supports inline multi-mention interleaving, atomic single-Backspace deletion, Shift+Enter newline, toolbar @ trigger, pill-only send, and plain-text paste stripping', async () => {
  render(
    <GroupChatProvider>
      <ActiveChatHost />
    </GroupChatProvider>,
  );

  const editor = await screen.findByLabelText('发送工作群消息');
  await screen.findByTestId('chat-members-node-group-node-win');

  // 1. Mix text + two inline mention pills (Mac Friday + Win Friday) + Shift+Enter newline.
  setComposerText(editor, '先请 @');
  let menu = await screen.findByTestId('group-chat-mention-menu');
  fireEvent.mouseDown(within(menu).getByTestId('mention-option-_friday-mac-friday-sess'));
  appendComposerText(editor, '看 Mac，再请 ');

  // Standalone `@` toolbar button is removed in v3.4.0 minimal composer; typing `@` triggers the mention menu directly.
  assert.equal(screen.queryByRole('button', { name: '插入 @' }), null);
  appendComposerText(editor, '@');
  menu = await screen.findByTestId('group-chat-mention-menu');
  fireEvent.mouseDown(within(menu).getByTestId('mention-option-_friday-win-friday-sess'));
  appendComposerText(editor, '看 Win');

  // Shift+Enter inserts a newline without sending.
  pressComposerKey(editor, { key: 'Enter', shiftKey: true });
  appendComposerText(editor, '顺便手打 @未选中名字');

  assert.equal(mockSendMessage.mock.calls.length, 0);
  assert.ok(within(editor).getByTestId('composer-mention-pill-agent:local:friday-mac'));
  assert.ok(within(editor).getByTestId('composer-mention-pill-agent:node-win:friday-win'));
  assert.deepEqual(getComposerMentionIds(editor), [
    'agent:local:friday-mac',
    'agent:node-win:friday-win',
  ]);

  // Send via Enter -> preserves inline readable content, newline, and exact structured IDs only.
  pressComposerKey(editor, { key: 'Enter', shiftKey: false });
  await waitFor(() => {
    assert.equal(mockSendMessage.mock.calls.length, 1);
  });
  assert.equal(
    mockSendMessage.mock.calls[0][0].content,
    '先请 @{agent:local:friday-mac} 看 Mac，再请 @{agent:node-win:friday-win} 看 Win\n顺便手打 @未选中名字',
  );
  assert.deepEqual(mockSendMessage.mock.calls[0][0].mentions, [
    'agent:local:friday-mac',
    'agent:node-win:friday-win',
  ]);

  // 2. Pill-only message (zero extra text) is sendable directly.
  setComposerText(editor, '@');
  menu = await screen.findByTestId('group-chat-mention-menu');
  fireEvent.mouseDown(within(menu).getByTestId('mention-option-proj-ui-eng-1-sess'));
  const sendBtn = screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement;
  assert.equal(sendBtn.disabled, false);
  fireEvent.click(sendBtn);
  await waitFor(() => {
    assert.equal(mockSendMessage.mock.calls.length, 2);
  });
  assert.equal(mockSendMessage.mock.calls[1][0].content, '@{agent:local:eng-1}');
  assert.deepEqual(mockSendMessage.mock.calls[1][0].mentions, ['agent:local:eng-1']);

  // 3. Atomic single-Backspace deletes the entire mention pill cleanly without leaving a stray `@`.
  setComposerText(editor, '@');
  menu = await screen.findByTestId('group-chat-mention-menu');
  fireEvent.mouseDown(within(menu).getByTestId('mention-option-proj-ui-eng-1-sess'));
  assert.deepEqual(getComposerMentionIds(editor), ['agent:local:eng-1']);
  // First Backspace deletes trailing space; second Backspace atomically deletes the whole pill.
  pressComposerBackspace(editor);
  pressComposerBackspace(editor);
  assert.deepEqual(getComposerMentionIds(editor), []);
  assert.equal(getComposerText(editor), '');
  assert.equal(within(editor).queryByTestId('composer-mention-pill-agent:local:eng-1'), null);

  // 4. External rich HTML paste is stripped down to clean plain text.
  fireEvent.paste(editor, {
    clipboardData: {
      files: [],
      items: [],
      getData: (type: string) =>
        type === 'text/html'
          ? '<b style="color:red;font-size:32px">纯文本粘贴测试</b>'
          : '纯文本粘贴测试',
    },
  });
  assert.equal(getComposerText(editor), '纯文本粘贴测试');
  assert.equal(editor.querySelector('b'), null);
});

test('GroupChatMessageCard renders structured mentions in-place as inline pills, binds same-name multi-node tags in order, skips code/links, and falls back to top strip for unmatched MCP mentions', () => {
  const inlineMultiNodeMessage: GroupMessage = {
    sortKey: '0000000009101:0000:msg-9101',
    msgUid: 'uid-9101',
    channelId: 'group',
    senderType: 'user',
    senderName: '黄皮耗子',
    nodeId: 'local',
    nodeName: 'Dev MacBook',
    taskId: null,
    taskTitle: null,
    sessionId: null,
    provider: null,
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '先看 @星期五 的 Mac，再看 @星期五 的 Win，代码里 `@星期五` 和 [@星期五](https://example.com) 不变',
    artifacts: [],
    mentions: ['agent:local:friday-mac', 'agent:node-win:friday-win'],
    needsUserAttention: false,
    createdAt: '2026-12-10T01:40:00.000Z',
  };

  const mixedInlineAndFallbackMessage: GroupMessage = {
    ...inlineMultiNodeMessage,
    sortKey: '0000000009102:0000:msg-9102',
    msgUid: 'uid-9102',
    senderType: 'member',
    senderName: '工程 1 号',
    content: '请 @工程 1 号 复核，下面代码块不误染：\n```\n@工程 1 号\n```',
    mentions: ['agent:local:eng-1', 'user:global'],
  };

  const handTypedOnlyMessage: GroupMessage = {
    ...inlineMultiNodeMessage,
    sortKey: '0000000009103:0000:msg-9103',
    msgUid: 'uid-9103',
    content: '手打 @星期五 不应高亮为胶囊',
    mentions: [],
  };

  render(
    <>
      <GroupChatMessageCard
        message={inlineMultiNodeMessage}
        mentionContext={{
          members: TEST_MEMBERS,
          nodes: TEST_NODES,
          participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' }],
        }}
        onOpenArtifact={() => undefined}
      />
      <GroupChatMessageCard
        message={mixedInlineAndFallbackMessage}
        mentionContext={{
          members: TEST_MEMBERS,
          nodes: TEST_NODES,
          participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' }],
        }}
        onOpenArtifact={() => undefined}
      />
      <GroupChatMessageCard
        message={handTypedOnlyMessage}
        mentionContext={{ members: TEST_MEMBERS, nodes: TEST_NODES }}
        onOpenArtifact={() => undefined}
      />
    </>,
  );

  // 1. Both same-name Friday mentions render in-place with distinct MAC / WIN node tags, and top strip is omitted!
  const card1 = screen.getByTestId('group-message-uid-9101');
  assert.equal(Boolean(within(card1).queryByTestId('group-message-mentions-uid-9101')), false);
  const macPill = within(card1).getByTestId('group-message-inline-mention-agent:local:friday-mac');
  const winPill = within(card1).getByTestId('group-message-inline-mention-agent:node-win:friday-win');
  assert.ok(macPill.textContent?.includes('@星期五'));
  assert.ok(macPill.textContent?.includes('MAC'));
  assert.ok(winPill.textContent?.includes('@星期五'));
  assert.ok(winPill.textContent?.includes('WIN'));
  // Inline code and Markdown link remain untouched (only 2 inline pills total).
  assert.equal(card1.querySelectorAll('[data-inline-mention="true"]').length, 2);
  assert.equal(card1.querySelector('code')?.textContent, '@星期五');
  assert.equal(card1.querySelector('a')?.textContent, '@星期五');

  // 2. Matched `@工程 1 号` renders inline (fenced code block untouched); unmatched `user:global` stays in top fallback strip.
  const card2 = screen.getByTestId('group-message-uid-9102');
  const fallbackStrip = within(card2).getByTestId('group-message-mentions-uid-9102');
  assert.equal(Boolean(within(fallbackStrip).queryByTestId('group-message-mention-badge-agent:local:eng-1')), false);
  assert.equal(within(fallbackStrip).getByTestId('group-message-mention-badge-user:global').textContent, '@黄皮耗子');
  assert.equal(card2.querySelectorAll('[data-inline-mention="true"]').length, 1);
  assert.ok(within(card2).getByTestId('group-message-inline-mention-agent:local:eng-1'));
  assert.equal(card2.querySelector('pre code')?.textContent?.trim(), '@工程 1 号');

  // 3. Pure hand-typed `@星期五` with empty `mentions` renders zero pills and zero top strip.
  const card3 = screen.getByTestId('group-message-uid-9103');
  assert.equal(Boolean(within(card3).queryByTestId('group-message-mentions-uid-9103')), false);
  assert.equal(card3.querySelectorAll('[data-inline-mention="true"]').length, 0);
  assert.ok(within(card3).getByText('手打 @星期五 不应高亮为胶囊'));
});
