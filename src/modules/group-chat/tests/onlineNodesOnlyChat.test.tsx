import assert from 'node:assert/strict';

import { useEffect } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import {
  buildAgentAvatarIndex,
  buildMentionCandidates,
  GroupChatChannelSidebar,
  GroupChatMembersSidebar,
  GroupChatPanel,
  GroupChatProvider,
  useGroupChat,
  useGroupChatDrafts,
} from '@/modules/group-chat';
import {
  buildOfflineRemoteNodeIdSet,
  mergeChatNodeStatuses,
} from '@/modules/group-chat/structuredMentions';
import { setComposerText } from '@/modules/group-chat/tests/tiptapTestHelpers';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupUnassignedTaskRecord,
} from '@/shared/types';

const TEST_SELF_PEER_ID = 'local';

const mockListChannels = vi.fn();
const mockEnsureDmChannel = vi.fn();
const mockListMembers = vi.fn();
const mockListMessages = vi.fn();
const mockSendMessage = vi.fn();
const mockMarkRead = vi.fn();
const mockAuthenticatedFetch = vi.fn();

type MockWorkbenchNode = {
  id: string;
  name: string;
  displayName?: string;
  platform: 'darwin' | 'win32' | 'linux';
  isLocal: boolean;
  status: 'online' | 'offline';
};

let mockWorkbenchNodes: MockWorkbenchNode[] = [];

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    token: 'test-token',
    user: { id: 1, username: 'tester' },
  }),
}));

vi.mock('@/modules/nodes', () => ({
  isNodeOnline: (node: { isLocal?: boolean; status?: string }) => Boolean(node?.isLocal || node?.status === 'online'),
  useNodes: () => ({
    selfPeerId: TEST_SELF_PEER_ID,
    nodes: mockWorkbenchNodes,
    onlineNodes: mockWorkbenchNodes.filter((n) => n.isLocal || n.status === 'online'),
    activeNodeId: TEST_SELF_PEER_ID,
    isLocalNodeId: (nodeId?: string | null) => !nodeId || nodeId === TEST_SELF_PEER_ID,
    isNodeOffline: (nodeId?: string | null) => {
      if (!nodeId || nodeId === TEST_SELF_PEER_ID) return false;
      const matched = mockWorkbenchNodes.find((n) => n.id === nodeId);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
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

const AGENTS = [
  {
    id: 'friday-mac',
    nodeId: 'local',
    nodeName: '王锦涛的MacBook Air',
    name: '星期五 · high',
    role: '总控',
    sessionId: 'mac-sess',
    avatarPokemonId: 493,
    primaryProjectId: '_friday',
  },
  {
    id: 'friday-win',
    nodeId: 'node-win',
    nodeName: 'DESKTOP-WIN',
    name: '固拉多',
    role: '总控',
    sessionId: 'win-sess',
    avatarPokemonId: 383,
    primaryProjectId: '_friday',
  },
  {
    id: 'friday-linux',
    nodeId: 'node-linux',
    nodeName: '小新 Linux',
    name: '骑拉帝纳',
    role: '总控',
    sessionId: 'linux-sess',
    avatarPokemonId: 487,
    primaryProjectId: '_friday',
  },
  {
    id: 'linux-eng',
    nodeId: 'node-linux',
    nodeName: '小新 Linux',
    name: 'Linux 工程',
    role: '开发',
    sessionId: 'linux-eng-sess',
    avatarPokemonId: 150,
    primaryProjectId: 'proj-linux',
  },
];

const MEMBERS: GroupMemberRecord[] = [
  {
    memberId: 'local:_friday:mac-sess',
    agentId: 'friday-mac',
    mentionId: 'agent:local:friday-mac',
    nodeId: 'local',
    nodeName: '王锦涛的MacBook Air',
    taskId: '_friday',
    taskTitle: '星期五',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'mac-sess',
    provider: 'agy',
    sessionLabel: '星期五 · high',
    role: 'owner',
    mentionHandle: '@星期五 · high',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 3,
  },
  {
    memberId: 'node-win:_friday:win-sess',
    agentId: 'friday-win',
    mentionId: 'agent:node-win:friday-win',
    nodeId: 'node-win',
    nodeName: 'DESKTOP-WIN',
    taskId: '_friday',
    taskTitle: '星期五',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'win-sess',
    provider: 'codex',
    sessionLabel: '固拉多',
    role: 'owner',
    mentionHandle: '@固拉多',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 2,
  },
  {
    memberId: 'node-linux:_friday:linux-sess',
    agentId: 'friday-linux',
    mentionId: 'agent:node-linux:friday-linux',
    nodeId: 'node-linux',
    nodeName: '小新 Linux',
    taskId: '_friday',
    taskTitle: '星期五',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'linux-sess',
    provider: 'claude',
    sessionLabel: '骑拉帝纳',
    role: 'owner',
    mentionHandle: '@骑拉帝纳',
    alive: false,
    busy: false,
    state: 'exited',
    lastMessageAt: null,
    messageCount: 1,
  },
  {
    memberId: 'node-linux:proj-linux:linux-eng-sess',
    agentId: 'linux-eng',
    mentionId: 'agent:node-linux:linux-eng',
    nodeId: 'node-linux',
    nodeName: '小新 Linux',
    taskId: 'proj-linux',
    taskTitle: 'Linux 训练',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'linux-eng-sess',
    provider: 'claude',
    sessionLabel: 'Linux 工程',
    role: 'member',
    mentionHandle: '@Linux 工程',
    alive: false,
    busy: false,
    state: 'exited',
    lastMessageAt: null,
    messageCount: 1,
  },
];

const UNASSIGNED: GroupUnassignedTaskRecord[] = [
  {
    nodeId: 'node-linux',
    nodeName: '小新 Linux',
    taskId: '_friday',
    taskTitle: '星期五',
    taskStatus: 'in_progress',
    repos: [],
    role: 'owner',
    mentionHandle: '@骑拉帝纳',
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
    title: '固拉多',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'agent:node-win:friday-win',
        kind: 'owner',
        nodeId: 'node-win',
        nodeName: 'DESKTOP-WIN',
        taskId: '_friday',
        taskTitle: '星期五',
        sessionId: 'win-sess',
        sessionLabel: '固拉多',
        label: '固拉多',
        agentId: 'friday-win',
      } as GroupChannelSummary['participants'][number],
    ],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:02:00.000Z',
    lastMessageSortKey: '0000000000010:0000:msg-10',
    lastMessagePreview: 'Win 节点已连线',
    lastMessageAt: '2026-12-10T00:02:00.000Z',
    lastSenderName: '固拉多',
    unreadCount: 0,
  },
  {
    id: 'dm:agent:node-linux:friday-linux__user:global',
    kind: 'dm',
    title: '骑拉帝纳',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'agent:node-linux:friday-linux',
        kind: 'owner',
        nodeId: 'node-linux',
        nodeName: '小新 Linux',
        taskId: '_friday',
        taskTitle: '星期五',
        sessionId: 'linux-sess',
        sessionLabel: '骑拉帝纳',
        label: '骑拉帝纳',
        agentId: 'friday-linux',
      } as GroupChannelSummary['participants'][number],
    ],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:01:00.000Z',
    lastMessageSortKey: '0000000000011:0000:msg-11',
    lastMessagePreview: '小新在线待命',
    lastMessageAt: '2026-12-10T00:01:00.000Z',
    lastSenderName: '骑拉帝纳',
    unreadCount: 0,
  },
  {
    id: 'project:cross-node-uuid',
    kind: 'group',
    title: '跨机项目 · 项目群',
    projectId: 'proj-cross',
    projectNodeId: 'local',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'agent:local:friday-mac',
        kind: 'owner',
        nodeId: 'local',
        nodeName: '王锦涛的MacBook Air',
        taskId: '_friday',
        taskTitle: '星期五',
        sessionId: 'mac-sess',
        label: '星期五 · high',
        agentId: 'friday-mac',
      } as GroupChannelSummary['participants'][number],
      {
        key: 'agent:node-linux:linux-eng',
        kind: 'task',
        nodeId: 'node-linux',
        nodeName: '小新 Linux',
        taskId: 'proj-linux',
        taskTitle: 'Linux 训练',
        sessionId: 'linux-eng-sess',
        label: 'Linux 工程',
        agentId: 'linux-eng',
      } as GroupChannelSummary['participants'][number],
    ],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:03:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  },
];

function makeNodes(linuxOnline: boolean): {
  workbench: MockWorkbenchNode[];
  memberNodes: GroupMemberNodeStatus[];
} {
  return {
    workbench: [
      { id: 'local', name: '王锦涛的MacBook Air', platform: 'darwin', isLocal: true, status: 'online' },
      { id: 'node-win', name: 'DESKTOP-WIN', platform: 'win32', isLocal: false, status: 'online' },
      { id: 'node-linux', name: '小新 Linux', platform: 'linux', isLocal: false, status: linuxOnline ? 'online' : 'offline' },
    ],
    memberNodes: [
      { nodeId: 'local', nodeName: '王锦涛的MacBook Air', platform: 'darwin', reachable: true, isLocal: true },
      { nodeId: 'node-win', nodeName: 'DESKTOP-WIN', platform: 'win32', reachable: true, isLocal: false },
      { nodeId: 'node-linux', nodeName: '小新 Linux', platform: 'linux', reachable: linuxOnline, isLocal: false },
    ],
  };
}

beforeEach(() => {
  window.localStorage.clear();
  setCurrentSelfPeerId(TEST_SELF_PEER_ID);
  mockListChannels.mockReset();
  mockEnsureDmChannel.mockReset();
  mockListMembers.mockReset();
  mockListMessages.mockReset();
  mockSendMessage.mockReset();
  mockMarkRead.mockReset();
  mockAuthenticatedFetch.mockReset();

  const initial = makeNodes(false);
  mockWorkbenchNodes = initial.workbench;

  mockListChannels.mockImplementation(async () =>
    makeJsonResponse({ channels: CHANNELS, totalUnreadCount: 0 }),
  );
  mockListMembers.mockImplementation(async () =>
    makeJsonResponse({
      members: MEMBERS,
      unassignedTasks: UNASSIGNED,
      nodes: initial.memberNodes,
      queriedAt: '2026-12-10T11:25:00.000Z',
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
  mockMarkRead.mockImplementation(async () =>
    makeJsonResponse({ channelId: 'group', readerId: 'user:global', lastMessageSortKey: null, unreadCount: 0, totalUnreadCount: 0 }),
  );
  mockAuthenticatedFetch.mockImplementation(async () => makeJsonResponse({ agents: AGENTS }));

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
  window.localStorage.clear();
  setCurrentSelfPeerId('');
  vi.unstubAllGlobals();
});

function OnlineChatWorkspaceHost() {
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

test('v3 paired-offline visibility: offline remote node (小新 Linux) stays visible with offline badges across sidebar, members, and @ mentions, while hiding from new-DM picker until back online', async () => {
  const firstRender = render(
    <GroupChatProvider>
      <OnlineChatWorkspaceHost />
    </GroupChatProvider>,
  );

  // Wait for hydration: local + online Win + paired offline Linux all appear, main group stays pinned at top.
  assert.ok(await screen.findByTestId('chat-channel-item-group'));
  assert.ok(await screen.findByTestId('chat-node-group-local'));
  assert.ok(await screen.findByTestId('chat-node-group-node-win'));

  // 1. Paired offline Linux node stays visible in left channel sidebar with explicit "离线" badges (readable offline mirror).
  assert.ok(await screen.findByTestId('chat-node-group-node-linux'));
  assert.equal(screen.getByTestId('chat-node-offline-badge-node-linux').textContent?.trim(), '离线');
  const linuxDmItem = screen.getByTestId('chat-channel-item-dm:agent:node-linux:friday-linux__user:global');
  assert.equal(linuxDmItem.getAttribute('data-owner-offline'), 'true');
  assert.equal(
    screen.getByTestId('chat-channel-offline-badge-dm:agent:node-linux:friday-linux__user:global').textContent?.trim(),
    '离线',
  );

  // 2. Paired offline Linux node stays visible in right members sidebar marked offline, with zero legacy `暂未连通` banner.
  const membersAside = screen.getByTestId('group-chat-members-sidebar');
  assert.ok(within(membersAside).getByTestId('chat-members-node-group-local'));
  assert.ok(within(membersAside).getByTestId('chat-members-node-group-node-win'));
  const linuxMembersGroup = within(membersAside).getByTestId('chat-members-node-group-node-linux');
  assert.equal(linuxMembersGroup.getAttribute('data-node-offline'), 'true');
  assert.equal(within(membersAside).getByTestId('chat-members-node-offline-node-linux').textContent?.trim(), '离线');
  assert.equal(Boolean(screen.queryByText(/暂未连通/)), false);

  // 3. Offline Linux candidates are omitted from `+ 发起单聊` popover (cannot initiate new live DM while peer is offline).
  fireEvent.click(screen.getByTestId('chat-new-dm-button'));
  const dmPopover = screen.getByTestId('chat-new-dm-popover');
  assert.ok(dmPopover.textContent?.includes('固拉多'));
  assert.equal(dmPopover.textContent?.includes('骑拉帝纳'), false);
  assert.equal(dmPopover.textContent?.includes('Linux 工程'), false);
  fireEvent.click(screen.getByRole('button', { name: '关闭单聊选择' }));

  // 4. Main group `@` autocomplete retains offline Linux candidates clearly marked offline.
  const editor = screen.getByLabelText('发送工作群消息');
  setComposerText(editor, '@');
  const mentionMenu = await screen.findByTestId('group-chat-mention-menu');
  assert.ok(mentionMenu.textContent?.includes('固拉多'));
  assert.ok(mentionMenu.textContent?.includes('骑拉帝纳'));

  firstRender.unmount();

  // 5. Node comes back online -> offline badges clear immediately and Linux reappears in `+ 发起单聊` popover!
  const online = makeNodes(true);
  mockWorkbenchNodes = online.workbench;
  mockListMembers.mockImplementation(async () =>
    makeJsonResponse({
      members: MEMBERS,
      unassignedTasks: UNASSIGNED,
      nodes: online.memberNodes,
      queriedAt: '2026-12-10T11:30:00.000Z',
    }),
  );

  render(
    <GroupChatProvider>
      <OnlineChatWorkspaceHost />
    </GroupChatProvider>,
  );

  assert.ok(await screen.findByTestId('chat-node-group-node-linux'));
  await waitFor(() => {
    assert.equal(Boolean(screen.queryByTestId('chat-node-offline-badge-node-linux')), false);
  });
  assert.ok(await screen.findByTestId('chat-channel-item-dm:agent:node-linux:friday-linux__user:global'));
  const onlineMembersGroup = await within(screen.getByTestId('group-chat-members-sidebar')).findByTestId(
    'chat-members-node-group-node-linux',
  );
  assert.equal(onlineMembersGroup.getAttribute('data-node-offline'), 'false');

  fireEvent.click(screen.getByTestId('chat-new-dm-button'));
  const onlinePopover = screen.getByTestId('chat-new-dm-popover');
  assert.ok(onlinePopover.textContent?.includes('骑拉帝纳'));
  assert.ok(onlinePopover.textContent?.includes('Linux 工程'));
  fireEvent.click(screen.getByRole('button', { name: '关闭单聊选择' }));

  const onlineEditor = screen.getByLabelText('发送工作群消息');
  setComposerText(onlineEditor, '@');
  const onlineMenu = await screen.findByTestId('group-chat-mention-menu');
  assert.ok(onlineMenu.textContent?.includes('骑拉帝纳'));
  assert.ok(onlineMenu.textContent?.includes('Linux 工程'));
});

test('buildMentionCandidates retains offline remote nodes with isNodeOffline=true and disabled=true in both main group and project groups', () => {
  const index = buildAgentAvatarIndex(AGENTS);
  const { memberNodes: offlineMemberNodes } = makeNodes(false);

  // Main group keeps offline Linux node visible and marks it offline & disabled.
  const mainCandidates = buildMentionCandidates({
    activeChannel: CHANNELS[0],
    members: MEMBERS,
    unassignedTasks: UNASSIGNED,
    agentAvatarIndex: index,
    nodes: offlineMemberNodes,
  });
  const winMain = mainCandidates.find((c) => c.nodeId === 'node-win');
  const linuxMain = mainCandidates.find((c) => c.nodeId === 'node-linux');
  assert.ok(winMain);
  assert.equal(Boolean(winMain?.isNodeOffline), false);
  assert.equal(Boolean(winMain?.disabled), false);
  assert.ok(linuxMain);
  assert.equal(linuxMain?.isNodeOffline, true);
  assert.equal(linuxMain?.disabled, true);

  // Project group also keeps offline remote participants marked isNodeOffline=true & disabled=true.
  const projectCandidates = buildMentionCandidates({
    activeChannel: CHANNELS[3],
    members: MEMBERS,
    unassignedTasks: UNASSIGNED,
    agentAvatarIndex: index,
    nodes: offlineMemberNodes,
  });
  assert.ok(projectCandidates.some((c) => c.mentionTarget === 'all'));
  const linuxProject = projectCandidates.find((c) => c.nodeId === 'node-linux');
  assert.ok(linuxProject);
  assert.equal(linuxProject?.isNodeOffline, true);
  assert.equal(linuxProject?.disabled, true);

  // Standalone call with empty/omitted nodes keeps remote members visible without false offline flag.
  const standaloneCandidates = buildMentionCandidates({
    activeChannel: CHANNELS[0],
    members: MEMBERS,
    unassignedTasks: UNASSIGNED,
    agentAvatarIndex: index,
  });
  const linuxStandalone = standaloneCandidates.find((c) => c.nodeId === 'node-linux');
  assert.ok(linuxStandalone);
  assert.equal(Boolean(linuxStandalone?.isNodeOffline), false);
  assert.equal(Boolean(linuxStandalone?.disabled), false);
});

test('GroupChatMembersSidebar keeps offline paired nodes visible with offline badge, omits 暂未连通 strip, and helper merges reachability accurately', () => {
  const merged = mergeChatNodeStatuses(
    [
      { nodeId: 'local', nodeName: 'Mac', reachable: true, isLocal: true },
      { nodeId: 'node-win', nodeName: 'Win', reachable: true, isLocal: false },
    ],
    [
      { id: 'local', name: 'Mac', isLocal: true, status: 'online' },
      { id: 'node-win', name: 'Win', isLocal: false, status: 'offline' },
      { id: 'node-linux', name: '小新 Linux', isLocal: false, status: 'offline' },
    ],
  );
  const offlineSet = buildOfflineRemoteNodeIdSet(merged);
  assert.equal(offlineSet.has('local'), false);
  assert.equal(offlineSet.has('node-win'), true);
  assert.equal(offlineSet.has('node-linux'), true);

  render(
    <GroupChatMembersSidebar
      activeChannel={CHANNELS[0]}
      members={MEMBERS}
      unassignedTasks={UNASSIGNED}
      nodes={makeNodes(false).memberNodes}
      isLoading={false}
      onStartDm={async () => null}
      onFocusTask={() => undefined}
    />,
  );

  assert.ok(screen.getByTestId('chat-members-node-group-local'));
  assert.ok(screen.getByTestId('chat-members-node-group-node-win'));
  const linuxGroup = screen.getByTestId('chat-members-node-group-node-linux');
  assert.equal(linuxGroup.getAttribute('data-node-offline'), 'true');
  assert.equal(screen.getByTestId('chat-members-node-offline-node-linux').textContent?.trim(), '离线');
  assert.equal(Boolean(screen.queryByText(/暂未连通/)), false);
});
