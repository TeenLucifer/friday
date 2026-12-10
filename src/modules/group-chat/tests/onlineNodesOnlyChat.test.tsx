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
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupUnassignedTaskRecord,
} from '@/shared/types';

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
  useNodes: () => ({
    nodes: mockWorkbenchNodes,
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
    lastMessageId: 0,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  },
  {
    id: 'dm:agent:node-win:friday-win__user:local',
    kind: 'dm',
    title: '固拉多',
    participants: [
      { key: 'user:local', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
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
    lastMessageId: 10,
    lastMessagePreview: 'Win 节点已连线',
    lastMessageAt: '2026-12-10T00:02:00.000Z',
    lastSenderName: '固拉多',
    unreadCount: 0,
  },
  {
    id: 'dm:agent:node-linux:friday-linux__user:local',
    kind: 'dm',
    title: '骑拉帝纳',
    participants: [
      { key: 'user:local', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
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
    lastMessageId: 11,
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
      { key: 'user:local', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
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
    lastMessageId: 0,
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
      cursor: { readerId: 'user:local', channelId: params?.channelId || 'group', lastMessageId: 0, updatedAt: '' },
      unreadCount: 0,
      totalUnreadCount: 0,
    }),
  );
  mockMarkRead.mockImplementation(async () =>
    makeJsonResponse({ channelId: 'group', readerId: 'user:local', lastMessageId: 0, unreadCount: 0, totalUnreadCount: 0 }),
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

test('offline remote node (小新 Linux) is hidden across chat sidebar, DM picker, members sidebar, and main group @ mentions with no 暂未连通 banner, and reappears immediately when online', async () => {
  const firstRender = render(
    <GroupChatProvider>
      <OnlineChatWorkspaceHost />
    </GroupChatProvider>,
  );

  // Wait for hydration: local + online Win appear, main group stays pinned at top.
  assert.ok(await screen.findByTestId('chat-channel-item-group'));
  assert.ok(await screen.findByTestId('chat-node-group-local'));
  assert.ok(await screen.findByTestId('chat-node-group-node-win'));

  // 1. Offline Linux node is hidden in left channel sidebar.
  assert.equal(screen.queryByTestId('chat-node-group-node-linux'), null);
  assert.equal(screen.queryByTestId('chat-channel-item-dm:agent:node-linux:friday-linux__user:local'), null);

  // 2. Offline Linux node is hidden in right members sidebar AND bottom-right `暂未连通` banner is completely removed.
  const membersAside = screen.getByTestId('group-chat-members-sidebar');
  assert.ok(within(membersAside).getByTestId('chat-members-node-group-local'));
  assert.ok(within(membersAside).getByTestId('chat-members-node-group-node-win'));
  assert.equal(within(membersAside).queryByTestId('chat-members-node-group-node-linux'), null);
  assert.equal(screen.queryByText(/暂未连通/), null);

  // 3. Offline Linux candidates are hidden in `+ 发起单聊` popover.
  fireEvent.click(screen.getByTestId('chat-new-dm-button'));
  const dmPopover = screen.getByTestId('chat-new-dm-popover');
  assert.ok(dmPopover.textContent?.includes('固拉多'));
  assert.equal(dmPopover.textContent?.includes('骑拉帝纳'), false);
  assert.equal(dmPopover.textContent?.includes('Linux 工程'), false);
  fireEvent.click(screen.getByRole('button', { name: '关闭单聊选择' }));

  // 4. Offline Linux candidates are hidden in main group `@` autocomplete popup.
  const editor = screen.getByLabelText('发送工作群消息');
  setComposerText(editor, '@');
  const mentionMenu = await screen.findByTestId('group-chat-mention-menu');
  assert.ok(mentionMenu.textContent?.includes('固拉多'));
  assert.equal(mentionMenu.textContent?.includes('骑拉帝纳'), false);
  assert.equal(mentionMenu.textContent?.includes('Linux 工程'), false);

  firstRender.unmount();

  // 5. Node comes back online -> immediately reappears across sidebar, DM picker, members sidebar, and main group `@` menu!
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
  assert.ok(await screen.findByTestId('chat-channel-item-dm:agent:node-linux:friday-linux__user:local'));
  assert.ok(
    await within(screen.getByTestId('group-chat-members-sidebar')).findByTestId('chat-members-node-group-node-linux'),
  );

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

test('buildMentionCandidates excludes offline remote nodes in main group while preserving explicit participants in project groups and defaulting visible when nodes omitted', () => {
  const index = buildAgentAvatarIndex(AGENTS);
  const { memberNodes: offlineMemberNodes } = makeNodes(false);

  // Main group filters out offline Linux node.
  const mainCandidates = buildMentionCandidates({
    activeChannel: CHANNELS[0],
    members: MEMBERS,
    unassignedTasks: UNASSIGNED,
    agentAvatarIndex: index,
    nodes: offlineMemberNodes,
  });
  assert.ok(mainCandidates.some((c) => c.nodeId === 'node-win'));
  assert.equal(mainCandidates.some((c) => c.nodeId === 'node-linux'), false);

  // Project group keeps explicitly bound participants even when their node is currently offline.
  const projectCandidates = buildMentionCandidates({
    activeChannel: CHANNELS[3],
    members: MEMBERS,
    unassignedTasks: UNASSIGNED,
    agentAvatarIndex: index,
    nodes: offlineMemberNodes,
  });
  assert.ok(projectCandidates.some((c) => c.mentionTarget === 'all'));
  assert.ok(projectCandidates.some((c) => c.nodeId === 'node-linux' && c.displayName === 'Linux 工程'));

  // Standalone call with empty/omitted nodes keeps remote members visible (no false hiding in isolated tests).
  const standaloneCandidates = buildMentionCandidates({
    activeChannel: CHANNELS[0],
    members: MEMBERS,
    unassignedTasks: UNASSIGNED,
    agentAvatarIndex: index,
  });
  assert.ok(standaloneCandidates.some((c) => c.nodeId === 'node-linux'));
});

test('GroupChatMembersSidebar never renders 暂未连通 strip and helper merges workbench + member node reachability accurately', () => {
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
  assert.equal(screen.queryByTestId('chat-members-node-group-node-linux'), null);
  assert.equal(screen.queryByText(/暂未连通/), null);
});
