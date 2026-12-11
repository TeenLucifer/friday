import assert from 'node:assert/strict';

import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import {
  buildAgentAvatarIndex,
  GroupChatChannelSidebar,
  GroupChatMembersSidebar,
  resolveChannelDisplay,
} from '@/modules/group-chat';
import type { GroupChannelSummary, GroupMemberNodeStatus } from '@/shared/types';

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [
      { id: 'local', displayName: 'MacBook Air', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online', platform: 'win32' },
    ],
    onlineNodes: [
      { id: 'local', displayName: 'MacBook Air', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online', platform: 'win32' },
    ],
    activeNodeId: 'local',
    setActiveNodeId: vi.fn(),
  }),
}));

afterEach(() => {
  cleanup();
});

const TEST_NODES: GroupMemberNodeStatus[] = [
  { nodeId: 'local', nodeName: 'MacBook Air', platform: 'darwin', reachable: true, isLocal: true },
  { nodeId: 'node-win', nodeName: 'Win工作机', platform: 'win32', reachable: true, isLocal: false },
];

test('GroupChatChannelSidebar hides empty unread DMs unless active, persists them after first message, and segments project groups vs 私聊 inside each node group', () => {
  window.localStorage.removeItem('friday.v3.chat.sidebarNodeExpanded');

  const agentIndex = buildAgentAvatarIndex([
    {
      id: 'friday-win',
      nodeId: 'node-win',
      name: '固拉多',
      role: '总控',
      avatarPokemonId: 383,
      sessionId: 'sess-win-friday',
    },
    {
      id: 'win-algo-2',
      nodeId: 'node-win',
      name: 'Win 算法 2 号',
      role: '算法工程师',
      avatarPokemonId: 445,
      sessionId: 'sess-win-algo-2',
    },
  ]);

  const mainGroup: GroupChannelSummary = {
    id: 'group',
    kind: 'group',
    title: '工作群',
    participants: [],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T05:00:00.000Z',
    lastMessageSortKey: '0000000000001:0000:msg-1',
    lastMessagePreview: '开工',
    lastMessageAt: '2026-12-10T05:00:00.000Z',
    lastSenderName: '黄皮耗子',
    unreadCount: 0,
  };

  const localProjectOnly: GroupChannelSummary = {
    id: 'project:local-proj-1',
    kind: 'group',
    title: '本地项目 · 项目群',
    projectNodeId: 'local',
    projectId: 'local-proj-1',
    projectStatus: 'in_progress',
    participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' }],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T05:10:00.000Z',
    lastMessageSortKey: '0000000000002:0000:msg-2',
    lastMessagePreview: '本地项目进展',
    lastMessageAt: '2026-12-10T05:10:00.000Z',
    lastSenderName: '黄皮耗子',
    unreadCount: 0,
  };

  const winProject: GroupChannelSummary = {
    id: 'project:win-proj-1',
    kind: 'group',
    title: 'Win 视觉模型 · 项目群',
    projectNodeId: 'node-win',
    projectId: 'win-proj-1',
    projectStatus: 'in_progress',
    participants: [{ key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' }],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T05:11:00.000Z',
    lastMessageSortKey: '0000000000003:0000:msg-3',
    lastMessagePreview: 'Win 项目进展',
    lastMessageAt: '2026-12-10T05:11:00.000Z',
    lastSenderName: '黄皮耗子',
    unreadCount: 0,
  };

  const emptyWinDm: GroupChannelSummary = {
    id: 'dm:agent:node-win:friday-win__user:global',
    kind: 'dm',
    title: '我 ↔ 星期五 · high',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'agent:node-win:friday-win',
        kind: 'owner',
        nodeId: 'node-win',
        nodeName: 'Win工作机',
        taskId: '_friday',
        label: '星期五 · high',
      },
    ],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T05:12:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };

  const activeWinDm: GroupChannelSummary = {
    id: 'dm:agent:node-win:win-algo-2__user:global',
    kind: 'dm',
    title: '我 ↔ 老算法名字',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'agent:node-win:win-algo-2',
        kind: 'task',
        nodeId: 'node-win',
        nodeName: 'Win工作机',
        taskId: 'win-proj-1',
        label: '老算法名字',
      },
    ],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T05:15:00.000Z',
    lastMessageSortKey: '0000000000010:0000:msg-10',
    lastMessagePreview: '训练精度已达标',
    lastMessageAt: '2026-12-10T05:15:00.000Z',
    lastSenderName: 'Win 算法 2 号',
    unreadCount: 0,
  };

  const channels = [mainGroup, localProjectOnly, winProject, emptyWinDm, activeWinDm];

  const { rerender } = render(
    <GroupChatChannelSidebar
      channels={channels}
      activeChannelId="group"
      members={[]}
      unassignedTasks={[]}
      nodes={TEST_NODES}
      agentAvatarIndex={agentIndex}
      onlineMemberCount={2}
      onSelectChannel={() => undefined}
      onStartDm={async () => null}
    />,
  );

  // 1. Local node has ONLY a project group -> NO redundant `私聊` section!
  const localGroup = screen.getByTestId('chat-node-group-local');
  assert.ok(within(localGroup).getByTestId('chat-node-projects-section-local'));
  assert.equal(within(localGroup).queryByTestId('chat-node-dms-section-local'), null);

  // 2. Win node shows project group above `私聊` section; empty unread DM (`固拉多`) is hidden while inactive,
  //    while non-empty DM (`Win 算法 2 号`) renders with authoritative latest name (stripping stale `我 ↔ 老算法名字`).
  const winGroup = screen.getByTestId('chat-node-group-node-win');
  assert.ok(within(winGroup).getByTestId('chat-node-projects-section-node-win'));
  assert.ok(within(winGroup).getByTestId('chat-node-dms-heading-node-win').textContent?.includes('私聊'));
  assert.equal(within(winGroup).queryByTestId(`chat-channel-item-${emptyWinDm.id}`), null);
  const algoRow = within(winGroup).getByTestId(`chat-channel-item-${activeWinDm.id}`);
  assert.ok(algoRow.textContent?.includes('Win 算法 2 号'));
  assert.equal(algoRow.textContent?.includes('我 ↔'), false);

  // 3. Opening the empty DM temporarily shows it inside `私聊` with latest authoritative name `固拉多`.
  rerender(
    <GroupChatChannelSidebar
      channels={channels}
      activeChannelId={emptyWinDm.id}
      members={[]}
      unassignedTasks={[]}
      nodes={TEST_NODES}
      agentAvatarIndex={agentIndex}
      onlineMemberCount={2}
      onSelectChannel={() => undefined}
      onStartDm={async () => null}
    />,
  );
  const tempGroudonRow = within(screen.getByTestId('chat-node-group-node-win')).getByTestId(
    `chat-channel-item-${emptyWinDm.id}`,
  );
  assert.ok(tempGroudonRow.textContent?.includes('固拉多'));
  assert.equal(tempGroudonRow.textContent?.includes('星期五 · high'), false);

  // 4. Switching away without sending hides the empty DM again.
  rerender(
    <GroupChatChannelSidebar
      channels={channels}
      activeChannelId="group"
      members={[]}
      unassignedTasks={[]}
      nodes={TEST_NODES}
      agentAvatarIndex={agentIndex}
      onlineMemberCount={2}
      onSelectChannel={() => undefined}
      onStartDm={async () => null}
    />,
  );
  assert.equal(screen.queryByTestId(`chat-channel-item-${emptyWinDm.id}`), null);

  // 5. After sending its first message, the DM stays permanently visible even when inactive.
  const sentWinDm: GroupChannelSummary = {
    ...emptyWinDm,
    lastMessageSortKey: '0000000000011:0000:msg-11',
    lastMessagePreview: '收到，立刻开工',
    lastMessageAt: '2026-12-10T05:20:00.000Z',
    lastSenderName: '固拉多',
  };
  rerender(
    <GroupChatChannelSidebar
      channels={[mainGroup, localProjectOnly, winProject, sentWinDm, activeWinDm]}
      activeChannelId="group"
      members={[]}
      unassignedTasks={[]}
      nodes={TEST_NODES}
      agentAvatarIndex={agentIndex}
      onlineMemberCount={2}
      onSelectChannel={() => undefined}
      onStartDm={async () => null}
    />,
  );
  assert.ok(screen.getByTestId(`chat-channel-item-${sentWinDm.id}`).textContent?.includes('固拉多'));

  // 6. Verify resolveChannelDisplay extracts authoritative agent name from `agent:<nodeId>:<agentId>` key even without `participant.agentId`.
  assert.equal(resolveChannelDisplay(emptyWinDm, agentIndex).title, '固拉多');
});

test('GroupChatMembersSidebar displays historical participants in read-only mode for archived project groups (including archived historical agents, zero write controls)', () => {
  const agentIndex = buildAgentAvatarIndex([
    {
      id: 'friday-high',
      nodeId: 'local',
      name: '阿尔宙斯',
      role: '总控',
      avatarPokemonId: 493,
      status: 'active',
    },
    {
      id: 'retired-eng',
      nodeId: 'local',
      name: '退休功臣',
      role: '开发工程师',
      avatarPokemonId: 143,
      status: 'archived',
    },
  ]);

  const archivedProjectChannel: GroupChannelSummary = {
    id: 'project:utopia-archived-uuid',
    kind: 'group',
    title: '退休乌托邦 · 项目群',
    projectNodeId: 'local',
    projectId: 'utopia',
    projectStatus: 'archived',
    participants: [
      { key: 'user:global', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
      {
        key: 'agent:local:friday-high',
        kind: 'owner',
        nodeId: 'local',
        nodeName: 'MacBook Air',
        taskId: '_friday',
        label: '阿尔宙斯',
        memberRole: 'pm',
      } as GroupChannelSummary['participants'][number],
      {
        key: 'agent:local:retired-eng',
        kind: 'task',
        nodeId: 'local',
        nodeName: 'MacBook Air',
        taskId: 'utopia',
        label: '退休功臣',
        memberRole: 'member',
      } as GroupChannelSummary['participants'][number],
    ],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    lastMessageSortKey: '0000000000099:0000:msg-99',
    lastMessagePreview: '项目圆满收官',
    lastMessageAt: '2026-12-09T00:00:00.000Z',
    lastSenderName: '阿尔宙斯',
    unreadCount: 0,
  };

  render(
    <GroupChatMembersSidebar
      activeChannel={archivedProjectChannel}
      members={[]}
      unassignedTasks={[]}
      nodes={TEST_NODES}
      agentAvatarIndex={agentIndex}
      isLoading={false}
      onStartDm={async () => null}
      onFocusTask={() => undefined}
    />,
  );

  const sidebar = screen.getByTestId('group-chat-members-sidebar');
  assert.equal(sidebar.getAttribute('data-members-scope'), 'project');
  assert.equal(sidebar.getAttribute('data-members-readonly'), 'true');
  assert.equal(within(sidebar).getByTestId('project-group-members-heading').textContent, '历史成员 (2)');
  assert.equal(within(sidebar).getByTestId('project-group-members-readonly-badge').textContent, '只读');

  // Both active coordinator AND archived historical engineer are visible!
  assert.ok(within(sidebar).getByText('阿尔宙斯'));
  assert.ok(within(sidebar).getByText('退休功臣'));

  // Zero write/action buttons inside the historical member list (pure read-only review).
  const listEl = within(sidebar).getByTestId('project-members-list');
  assert.equal(listEl.querySelectorAll('button').length, 0);
});
