import assert from 'node:assert/strict';

import { useEffect } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import {
  buildAgentAvatarIndex,
  buildMentionCandidates,
  GroupChatChannelSidebar,
  GroupChatMessageCard,
  GroupChatPanel,
  GroupChatProvider,
  useGroupChat,
  useGroupChatDrafts,
} from '@/modules/group-chat';
import { GroupChatHeader } from '@/modules/group-chat/GroupChatHeader';
import { resolveChannelDisplay } from '@/modules/group-chat/channelDisplay';
import { groupSessionMembersByTask } from '@/modules/group-chat/taskMemberAggregation';
import {
  appendComposerText,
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
      uploadImages: vi.fn(),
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

const PEER_NODES: GroupMemberNodeStatus[] = [
  { nodeId: 'local', nodeName: 'Dev MacBook', platform: 'darwin', reachable: true, isLocal: true },
  { nodeId: 'node-win', nodeName: 'DESKTOP-WIN', platform: 'win32', reachable: true, isLocal: false },
  { nodeId: 'node-linux', nodeName: 'gpu-linux-01', platform: 'linux', reachable: true, isLocal: false },
];

const PEER_MEMBERS: GroupMemberRecord[] = [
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
    sessionLabel: 'high',
    role: 'owner',
    mentionHandle: '@星期五 · high',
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
    busy: true,
    state: 'running',
    lastMessageAt: null,
    messageCount: 2,
  },
  {
    memberId: 'node-linux:proj-ml:linux-dev-sess',
    agentId: 'linux-eng',
    mentionId: 'agent:node-linux:linux-eng',
    nodeId: 'node-linux',
    nodeName: 'gpu-linux-01',
    taskId: 'proj-ml',
    taskTitle: 'ML 训练',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'linux-dev-sess',
    provider: 'claude',
    sessionLabel: 'Linux 工程',
    role: 'member',
    mentionHandle: '@Linux 工程',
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
  {
    id: 'project:proj-ml-uuid',
    kind: 'group',
    title: 'ML 训练 · 项目群',
    projectId: 'proj-ml',
    projectNodeId: 'node-linux',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '老板' },
      {
        key: 'agent:node-win:friday-win',
        kind: 'owner',
        nodeId: 'node-win',
        nodeName: 'DESKTOP-WIN',
        taskId: '_friday',
        taskTitle: '星期五',
        sessionId: 'win-friday-sess',
        label: '星期五',
        agentId: 'friday-win',
      } as GroupChannelSummary['participants'][number],
      {
        key: 'agent:node-linux:linux-eng',
        kind: 'task',
        nodeId: 'node-linux',
        nodeName: 'gpu-linux-01',
        taskId: 'proj-ml',
        taskTitle: 'ML 训练',
        sessionId: 'linux-dev-sess',
        label: 'Linux 工程',
        agentId: 'linux-eng',
      } as GroupChannelSummary['participants'][number],
    ],
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  },
  {
    id: 'dm:agent:node-win:friday-win__user:global',
    kind: 'dm',
    title: '星期五',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '老板' },
      {
        key: 'agent:node-win:friday-win',
        kind: 'owner',
        nodeId: 'node-win',
        nodeName: 'DESKTOP-WIN',
        taskId: '_friday',
        taskTitle: '星期五',
        sessionId: 'win-friday-sess',
        label: '星期五',
        agentId: 'friday-win',
      } as GroupChannelSummary['participants'][number],
    ],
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
  mockAuthenticatedFetch.mockReset();

  mockListChannels.mockResolvedValue(
    makeJsonResponse({ channels: TEST_CHANNELS, totalUnreadCount: 0 }),
  );
  mockListMembers.mockResolvedValue(
    makeJsonResponse({
      members: PEER_MEMBERS,
      unassignedTasks: [],
      nodes: PEER_NODES,
      queriedAt: '2026-12-09T00:00:00.000Z',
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
  mockSendMessage.mockImplementation(async (body: { channelId?: string; content: string; mentions?: string[] }) =>
    makeJsonResponse({
      channelId: body.channelId || 'group',
      message: {
        id: 101,
        msgUid: 'uid-101',
        channelId: body.channelId || 'group',
        senderType: 'user',
        senderName: '老板',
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
        createdAt: '2026-12-09T00:01:00.000Z',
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

function TestGroupChatHost({ initialChannelId }: { initialChannelId?: string }) {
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
  const { draftsByChannel } = useGroupChatDrafts();

  useEffect(() => {
    setPanelActive(true);
    if (initialChannelId) {
      selectChannel(initialChannelId);
    }
  }, [initialChannelId, selectChannel, setPanelActive]);

  return (
    <div className="flex">
      <GroupChatChannelSidebar
        channels={channels}
        activeChannelId={activeChannelId}
        members={members}
        unassignedTasks={unassignedTasks}
        nodes={memberNodes}
        draftsByChannel={draftsByChannel}
        onlineMemberCount={members.filter((m) => m.alive).length}
        onSelectChannel={selectChannel}
        onStartDm={startDmChannel}
      />
      <GroupChatPanel isActive />
    </div>
  );
}

test('composer embeds inline structured mention pills, deletes atomically with Backspace, preserves drafts across channels, rolls back on failure, and sends empty mentions for hand-typed @name', async () => {
  render(
    <GroupChatProvider>
      <TestGroupChatHost />
    </GroupChatProvider>,
  );

  const editor = await screen.findByLabelText('发送工作群消息');
  await screen.findByTestId('chat-members-node-group-node-win');

  // 1. Legacy separate top pill bar is completely gone.
  assert.equal(screen.queryByTestId('composer-mention-pills'), null);

  // 2. Typing "@" in main group shows Mac Friday (MAC), Win Friday (WIN), and Linux member (LINUX), and NEVER offers `all`.
  setComposerText(editor, '@');
  const menu = await screen.findByTestId('group-chat-mention-menu');
  assert.equal(within(menu).queryByTestId('mention-option-all'), null);
  const winFridayOpt = within(menu).getByTestId('mention-option-_friday-win-friday-sess');
  assert.equal(winFridayOpt.getAttribute('data-mention-target'), 'agent:node-win:friday-win');
  assert.ok(winFridayOpt.textContent?.includes('WIN'));
  const macFridayOpt = within(menu).getByTestId('mention-option-_friday-mac-friday-sess');
  assert.equal(macFridayOpt.getAttribute('data-mention-target'), 'agent:local:friday-mac');
  assert.ok(macFridayOpt.textContent?.includes('MAC'));

  // 3. Selecting Win Friday replaces `@` inline with an atomic pill carrying WIN badge.
  fireEvent.mouseDown(winFridayOpt);
  assert.equal(screen.queryByTestId('composer-mention-pills'), null);
  const winPill = await within(editor).findByTestId('composer-mention-pill-agent:node-win:friday-win');
  assert.ok(winPill.textContent?.includes('@星期五'));
  assert.ok(winPill.textContent?.includes('WIN'));
  assert.equal(getComposerText(editor), '@{agent:node-win:friday-win} ');

  // 4. Switching to project group preserves main-group inline mention draft and shows [草稿] on main group row.
  fireEvent.click(screen.getByTestId('chat-channel-item-project:proj-ml-uuid'));
  await waitFor(() => {
    assert.equal(within(editor).queryByTestId('composer-mention-pill-agent:node-win:friday-win'), null);
  });
  const groupDraftBadge = screen.getByTestId('chat-channel-draft-badge-group');
  assert.equal(groupDraftBadge.textContent, '[草稿]');
  assert.ok(screen.getByTestId('chat-channel-draft-preview-group').textContent?.includes('@星期五'));

  // Switch back -> inline pill is restored!
  fireEvent.click(screen.getByTestId('chat-channel-item-group'));
  await within(editor).findByTestId('composer-mention-pill-agent:node-win:friday-win');

  // 5. Deleting trailing space then pressing Backspace once atomically removes the whole inline pill.
  pressComposerBackspace(editor);
  pressComposerBackspace(editor);
  await waitFor(() => {
    assert.equal(within(editor).queryByTestId('composer-mention-pill-agent:node-win:friday-win'), null);
  });
  assert.equal(getComposerText(editor), '');

  // 6. Pure hand-typed "@星期五 请帮我看下" sends `mentions: []` (zero raw text @ parsing).
  setComposerText(editor, '@星期五 请帮我看下');
  pressComposerKey(editor, { key: 'Enter', shiftKey: false });
  await waitFor(() => {
    assert.equal(mockSendMessage.mock.calls.length, 1);
  });
  assert.equal(mockSendMessage.mock.calls[0][0].content, '@星期五 请帮我看下');
  assert.deepEqual(mockSendMessage.mock.calls[0][0].mentions, []);

  // 7. v3.5.20 UX-19: Send failure retains the frozen bubble (with inline structured mention pill & independent retry) without clobbering the composer.
  mockSendMessage.mockResolvedValueOnce(makeJsonResponse({ error: 'network down' }, 500));
  setComposerText(editor, '@');
  const menuAgain = await screen.findByTestId('group-chat-mention-menu');
  fireEvent.mouseDown(within(menuAgain).getByTestId('mention-option-_friday-win-friday-sess'));
  appendComposerText(editor, '请检查 GPU 状态');
  pressComposerKey(editor, { key: 'Enter', shiftKey: false });

  await waitFor(() => {
    assert.equal(mockSendMessage.mock.calls.length, 2);
  });
  assert.equal(mockSendMessage.mock.calls[1][0].content, '@{agent:node-win:friday-win} 请检查 GPU 状态');
  assert.deepEqual(mockSendMessage.mock.calls[1][0].mentions, ['agent:node-win:friday-win']);
  const failedRetryBtn = await screen.findByTestId(/^group-message-retry-/);
  assert.equal(getComposerText(editor), '');
  assert.ok(screen.getByText('发送失败'));
  mockSendMessage.mockResolvedValueOnce(
    makeJsonResponse({
      channelId: 'group',
      message: {
        sortKey: '0000000000999:0000:msg-retry-ok',
        msgUid: 'uid-retry-ok',
        channelId: 'group',
        senderType: 'user',
        senderName: '老板',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: null,
        taskTitle: null,
        sessionId: null,
        provider: null,
        kind: 'chat',
        background: null,
        conclusion: null,
        content: '@{agent:node-win:friday-win} 请检查 GPU 状态',
        artifacts: [],
        mentions: ['agent:node-win:friday-win'],
        needsUserAttention: false,
        createdAt: '2026-12-06T00:05:00.000Z',
      },
      unreadCount: 0,
      channelUnreadCount: 0,
      totalUnreadCount: 0,
    }),
  );
  fireEvent.click(failedRetryBtn);
  await waitFor(() => {
    assert.equal(mockSendMessage.mock.calls.length, 3);
  });
  assert.equal(mockSendMessage.mock.calls[2][0].content, '@{agent:node-win:friday-win} 请检查 GPU 状态');
  assert.deepEqual(mockSendMessage.mock.calls[2][0].mentions, ['agent:node-win:friday-win']);
});

test('project group @ menu offers @所有人 (all), keeps remote Win Friday scoped to node-win, and shows LINUX/WIN badges', () => {
  const projectChannel = TEST_CHANNELS[1];
  const candidates = buildMentionCandidates({
    activeChannel: projectChannel,
    members: PEER_MEMBERS,
    unassignedTasks: [],
    nodes: PEER_NODES,
  });

  assert.equal(candidates[0]?.mentionTarget, 'all');
  assert.equal(candidates[0]?.displayName, '所有人');

  const winFriday = candidates.find((c) => c.taskId === '_friday');
  assert.ok(winFriday);
  assert.equal(winFriday.nodeId, 'node-win');
  assert.equal(winFriday.mentionTarget, 'agent:node-win:friday-win');
  assert.equal(winFriday.nodeTag, 'WIN');

  const linuxEng = candidates.find((c) => c.taskId === 'proj-ml');
  assert.ok(linuxEng);
  assert.equal(linuxEng.nodeId, 'node-linux');
  assert.equal(linuxEng.mentionTarget, 'agent:node-linux:linux-eng');
  assert.equal(linuxEng.nodeTag, 'LINUX');
});

test('multi-machine sessionless remote Friday appears in DM picker, DM list, and DM header with MAC/WIN/LINUX badges', async () => {
  const index = buildAgentAvatarIndex([
    { id: 'friday-mac', nodeId: 'local', nodeName: 'Dev MacBook', name: '星期五', isCoordinator: true, sessionId: null, avatarPokemonId: 493 },
    { id: 'friday-win', nodeId: 'node-win', nodeName: 'DESKTOP-WIN', name: '星期五', isCoordinator: true, sessionId: null, avatarPokemonId: 493 },
    { id: 'friday-linux', nodeId: 'node-linux', nodeName: 'gpu-linux-01', name: '星期五', isCoordinator: true, sessionId: null, avatarPokemonId: 493 },
  ]);

  const roster = groupSessionMembersByTask([], [], index);
  const owners = roster.dmCandidates.filter((c) => c.isOwner);
  assert.deepEqual(
    owners.map((c) => c.nodeId).sort(),
    ['local', 'node-linux', 'node-win'],
  );

  // DM list shows WIN badge on remote Win Friday DM row (active empty DM appears temporarily while selected).
  const winDmChannel = TEST_CHANNELS[2];
  render(
    <>
      <GroupChatChannelSidebar
        channels={[TEST_CHANNELS[0], winDmChannel]}
        activeChannelId={winDmChannel.id}
        members={PEER_MEMBERS}
        unassignedTasks={[]}
        nodes={PEER_NODES}
        agentAvatarIndex={index}
        onlineMemberCount={3}
        onSelectChannel={() => undefined}
        onStartDm={async () => null}
      />
      <GroupChatHeader
        activeChannel={winDmChannel}
        activeChannelId={winDmChannel.id}
        channelDisplay={resolveChannelDisplay(winDmChannel)}
        headerSubtitle="单聊"
        members={PEER_MEMBERS}
        nodes={PEER_NODES}
        agentAvatarIndex={index}
        busyChannelByMember={new Map()}
        agentParticipants={winDmChannel.participants.filter((p) => p.kind !== 'user')}
        isProjectGroup={false}
        isArchivedProjectGroup={false}
        isGroupChannel={false}
        isTransparentAgentDm={false}
        isActiveDmPinned={false}
        membersSidebarOpen={false}
        mobileChannelsOpen={false}
        connectionStatus="connected"
        projectGroupTarget={null}
        primaryDmTarget={null}
        dmPersonalContext={null}
        isDmPersonalDirActive={false}
        onToggleMobileChannels={() => undefined}
        onOpenProjectAvatarPicker={() => undefined}
        onRefreshMembersAndChannels={() => undefined}
        onToggleRepoDrawer={() => undefined}
        onOpenTaskFile={() => undefined}
        onToggleMembersSidebar={() => undefined}
        onToggleChannelPin={() => undefined}
        onOpenMessageTerminal={() => undefined}
      />
    </>,
  );

  // Remote Win DM lives in the flat channel list with a quiet subtle `WIN` text tag and header badge.
  assert.ok(screen.getByTestId(`chat-channel-item-${winDmChannel.id}`));
  assert.equal(screen.getByTestId(`chat-channel-node-badge-${winDmChannel.id}`).textContent, 'WIN');
  assert.equal(screen.getByTestId('chat-header-node-badge').textContent, 'WIN');

  // Open New DM picker -> all 3 nodes' Friday appear with MAC / WIN / LINUX badges.
  fireEvent.click(screen.getByTestId('chat-new-dm-button'));
  const dmPopover = screen.getByTestId('chat-new-dm-popover');
  assert.ok(within(dmPopover).getAllByText('MAC').length >= 1);
  assert.ok(within(dmPopover).getAllByText('WIN').length >= 1);
  assert.ok(within(dmPopover).getAllByText('LINUX').length >= 2);
  assert.equal(
    within(dmPopover).getByTestId('chat-dm-candidate-node-badge-agent:node-linux:friday-linux').textContent,
    'LINUX',
  );
});

test('GroupChatMessageCard renders structured mention badges above body without touching text and skips legacy bare names', () => {
  const structuredMessage: GroupMessage = {
    sortKey: '0000000008801:0000:msg-8801',
    msgUid: 'uid-8801',
    channelId: 'project:proj-ml-uuid',
    senderType: 'user',
    senderName: '老板',
    nodeId: 'local',
    nodeName: 'Dev MacBook',
    taskId: null,
    taskTitle: null,
    sessionId: null,
    provider: null,
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '请各位确认 @原文不做正则替换',
    artifacts: [],
    mentions: ['agent:node-win:friday-win', 'all', 'user:global', '历史裸名'],
    needsUserAttention: false,
    createdAt: '2026-12-09T00:10:00.000Z',
  };

  const legacyBareMessage: GroupMessage = {
    ...structuredMessage,
    sortKey: '0000000008802:0000:msg-8802',
    msgUid: 'uid-8802',
    senderType: 'member',
    senderName: 'Linux 工程',
    nodeId: 'node-linux',
    taskId: 'proj-ml',
    content: '@星期五 历史消息正文原样展示',
    mentions: ['星期五', 'task-management'],
  };

  const messageWithNamedUser: GroupMessage = {
    ...structuredMessage,
    sortKey: '0000000008803:0000:msg-8803',
    msgUid: 'uid-8803',
    senderType: 'owner',
    senderName: '星期五 · high',
    taskId: '_friday',
    content: '验收报告已就绪',
    mentions: ['user:global'],
  };

  render(
    <>
      <GroupChatMessageCard
        message={structuredMessage}
        mentionContext={{ members: PEER_MEMBERS, nodes: PEER_NODES }}
        onOpenArtifact={() => undefined}
      />
      <GroupChatMessageCard
        message={legacyBareMessage}
        mentionContext={{ members: PEER_MEMBERS, nodes: PEER_NODES }}
        onOpenArtifact={() => undefined}
      />
      <GroupChatMessageCard
        message={messageWithNamedUser}
        mentionContext={{
          members: PEER_MEMBERS,
          nodes: PEER_NODES,
          participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' }],
        }}
        onOpenArtifact={() => undefined}
      />
    </>,
  );

  // Structured message renders badges for valid IDs only (skips '历史裸名') and keeps raw body untouched.
  const strip = screen.getByTestId('group-message-mentions-uid-8801');
  assert.ok(within(strip).getByTestId('group-message-mention-badge-agent:node-win:friday-win').textContent?.includes('@星期五'));
  assert.ok(within(strip).getByTestId('group-message-mention-badge-agent:node-win:friday-win').textContent?.includes('WIN'));
  assert.equal(within(strip).getByTestId('group-message-mention-badge-all').textContent, '@所有人');
  assert.equal(within(strip).getByTestId('group-message-mention-badge-user:global').textContent, '@你');
  assert.equal(Boolean(within(strip).queryByText(/历史裸名/)), false);
  assert.ok(screen.getByText('请各位确认 @原文不做正则替换'));

  // When channel participants or userDisplayName provide the boss's nickname, `user:global` renders `@黄皮耗子`.
  const namedUserStrip = screen.getByTestId('group-message-mentions-uid-8803');
  assert.equal(within(namedUserStrip).getByTestId('group-message-mention-badge-user:global').textContent, '@黄皮耗子');

  // Legacy bare-name message renders NO mention strip at all (zero visual duplication).
  assert.equal(Boolean(screen.queryByTestId('group-message-mentions-uid-8802')), false);
  assert.ok(screen.getByText('@星期五 历史消息正文原样展示'));
});

test('GroupChatMessageCard resolves canonical remote peerId mentions alongside local mentions without cross-node hijacking', () => {
  const agentAvatarIndex = buildAgentAvatarIndex([
    {
      id: 'friday-mac',
      name: '星期五 · high',
      isCoordinator: true,
      nodeId: 'local',
      nodeName: 'Dev MacBook',
      sessionId: 'mac-friday-sess',
      avatarPokemonId: 493,
    },
    {
      id: 'task-20261202022435-c61a1c',
      name: 'Win 算法 4 号',
      isCoordinator: false,
      nodeId: 'node-win',
      nodeName: 'DESKTOP-WIN',
      avatarPokemonId: 383,
    },
  ]);

  const canonicalInlineMessage: GroupMessage = {
    sortKey: '0000000008804:0000:msg-8804',
    msgUid: 'uid-8804',
    channelId: 'global',
    senderType: 'member',
    senderName: 'Win 验收 1 号',
    nodeId: 'node-win',
    nodeName: 'DESKTOP-WIN',
    taskId: 'proj-win',
    taskTitle: 'Win 验收',
    sessionId: 'win-qa-sess',
    provider: 'codex',
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '请 @Win 算法 4 号 复核，顺便抄送 @星期五 · high',
    artifacts: [],
    mentions: ['agent:node-win:task-20261202022435-c61a1c', 'agent:local:friday-mac'],
    needsUserAttention: false,
    createdAt: '2026-12-10T03:50:00.000Z',
  };

  const canonicalStripMessage: GroupMessage = {
    ...canonicalInlineMessage,
    sortKey: '0000000008805:0000:msg-8805',
    msgUid: 'uid-8805',
    content: '验收已完成，请查收',
    mentions: ['agent:node-win:task-20261202022435-c61a1c'],
  };

  render(
    <>
      <GroupChatMessageCard
        message={canonicalInlineMessage}
        mentionContext={{
          members: PEER_MEMBERS,
          nodes: PEER_NODES,
          agentAvatarIndex,
        }}
        onOpenArtifact={() => undefined}
      />
      <GroupChatMessageCard
        message={canonicalStripMessage}
        mentionContext={{
          members: PEER_MEMBERS,
          nodes: PEER_NODES,
          agentAvatarIndex,
        }}
        onOpenArtifact={() => undefined}
      />
    </>,
  );

  // Canonical remote mention (`agent:node-win:task-...`) resolves to `@Win 算法 4 号 · WIN` inline inside the body.
  const remoteInlinePill = screen.getByTestId(
    'group-message-inline-mention-agent:node-win:task-20261202022435-c61a1c',
  );
  assert.ok(remoteInlinePill.textContent?.includes('@Win 算法 4 号'));
  assert.ok(remoteInlinePill.textContent?.includes('WIN'));
  assert.equal(remoteInlinePill.textContent?.includes('MAC'), false);
  assert.equal(remoteInlinePill.textContent?.includes('task-20261202022435-c61a1c'), false);

  // Local mention on the same remote message resolves to `@星期五 · high · MAC`.
  const localInlinePill = screen.getByTestId(
    'group-message-inline-mention-agent:local:friday-mac',
  );
  assert.ok(localInlinePill.textContent?.includes('@星期五 · high'));
  assert.ok(localInlinePill.textContent?.includes('MAC'));
  assert.equal(localInlinePill.textContent?.includes('WIN'), false);

  // Both mentions matched inline, so no redundant fallback top mention strip is rendered.
  assert.equal(Boolean(screen.queryByTestId('group-message-mentions-uid-8804')), false);

  // When the body does not include `@Win 算法 4 号`, fallback badge strip also shows `@Win 算法 4 号 · WIN`.
  const fallbackStrip = screen.getByTestId('group-message-mentions-uid-8805');
  const fallbackBadge = within(fallbackStrip).getByTestId(
    'group-message-mention-badge-agent:node-win:task-20261202022435-c61a1c',
  );
  assert.ok(fallbackBadge.textContent?.includes('@Win 算法 4 号'));
  assert.ok(fallbackBadge.textContent?.includes('WIN'));
  assert.equal(fallbackBadge.textContent?.includes('MAC'), false);
});
