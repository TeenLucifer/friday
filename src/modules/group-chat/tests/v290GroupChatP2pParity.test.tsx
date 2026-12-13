import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import {
  buildAgentAvatarIndex,
  formatCompactNodeTag,
  GroupChatMembersSidebar,
  GroupChatMessageCard,
} from '@/modules/group-chat';
import type { GroupChannelSummary, GroupMemberNodeStatus, GroupMessage } from '@/shared/types';

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [
      { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-linux', displayName: '小新 Linux', isLocal: false, status: 'offline' },
    ],
    onlineNodes: [
      { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
    ],
    activeNodeId: 'local',
    setActiveNodeId: vi.fn(),
  }),
}));

afterEach(() => {
  cleanup();
});

test('GroupChatMembersSidebar disables terminal open on offline remote project members with clear hint and formats Linux node tags symmetrically', () => {
  assert.equal(formatCompactNodeTag('node-linux', '小新 Linux', []), 'Linux');
  assert.equal(formatCompactNodeTag('node-linux', 'ubuntu-gpu-01', []), 'Linux');
  assert.equal(formatCompactNodeTag('node-win', 'DESKTOP-ABC123', []), 'Win');
  assert.equal(formatCompactNodeTag('node-mac', 'MacBook Pro', []), 'Mac');

  const onOpenTerminal = vi.fn();
  const projectChannel: GroupChannelSummary = {
    id: 'project:local:p2p-audit',
    kind: 'group',
    title: '分布式对等 · 项目群',
    projectNodeId: 'local',
    projectId: 'p2p-audit',
    projectStatus: 'in_progress',
    participants: [
      {
        key: 'agent:local:mac-dev',
        kind: 'session',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'p2p-audit',
        sessionId: 'sess-mac',
        label: 'Mac 工程',
      },
      {
        key: 'agent:node-linux:linux-dev',
        kind: 'session',
        nodeId: 'node-linux',
        nodeName: '小新 Linux',
        taskId: 'p2p-audit',
        sessionId: 'sess-linux',
        label: 'Linux 工程',
      },
    ],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    lastMessageSortKey: null,
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };

  const memberNodes: GroupMemberNodeStatus[] = [
    { nodeId: 'local', nodeName: 'MacBook', reachable: true, isLocal: true, platform: 'darwin' },
    { nodeId: 'node-linux', nodeName: '小新 Linux', reachable: false, isLocal: false, platform: 'linux' },
  ];

  render(
    <GroupChatMembersSidebar
      activeChannel={projectChannel}
      members={[]}
      unassignedTasks={[]}
      nodes={memberNodes}
      isLoading={false}
      onStartDm={vi.fn(async () => null)}
      onOpenTerminal={onOpenTerminal}
      onFocusTask={vi.fn()}
    />,
  );

  const linuxRow = screen.getByTestId('chat-member-row-node-linux-p2p-audit-sess-linux');
  assert.equal(linuxRow.getAttribute('data-node-offline'), 'true');
  assert.ok(linuxRow.textContent?.includes('离线'));
  // Left-click still opens read-only agent profile, while right-click -> 打开终端 is disabled for offline remote node.
  fireEvent.contextMenu(linuxRow);
  const linuxTerminalMenuBtn = within(screen.getByTestId('chat-member-context-menu'))
    .getByText('打开终端')
    .closest('button') as HTMLButtonElement;
  assert.equal(linuxTerminalMenuBtn.disabled, true);
  fireEvent.click(linuxTerminalMenuBtn);
  assert.equal(onOpenTerminal.mock.calls.length, 0);

  // Online local member opens terminal cleanly via right-click -> 打开终端.
  const macRow = screen.getByTestId('chat-member-row-local-p2p-audit-sess-mac');
  assert.equal(macRow.getAttribute('data-node-offline'), 'false');
  fireEvent.contextMenu(macRow);
  fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByText('打开终端'));
  assert.equal(onOpenTerminal.mock.calls.length, 1);
});

test('GroupChatMessageCard keeps bubble headers minimal (clean sender names without noisy machine/node badges)', () => {
  const index = buildAgentAvatarIndex([
    { id: 'agent-linux', nodeId: 'node-linux', name: '骑拉帝纳', isCoordinator: true, avatarPokemonId: 487 },
    { id: 'agent-mac', nodeId: 'node-mac-remote', name: '阿尔宙斯', isCoordinator: true, avatarPokemonId: 493 },
    { id: 'agent-win', nodeId: 'node-win-remote', name: '固拉多', isCoordinator: true, avatarPokemonId: 383 },
  ]);

  const makeMsg = (id: number, nodeId: string, nodeName: string, agentId: string, senderName: string): GroupMessage => ({
    sortKey: `${String(id).padStart(13, '0')}:0000:msg-${id}`,
    msgUid: `msg-${id}`,
    channelId: 'group',
    senderType: 'member',
    senderName,
    nodeId,
    nodeName,
    taskId: '_friday',
    taskTitle: '星期五',
    agentId,
    sessionId: null,
    provider: 'claude',
    kind: 'chat',
    background: null,
    conclusion: null,
    content: `hello from ${senderName}`,
    artifacts: [],
    attachments: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: '2026-12-10T12:00:00.000Z',
  });

  render(
    <div>
      <GroupChatMessageCard
        message={makeMsg(1, 'node-linux', '小新 Linux', 'agent-linux', '骑拉帝纳')}
        agentAvatarIndex={index}
        onOpenArtifact={vi.fn()}
      />
      <GroupChatMessageCard
        message={makeMsg(2, 'node-mac-remote', 'MacBook Air', 'agent-mac', '阿尔宙斯')}
        agentAvatarIndex={index}
        onOpenArtifact={vi.fn()}
      />
      <GroupChatMessageCard
        message={makeMsg(3, 'node-win-remote', 'DESKTOP-WIN99', 'agent-win', '固拉多')}
        agentAvatarIndex={index}
        onOpenArtifact={vi.fn()}
      />
    </div>,
  );

  assert.ok(screen.getByText('骑拉帝纳'));
  assert.ok(screen.getByText('阿尔宙斯'));
  assert.ok(screen.getByText('固拉多'));
  assert.equal(screen.queryByText(/·\s*Linux/), null);
  assert.equal(screen.queryByText(/·\s*Mac/), null);
  assert.equal(screen.queryByText(/·\s*Win/), null);
});
