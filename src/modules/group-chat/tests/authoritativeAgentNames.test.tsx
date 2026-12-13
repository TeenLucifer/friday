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
  resolveChannelDisplay,
  useGroupChat,
  useGroupChatDrafts,
} from '@/modules/group-chat';
import { resolveStructuredMentionBadges } from '@/modules/group-chat/structuredMentions';
import { setComposerText } from '@/modules/group-chat/tests/tiptapTestHelpers';
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupMessage,
  GroupUnassignedTaskRecord,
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
    getNodeTasksAndRepos: () => ({ tasks: [], availableRepos: [] }),
    workspaceActions: {
      openKanban: vi.fn(),
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
      syncSessionTabTitle: vi.fn(),
    },
  }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    activeNodeId: 'local',
    isLoading: false,
    isNodeOffline: () => false,
    nodes: [
      { id: 'local', name: '王锦涛的MacBook Air', platform: 'darwin', isLocal: true, status: 'online' },
      { id: 'node-win', name: 'DESKTOP-WIN', platform: 'win32', isLocal: false, status: 'online' },
      { id: 'node-linux', name: '小新 Linux', platform: 'linux', isLocal: false, status: 'online' },
    ],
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

const AUTHORITATIVE_AGENTS = [
  {
    id: 'friday-high',
    nodeId: 'local',
    nodeName: '王锦涛的MacBook Air',
    name: '星期五 · high',
    isCoordinator: true,
    sessionId: 'mac-friday-sess',
    avatarPokemonId: 493,
    primaryProjectId: '_friday',
  },
  {
    id: 'friday-win',
    nodeId: 'node-win',
    nodeName: 'DESKTOP-WIN',
    name: '固拉多',
    isCoordinator: true,
    sessionId: 'win-friday-sess',
    avatarPokemonId: 383,
    primaryProjectId: '_friday',
  },
  {
    id: 'friday-linux',
    nodeId: 'node-linux',
    nodeName: '小新 Linux',
    name: '骑拉帝纳',
    isCoordinator: true,
    sessionId: null,
    avatarPokemonId: 487,
    primaryProjectId: '_friday',
  },
  {
    id: 'eng-4-win',
    nodeId: 'node-win',
    nodeName: 'DESKTOP-WIN',
    name: '工程 4 号',
    isCoordinator: false,
    sessionId: 'win-eng4-sess',
    avatarPokemonId: 991,
    primaryProjectId: 'desktop-installer',
    primaryProjectTitle: '星期五桌面端安装包（Mac / Win 托盘版）',
  },
];

const NODES: GroupMemberNodeStatus[] = [
  { nodeId: 'local', nodeName: '王锦涛的MacBook Air', platform: 'darwin', reachable: true, isLocal: true },
  { nodeId: 'node-win', nodeName: 'DESKTOP-WIN', platform: 'win32', reachable: true, isLocal: false },
  { nodeId: 'node-linux', nodeName: '小新 Linux', platform: 'linux', reachable: true, isLocal: false },
];

const MEMBERS: GroupMemberRecord[] = [
  {
    memberId: 'local:_friday:mac-friday-sess',
    agentId: 'friday-high',
    mentionId: 'agent:local:friday-high',
    nodeId: 'local',
    nodeName: '王锦涛的MacBook Air',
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
    messageCount: 2,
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
    sessionLabel: '星期五',
    role: 'owner',
    mentionHandle: '@星期五',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 1,
  },
  {
    memberId: 'node-win:desktop-installer:win-eng4-sess',
    agentId: 'eng-4-win',
    mentionId: 'agent:node-win:eng-4-win',
    nodeId: 'node-win',
    nodeName: 'DESKTOP-WIN',
    taskId: 'desktop-installer',
    taskTitle: '星期五桌面端安装包（Mac / Win 托盘版）',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'win-eng4-sess',
    provider: 'codex',
    sessionLabel: '星期五桌面端安装包（Mac / Win 托盘版）',
    role: 'member',
    mentionHandle: '@工程 4 号',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 3,
  },
];

const UNASSIGNED_TASKS: GroupUnassignedTaskRecord[] = [
  {
    nodeId: 'node-linux',
    nodeName: '小新 Linux',
    taskId: '_friday',
    taskTitle: '星期五',
    taskStatus: 'in_progress',
    repos: [],
    role: 'owner',
    mentionHandle: '@星期五',
  },
];

const CHANNELS: GroupChannelSummary[] = [
  {
    id: 'group',
    kind: 'group',
    title: '工作群',
    participants: [],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  },
  {
    id: 'dm:agent:node-win:friday-win__user:global',
    kind: 'dm',
    title: '黄皮耗子 ↔ 星期五',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'agent:node-win:friday-win',
        kind: 'owner',
        nodeId: 'node-win',
        nodeName: 'DESKTOP-WIN',
        taskId: '_friday',
        taskTitle: '星期五',
        sessionId: 'win-friday-sess',
        sessionLabel: '星期五',
        label: '星期五',
        agentId: 'friday-win',
      } as GroupChannelSummary['participants'][number],
    ],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:05:00.000Z',
    lastMessageSortKey: '0000000000001:0000:msg-1',
    lastMessagePreview: '在的，请指示',
    lastMessageAt: '2026-12-10T00:05:00.000Z',
    lastSenderName: '星期五',
    unreadCount: 0,
  },
  {
    id: 'dm:agent:node-linux:friday-linux__user:global',
    kind: 'dm',
    title: '黄皮耗子 ↔ 星期五',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'agent:node-linux:friday-linux',
        kind: 'owner',
        nodeId: 'node-linux',
        nodeName: '小新 Linux',
        taskId: '_friday',
        taskTitle: '星期五',
        sessionId: null,
        sessionLabel: null,
        label: '星期五',
        agentId: 'friday-linux',
      } as GroupChannelSummary['participants'][number],
    ],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:04:00.000Z',
    lastMessageSortKey: '0000000000002:0000:msg-2',
    lastMessagePreview: '小新已就绪',
    lastMessageAt: '2026-12-10T00:04:00.000Z',
    lastSenderName: '星期五',
    unreadCount: 0,
  },
  {
    id: 'project:transparent-router-uuid',
    kind: 'group',
    title: '家庭透明旁路由搭建 · 项目群',
    projectId: 'transparent-router',
    projectNodeId: 'local',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'agent:node-win:eng-4-win',
        kind: 'task',
        nodeId: 'node-win',
        nodeName: 'DESKTOP-WIN',
        taskId: 'transparent-router',
        taskTitle: '家庭透明旁路由搭建',
        sessionId: 'win-eng4-sess',
        label: '工程 4 号',
        agentId: 'eng-4-win',
      } as GroupChannelSummary['participants'][number],
    ],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:06:00.000Z',
    lastMessageSortKey: '0000000000012:0000:msg-12',
    lastMessagePreview: '透明旁路由配置已校验通过',
    lastMessageAt: '2026-12-10T00:06:00.000Z',
    // Legacy task title stored in channel summary before agent-name unification:
    lastSenderName: '星期五桌面端安装包（Mac / Win 托盘版）',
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

  mockListChannels.mockResolvedValue(makeJsonResponse({ channels: CHANNELS, totalUnreadCount: 0 }));
  mockListMembers.mockResolvedValue(
    makeJsonResponse({
      members: MEMBERS,
      unassignedTasks: UNASSIGNED_TASKS,
      nodes: NODES,
      queriedAt: '2026-12-10T01:50:00.000Z',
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
  mockAuthenticatedFetch.mockResolvedValue(makeJsonResponse({ agents: AUTHORITATIVE_AGENTS }));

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

function FullChatWorkspaceHost() {
  const {
    channels,
    activeChannelId,
    members,
    unassignedTasks,
    memberNodes,
    agentAvatarIndex,
    selectChannel,
    startDmChannel,
    setPanelActive,
  } = useGroupChat();
  const { draftsByChannel } = useGroupChatDrafts();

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
        agentAvatarIndex={agentAvatarIndex}
        onlineMemberCount={members.filter((m) => m.alive).length}
        draftsByChannel={draftsByChannel}
        onSelectChannel={selectChannel}
        onStartDm={startDmChannel}
      />
      <GroupChatPanel isActive />
    </div>
  );
}

test('resolveChannelDisplay prioritizes authoritative agent.name and hydrated owner labels without wrapping 星期五 · prefix', () => {
  const index = buildAgentAvatarIndex(AUTHORITATIVE_AGENTS);

  // 1. With agentAvatarIndex: returns exact renamed coordinator names (`固拉多` / `骑拉帝纳`).
  const winDisplay = resolveChannelDisplay(CHANNELS[1], index);
  assert.equal(winDisplay.title, '固拉多');
  const linuxDisplay = resolveChannelDisplay(CHANNELS[2], index);
  assert.equal(linuxDisplay.title, '骑拉帝纳');

  // 2. Without agentAvatarIndex, when server already hydrated participant.label to custom owner name:
  const serverHydratedChannel: GroupChannelSummary = {
    ...CHANNELS[1],
    participants: [
      CHANNELS[1].participants[0],
      {
        ...CHANNELS[1].participants[1],
        label: '固拉多',
        sessionLabel: '固拉多',
      },
    ],
  };
  assert.equal(resolveChannelDisplay(serverHydratedChannel).title, '固拉多');

  // 3. Legacy fallback when participant has no custom name and only `sessionLabel: 'high'`:
  const legacyOwnerChannel: GroupChannelSummary = {
    ...CHANNELS[1],
    participants: [
      CHANNELS[1].participants[0],
      {
        key: 'session:local:_friday:s1',
        kind: 'owner',
        nodeId: 'local',
        taskId: '_friday',
        sessionId: 's1',
        label: '星期五',
        sessionLabel: 'high',
      },
    ],
  };
  assert.equal(resolveChannelDisplay(legacyOwnerChannel).title, '星期五 · high');
});

test('renamed coordinators (固拉多 / 骑拉帝纳) propagate cleanly across sidebar, DM picker, header, empty state, members sidebar, @ candidates, and bubble pills', async () => {
  render(
    <GroupChatProvider>
      <FullChatWorkspaceHost />
    </GroupChatProvider>,
  );

  // Wait for /api/agents?scope=all hydration to populate `固拉多` and `骑拉帝纳`.
  const winChannelRow = await screen.findByTestId('chat-channel-item-dm:agent:node-win:friday-win__user:global');
  const linuxChannelRow = await screen.findByTestId('chat-channel-item-dm:agent:node-linux:friday-linux__user:global');
  await waitFor(() => {
    assert.ok(winChannelRow.textContent?.includes('固拉多'));
    assert.ok(linuxChannelRow.textContent?.includes('骑拉帝纳'));
  });
  assert.equal(winChannelRow.textContent?.includes('星期五'), false);
  assert.equal(linuxChannelRow.textContent?.includes('星期五'), false);

  // Legacy project group lastSenderName ("星期五桌面端安装包（Mac / Win 托盘版）") maps cleanly to `工程 4 号`.
  const projectRow = screen.getByTestId('chat-channel-item-project:transparent-router-uuid');
  assert.ok(projectRow.textContent?.includes('工程 4 号: 透明旁路由配置已校验通过'));
  assert.equal(projectRow.textContent?.includes('星期五桌面端安装包'), false);

  // Right members sidebar (including sessionless remote `_friday` unassigned task on Linux) shows `固拉多` & `骑拉帝纳`.
  const membersAside = screen.getByTestId('group-chat-members-sidebar');
  await waitFor(() => {
    assert.ok(membersAside.textContent?.includes('固拉多'));
    assert.ok(membersAside.textContent?.includes('骑拉帝纳'));
  });
  assert.equal(membersAside.textContent?.includes('星期五 · 固拉多'), false);
  assert.equal(membersAside.textContent?.includes('星期五 · 骑拉帝纳'), false);

  // DM picker ("+ 发起单聊") shows `固拉多` and `骑拉帝纳` without `星期五 · ` prefix.
  fireEvent.click(screen.getByTestId('chat-new-dm-button'));
  const dmPopover = screen.getByTestId('chat-new-dm-popover');
  assert.ok(dmPopover.textContent?.includes('固拉多'));
  assert.ok(dmPopover.textContent?.includes('骑拉帝纳'));
  assert.equal(dmPopover.textContent?.includes('星期五 · 固拉多'), false);
  assert.equal(dmPopover.textContent?.includes('星期五 · 骑拉帝纳'), false);
  fireEvent.click(screen.getByRole('button', { name: '关闭单聊选择' }));

  // Live `@` mention popup in main group lists `固拉多` and `骑拉帝纳` directly (never `星期五-固拉多`).
  const editor = screen.getByLabelText('发送工作群消息');
  setComposerText(editor, '@');
  const mentionMenu = await screen.findByTestId('group-chat-mention-menu');
  assert.ok(mentionMenu.textContent?.includes('固拉多'));
  assert.ok(mentionMenu.textContent?.includes('骑拉帝纳'));
  assert.equal(mentionMenu.textContent?.includes('星期五-固拉多'), false);
  assert.equal(mentionMenu.textContent?.includes('星期五-骑拉帝纳'), false);
  assert.equal(mentionMenu.textContent?.includes('星期五 · 固拉多'), false);
  assert.equal(mentionMenu.textContent?.includes('星期五 · 骑拉帝纳'), false);

  // Switching to Win DM (`固拉多`): header, empty state, and composer placeholder all say `固拉多`.
  fireEvent.click(winChannelRow);
  await waitFor(() => {
    assert.equal(screen.getByTestId('chat-active-channel-title').textContent, '固拉多');
  });
  assert.ok(screen.getByText('与 固拉多 暂无消息'));
  assert.equal(screen.queryByText(/黄皮耗子 ↔ 星期五/), null);

  // Switching to Linux DM (`骑拉帝纳`): header and empty state say `骑拉帝纳`.
  fireEvent.click(linuxChannelRow);
  await waitFor(() => {
    assert.equal(screen.getByTestId('chat-active-channel-title').textContent, '骑拉帝纳');
  });
  assert.ok(screen.getByText('与 骑拉帝纳 暂无消息'));
});

test('buildMentionCandidates, resolveStructuredMentionBadges, and GroupChatMessageCard render 固拉多 / 骑拉帝纳 cleanly', () => {
  const index = buildAgentAvatarIndex(AUTHORITATIVE_AGENTS);

  const candidates = buildMentionCandidates({
    activeChannel: CHANNELS[0],
    members: MEMBERS,
    unassignedTasks: UNASSIGNED_TASKS,
    agentAvatarIndex: index,
    nodes: NODES,
  });
  const winCandidate = candidates.find((c) => c.nodeId === 'node-win' && c.isOwner);
  const linuxCandidate = candidates.find((c) => c.nodeId === 'node-linux' && c.isOwner);
  assert.equal(winCandidate?.displayName, '固拉多');
  assert.equal(linuxCandidate?.displayName, '骑拉帝纳');

  const badges = resolveStructuredMentionBadges(
    ['agent:node-win:friday-win', 'agent:node-linux:friday-linux'],
    { members: MEMBERS, nodes: NODES, agentAvatarIndex: index },
  );
  assert.equal(badges[0]?.displayName, '固拉多');
  assert.equal(badges[0]?.nodeTag, 'WIN');
  assert.equal(badges[1]?.displayName, '骑拉帝纳');
  assert.equal(badges[1]?.nodeTag, 'LINUX');

  const winOwnerMessage: GroupMessage = {
    sortKey: '0000000009901:0000:msg-9901',
    msgUid: 'uid-9901',
    channelId: 'group',
    senderType: 'owner',
    senderName: '星期五',
    nodeId: 'node-win',
    nodeName: 'DESKTOP-WIN',
    taskId: '_friday',
    taskTitle: '星期五',
    sessionId: 'win-friday-sess',
    provider: 'codex',
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '请 @骑拉帝纳 确认一下 Linux 节点状态',
    artifacts: [],
    mentions: ['agent:node-linux:friday-linux'],
    needsUserAttention: false,
    createdAt: '2026-12-10T01:52:00.000Z',
  };

  render(
    <GroupChatMessageCard
      message={winOwnerMessage}
      agentAvatarIndex={index}
      mentionContext={{ members: MEMBERS, nodes: NODES, agentAvatarIndex: index }}
      onOpenArtifact={() => undefined}
    />,
  );

  const card = screen.getByTestId('group-message-uid-9901');
  assert.ok(card.textContent?.includes('固拉多'));
  assert.equal(card.textContent?.includes('星期五'), false);
  const inlinePill = within(card).getByTestId('group-message-inline-mention-agent:node-linux:friday-linux');
  assert.ok(inlinePill.textContent?.includes('@骑拉帝纳'));
  assert.ok(inlinePill.textContent?.includes('LINUX'));
  assert.equal(Boolean(within(card).queryByTestId('group-message-mentions-uid-9901')), false);
});
