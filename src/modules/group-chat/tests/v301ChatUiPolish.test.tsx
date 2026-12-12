import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

import { EMPTY_AGENT_AVATAR_INDEX } from '@/modules/group-chat/agentAvatarIndex';
import { GroupChannelAvatar, ProjectAvatar } from '@/modules/group-chat/GroupChatAvatar';
import { GroupChatChannelSidebar } from '@/modules/group-chat/GroupChatChannelSidebar';
import { GroupChatComposerNameplate } from '@/modules/group-chat/GroupChatComposer';
import { GroupChatHeader } from '@/modules/group-chat/GroupChatHeader';
import { GroupChatMembersSidebar } from '@/modules/group-chat/GroupChatMembersSidebar';
import { GroupChatMentionMenu, type MentionCandidate } from '@/modules/group-chat/GroupChatMentionMenu';
import { GroupChatMessageCard } from '@/modules/group-chat/GroupChatMessageCard';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupMessage,
  WorkbenchNodeInfo,
} from '@/shared/types';

let mockWorkbenchNodes: WorkbenchNodeInfo[] = [];

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'peer-mac',
    nodes: mockWorkbenchNodes,
    onlineNodes: mockWorkbenchNodes.filter((n) => n.isLocal || n.status === 'online'),
    activeNodeId: 'peer-mac',
    isLoading: false,
    isNodeOffline: (nodeId?: string | null) => {
      const target = (nodeId ?? '').trim();
      const matched = mockWorkbenchNodes.find((n) => n.id === target);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
  }),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: [],
    localFridayTask: null,
    availableRepos: [],
    snapshotsByNode: {},
    getNodeSnapshot: () => null,
    setFocusedTask: vi.fn(),
    workspaceActions: {
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      openKanban: vi.fn(),
      openSettings: vi.fn(),
    },
    activeRepoDrawer: null,
    toggleRepoDrawer: vi.fn(),
  }),
  SessionInlineRenameControl: () => <button type="button">rename</button>,
  TaskContextQuickActions: () => null,
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSetOptional: () => new Set<string>(),
}));

describe('v3.0.1 Track 2 chat UI/UX polish', () => {
  beforeEach(() => {
    setCurrentSelfPeerId('peer-mac');
    mockWorkbenchNodes = [
      { id: 'peer-mac', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'peer-win-a', name: 'DESKTOP-TAC2FP7', displayName: 'DESKTOP-TAC2FP7', status: 'online', isLocal: false, platform: 'win32' },
      { id: 'peer-win-b', name: 'win-b', displayName: 'win-b', status: 'online', isLocal: false, platform: 'win32' },
      { id: 'peer-win-c', name: 'win-c', displayName: 'win-c', status: 'online', isLocal: false, platform: 'win32' },
    ];
  });

  afterEach(() => {
    cleanup();
  });

  test('1. Channel sidebar stabilizes ordering against updatedAt jitter, strips "· 项目群" suffix, and strips raw Markdown syntax from previews', () => {
    const chA: GroupChannelSummary = {
      id: 'project:a1d4a500-7b2e-4c91-8a11-000000000001',
      kind: 'group',
      title: 'Agent 任务管理系统 · 项目群',
      projectId: 'task-management',
      projectNodeId: 'peer-mac',
      participants: [],
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-11T01:00:00.000Z',
      lastMessageSortKey: null,
      lastMessagePreview: '**双端总控自检全绿** 查完 `pet_agent` #0001\n> 验收通过',
      lastMessageAt: null,
      lastSenderName: '阿尔宙斯',
      unreadCount: 0,
    };
    const chB: GroupChannelSummary = {
      id: 'project:a1d4a500-7b2e-4c91-8a11-000000000002',
      kind: 'group',
      title: '宠物项圈宣传 · 项目群',
      projectId: 'pet-collar',
      projectNodeId: 'peer-mac',
      participants: [],
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-11T02:00:00.000Z',
      lastMessageSortKey: null,
      lastMessagePreview: '### 进展\n@老板 **纯单目定位已完成...',
      lastMessageAt: null,
      lastSenderName: '工程 1 号',
      unreadCount: 0,
    };
    const mainGroup: GroupChannelSummary = {
      id: 'group',
      kind: 'group',
      title: '总工作群',
      participants: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
      lastMessageSortKey: null,
      lastMessagePreview: null,
      lastMessageAt: null,
      lastSenderName: null,
      unreadCount: 0,
    };

    const { rerender } = render(
      <GroupChatChannelSidebar
        channels={[mainGroup, chB, chA]}
        activeChannelId="group"
        members={[]}
        unassignedTasks={[]}
        onlineMemberCount={1}
        onSelectChannel={vi.fn()}
        onStartDm={async () => null}
      />,
    );

    const getOrder = () => {
      const macGroup = screen.getByTestId('chat-node-group-peer-mac');
      return within(macGroup)
        .getAllByTestId(/^chat-channel-item-/)
        .map((el) => el.getAttribute('data-testid'));
    };

    const orderBefore = getOrder();
    assert.deepEqual(orderBefore, [
      `chat-channel-item-${chA.id}`,
      `chat-channel-item-${chB.id}`,
    ]);

    // Mutate updatedAt in reverse order (simulating background sync / read_cursor) -> order MUST NOT jump!
    rerender(
      <GroupChatChannelSidebar
        channels={[
          mainGroup,
          { ...chB, updatedAt: '2026-12-11T09:59:59.000Z' },
          { ...chA, updatedAt: '2026-12-11T00:00:01.000Z' },
        ]}
        activeChannelId="group"
        members={[]}
        unassignedTasks={[]}
        onlineMemberCount={1}
        onSelectChannel={vi.fn()}
        onStartDm={async () => null}
      />,
    );
    assert.deepEqual(getOrder(), orderBefore);

    // Project group row strips redundant `· 项目群` suffix while keeping full title tooltip.
    const rowA = screen.getByTestId(`chat-channel-item-${chA.id}`);
    assert.ok(rowA.textContent?.includes('Agent 任务管理系统'));
    assert.equal(rowA.textContent?.includes('· 项目群'), false);
    assert.equal(Boolean(rowA.querySelector('[title="Agent 任务管理系统 · 项目群"]')), true);

    // Markdown syntax stripped from preview while preserving identifiers & #IDs.
    assert.equal(rowA.textContent?.includes('**'), false);
    assert.equal(rowA.textContent?.includes('`'), false);
    assert.equal(rowA.textContent?.includes('>'), false);
    assert.ok(rowA.textContent?.includes('双端总控自检全绿 查完 pet_agent #0001 验收通过'));

    const rowB = screen.getByTestId(`chat-channel-item-${chB.id}`);
    assert.equal(rowB.textContent?.includes('###'), false);
    assert.equal(rowB.textContent?.includes('**'), false);
    assert.ok(rowB.textContent?.includes('进展 @老板 纯单目定位已完成...'));
  });

  test('2. GroupChannelAvatar keeps a stable wrapper across busy/idle toggles (no mosaic remount) and optically enlarges group avatars', () => {
    const channel: GroupChannelSummary = {
      id: 'group',
      kind: 'group',
      title: '总工作群',
      participants: [],
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
      lastMessageSortKey: null,
      lastMessagePreview: null,
      lastMessageAt: null,
      lastSenderName: null,
      unreadCount: 0,
    };
    const members: GroupMemberRecord[] = [
      {
        memberId: 'peer-mac:task-1:sess-1',
        nodeId: 'peer-mac',
        nodeName: 'MacBook',
        taskId: 'task-1',
        taskTitle: '任务一',
        taskStatus: 'in_progress',
        repos: [],
        sessionId: 'sess-1',
        sessionLabel: '妙蛙种子',
        mentionHandle: '妙蛙种子',
        provider: 'agy',
        role: 'member',
        alive: true,
        busy: false,
        state: 'idle',
        messageCount: 1,
        lastMessageAt: null,
        avatarPokemonId: 1,
      },
      {
        memberId: 'peer-mac:task-2:sess-2',
        nodeId: 'peer-mac',
        nodeName: 'MacBook',
        taskId: 'task-2',
        taskTitle: '任务二',
        taskStatus: 'in_progress',
        repos: [],
        sessionId: 'sess-2',
        sessionLabel: '小火龙',
        mentionHandle: '小火龙',
        provider: 'agy',
        role: 'member',
        alive: true,
        busy: false,
        state: 'idle',
        messageCount: 1,
        lastMessageAt: null,
        avatarPokemonId: 4,
      },
    ];

    const { rerender, container } = render(
      <GroupChannelAvatar channel={channel} members={members} size="md" />,
    );

    const mosaicBefore = container.querySelector('[data-avatar-kind="group-mosaic"]');
    assert.ok(mosaicBefore);
    assert.ok(mosaicBefore.className.includes('p-px'));
    assert.ok(mosaicBefore.className.includes('h-[30px] w-[30px]'));
    assert.equal(Boolean(container.querySelector('[data-avatar-status-badge="busy"]')), false);

    // Switch to busy: mosaic DOM node MUST be the exact same element instance (not unmounted/remounted).
    rerender(
      <GroupChannelAvatar
        channel={channel}
        members={members}
        size="md"
        groupBusyTooltip="妙蛙种子 正在处理中…"
      />,
    );
    const mosaicWhileBusy = container.querySelector('[data-avatar-kind="group-mosaic"]');
    assert.equal(mosaicWhileBusy, mosaicBefore);
    assert.equal(Boolean(container.querySelector('[data-avatar-status-badge="busy"]')), true);

    // Switch back to idle: mosaic DOM node STILL identical.
    rerender(<GroupChannelAvatar channel={channel} members={members} size="md" />);
    assert.equal(container.querySelector('[data-avatar-kind="group-mosaic"]'), mosaicBefore);

    // Empty main group defaults to Master Ball with scale-[1.12] optical boost.
    rerender(<GroupChannelAvatar channel={channel} members={[]} size="md" />);
    const masterBall = container.querySelector('[data-project-avatar="ball:master"]');
    assert.ok(masterBall);
    assert.equal(Boolean(masterBall.querySelector('.scale-\\[1\\.12\\]')), true);

    // ProjectAvatar Gym Badge image also carries scale-[1.12].
    rerender(<ProjectAvatar avatar="badge:boulder" label="测试项目" size="md" />);
    const badgeImg = container.querySelector('img');
    assert.ok(badgeImg?.className.includes('scale-[1.12]'));

    // Standard 36px IM sidebar size (`xl`): GroupMosaicAvatar uses h-9 w-9 + rounded-lg + optical Pokemon zoom,
    // keeps stable shell across busy/idle toggles, and dual-agent DM uses h-9 w-9 container with h-6 w-6 sprites.
    rerender(<GroupChannelAvatar channel={channel} members={members} size="xl" />);
    const xlShell = container.querySelector('[data-group-avatar-shell="true"]');
    const xlMosaic = container.querySelector('[data-avatar-kind="group-mosaic"]');
    assert.ok(xlShell?.className.includes('h-9 w-9'));
    assert.ok(xlMosaic?.className.includes('h-9 w-9'));
    assert.ok(xlMosaic?.className.includes('rounded-lg'));
    assert.ok(xlMosaic?.className.includes('p-px'));
    const xlMosaicImgs = Array.from(xlMosaic?.querySelectorAll('img') ?? []);
    assert.equal(xlMosaicImgs.length, 2);
    for (const img of xlMosaicImgs) {
      assert.ok(img.className.includes('scale-[1.28]'));
    }

    rerender(
      <GroupChannelAvatar
        channel={channel}
        members={members}
        size="xl"
        groupBusyTooltip="妙蛙种子 正在处理中…"
      />,
    );
    assert.equal(container.querySelector('[data-avatar-kind="group-mosaic"]'), xlMosaic);
    const xlBusyBadge = container.querySelector('[data-avatar-status-badge="busy"]');
    assert.equal(Boolean(xlBusyBadge), true);
    assert.ok(xlBusyBadge?.className.includes('h-3.5 w-3.5'));

    // Small mosaic (`sm`) preserves crisp rounded-[6px] radius.
    rerender(<GroupChannelAvatar channel={channel} members={members} size="sm" />);
    const smMosaic = container.querySelector('[data-avatar-kind="group-mosaic"]');
    assert.ok(smMosaic?.className.includes('rounded-[6px]'));

    const dualChannel: GroupChannelSummary = {
      id: 'dm:agent:peer-mac:eng-1__agent:peer-mac:eng-2',
      kind: 'dm',
      title: '妙蛙种子 ↔ 小火龙',
      participants: [
        { key: 'agent:peer-mac:eng-1', kind: 'session', nodeId: 'peer-mac', taskId: 'task-1', sessionId: 'sess-1', label: '妙蛙种子' },
        { key: 'agent:peer-mac:eng-2', kind: 'session', nodeId: 'peer-mac', taskId: 'task-2', sessionId: 'sess-2', label: '小火龙' },
      ],
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
      lastMessageSortKey: null,
      lastMessagePreview: null,
      lastMessageAt: null,
      lastSenderName: null,
      unreadCount: 0,
    };
    rerender(<GroupChannelAvatar channel={dualChannel} members={members} size="xl" />);
    const xlDual = container.querySelector('[data-avatar-kind="dual-pokemon"]');
    assert.ok(xlDual?.className.includes('h-9 w-9'));
    const xlDualSprites = Array.from(xlDual?.querySelectorAll('[data-avatar-kind="pokemon"]') ?? []);
    assert.equal(xlDualSprites.length, 2);
    assert.ok(xlDualSprites[0]?.className.includes('h-6 w-6'));
    assert.ok(xlDualSprites[1]?.className.includes('h-6 w-6'));
  });

  test('3. GroupChatMembersSidebar prefers useNodes() displayName over shared Windows OS hostname', () => {
    const winMembers: GroupMemberRecord[] = [
      {
        memberId: 'peer-win-a:t1:s1',
        nodeId: 'peer-win-a',
        nodeName: 'DESKTOP-TAC2FP7',
        taskId: 't1',
        taskTitle: '主测节点',
        taskStatus: 'in_progress',
        repos: [],
        sessionId: 's1',
        sessionLabel: '成员 A',
        mentionHandle: '成员 A',
        provider: 'agy',
        role: 'member',
        alive: true,
        busy: false,
        state: 'idle',
        messageCount: 1,
        lastMessageAt: null,
      },
      {
        memberId: 'peer-win-b:t2:s2',
        nodeId: 'peer-win-b',
        nodeName: 'DESKTOP-TAC2FP7',
        taskId: 't2',
        taskTitle: '测试节点 B',
        taskStatus: 'in_progress',
        repos: [],
        sessionId: 's2',
        sessionLabel: '成员 B',
        mentionHandle: '成员 B',
        provider: 'agy',
        role: 'member',
        alive: true,
        busy: false,
        state: 'idle',
        messageCount: 1,
        lastMessageAt: null,
      },
      {
        memberId: 'peer-win-c:t3:s3',
        nodeId: 'peer-win-c',
        nodeName: 'DESKTOP-TAC2FP7',
        taskId: 't3',
        taskTitle: '测试节点 C',
        taskStatus: 'in_progress',
        repos: [],
        sessionId: 's3',
        sessionLabel: '成员 C',
        mentionHandle: '成员 C',
        provider: 'agy',
        role: 'member',
        alive: true,
        busy: false,
        state: 'idle',
        messageCount: 1,
        lastMessageAt: null,
      },
    ];
    const memberNodes: GroupMemberNodeStatus[] = [
      { nodeId: 'peer-win-a', nodeName: 'DESKTOP-TAC2FP7', isLocal: false, reachable: true, platform: 'win32' },
      { nodeId: 'peer-win-b', nodeName: 'DESKTOP-TAC2FP7', isLocal: false, reachable: true, platform: 'win32' },
      { nodeId: 'peer-win-c', nodeName: 'DESKTOP-TAC2FP7', isLocal: false, reachable: true, platform: 'win32' },
    ];

    render(
      <GroupChatMembersSidebar
        members={winMembers}
        unassignedTasks={[]}
        nodes={memberNodes}
        isLoading={false}
        onStartDm={async () => null}
        onOpenTerminal={vi.fn()}
        onFocusTask={vi.fn()}
      />,
    );

    assert.ok(screen.getByTestId('chat-members-node-toggle-peer-win-a').textContent?.includes('DESKTOP-TAC2FP7'));
    assert.ok(screen.getByTestId('chat-members-node-toggle-peer-win-b').textContent?.includes('win-b'));
    assert.equal(screen.getByTestId('chat-members-node-toggle-peer-win-b').textContent?.includes('DESKTOP-TAC2FP7'), false);
    assert.ok(screen.getByTestId('chat-members-node-toggle-peer-win-c').textContent?.includes('win-c'));
    assert.equal(screen.getByTestId('chat-members-node-toggle-peer-win-c').textContent?.includes('DESKTOP-TAC2FP7'), false);
  });

  test('4. Mention menu clears perched nameplate and main group nameplate uses Master Ball only when busy', () => {
    const candidate: MentionCandidate = {
      key: 'agent:peer-mac:eng-3',
      mentionTarget: 'agent:peer-mac:eng-3',
      insertToken: '工程 3 号',
      displayName: '工程 3 号',
      taskId: 'task-management',
      taskTitle: 'Agent 任务管理系统',
      agentId: 'eng-3',
      sessionId: 'sess-3',
      sessionLabel: '工程 3 号',
      nodeId: 'peer-mac',
      nodeName: 'MacBook',
      nodeTag: 'MAC',
      mentionHandle: '工程 3 号',
      pokemonName: '妙蛙种子',
      avatarPokemonId: 1,
      isOwner: false,
      isPrimaryOwner: false,
      status: 'idle',
      hint: 'MacBook',
    };

    const { rerender } = render(
      <GroupChatMentionMenu
        candidates={[candidate]}
        highlightedIndex={0}
        hasPerchedNameplate
        onHighlight={vi.fn()}
        onSelect={vi.fn()}
      />,
    );
    const menuWithPlate = screen.getByTestId('group-chat-mention-menu');
    assert.equal(menuWithPlate.getAttribute('data-nameplate-clearance'), 'true');
    assert.ok(menuWithPlate.className.includes('bottom-[calc(100%+1.75rem)]'));

    const mainChannel: GroupChannelSummary = {
      id: 'group',
      kind: 'group',
      title: '总工作群',
      participants: [],
      createdAt: '',
      updatedAt: '',
      lastMessageSortKey: null,
      lastMessagePreview: null,
      lastMessageAt: null,
      lastSenderName: null,
      unreadCount: 0,
    };

    // Idle main group hides redundant static nameplate.
    rerender(<GroupChatComposerNameplate channel={mainChannel} members={[]} />);
    assert.equal(Boolean(screen.queryByTestId('chat-composer-nameplate')), false);

    // Busy main group shows Master Ball + live typing status.
    rerender(
      <GroupChatComposerNameplate
        channel={mainChannel}
        members={[]}
        busyStatus={{
          items: [
            {
              key: 'peer-mac:task-management:sess-3',
              taskId: 'task-management',
              nodeId: 'peer-mac',
              sessionId: 'sess-3',
              avatarPokemonId: 1,
              isOwner: false,
              displayName: '工程 3 号',
            },
          ],
          label: '工程 3 号 正在处理中…',
        }}
      />,
    );
    const busyPlate = screen.getByTestId('chat-composer-nameplate');
    assert.ok(busyPlate.querySelector('[data-project-avatar="ball:master"]'));
    assert.ok(busyPlate.textContent?.includes('工程 3 号 正在处理中…'));
  });

  test('5. GroupChatHeader folds DM workspace items into "…" menu and GroupChatMessageCard uses mobile full-width responsive layout', () => {
    const onToggleRepoDrawer = vi.fn();
    const onOpenTaskFile = vi.fn();
    const dmChannel: GroupChannelSummary = {
      id: 'dm:agent:peer-mac:eng-3__user:global',
      kind: 'dm',
      title: '工程 3 号',
      participants: [
        { key: 'user:global', kind: 'user', nodeId: 'peer-mac', label: '黄皮耗子' },
        { key: 'agent:peer-mac:eng-3', kind: 'session', nodeId: 'peer-mac', taskId: 'task-management', label: '工程 3 号' },
      ],
      createdAt: '',
      updatedAt: '',
      lastMessageSortKey: null,
      lastMessagePreview: null,
      lastMessageAt: null,
      lastSenderName: null,
      unreadCount: 0,
    };

    render(
      <GroupChatHeader
        activeChannel={dmChannel}
        activeChannelId={dmChannel.id}
        channelDisplay={{
          title: '工程 3 号',
          badge: null,
          avatarMode: 'single',
          primaryAgent: dmChannel.participants[1]!,
          secondaryAgent: null,
          focusAgent: dmChannel.participants[1]!,
        }}
        headerSubtitle="单聊"
        members={[]}
        nodes={[]}
        agentAvatarIndex={EMPTY_AGENT_AVATAR_INDEX}
        busyChannelByMember={new Map()}
        agentParticipants={[dmChannel.participants[1]!]}
        isProjectGroup={false}
        isArchivedProjectGroup={false}
        isOwnerOffline={false}
        isGroupChannel={false}
        isTransparentAgentDm={false}
        isActiveDmPinned={false}
        membersSidebarOpen={false}
        mobileChannelsOpen={false}
        connectionStatus="connected"
        projectGroupTarget={null}
        primaryDmTarget={null}
        dmPersonalContext={{
          nodeId: 'peer-mac',
          isRemote: false,
          workspaceDir: '/workbench/agents/eng-3',
          cleanWorkspaceDir: '/workbench/agents/eng-3',
          label: '工程 3 号',
        }}
        isDmPersonalDirActive={false}
        onToggleMobileChannels={vi.fn()}
        onOpenProjectAvatarPicker={vi.fn()}
        onRefreshMembersAndChannels={vi.fn()}
        onToggleRepoDrawer={onToggleRepoDrawer}
        onOpenTaskFile={onOpenTaskFile}
        onToggleMembersSidebar={vi.fn()}
        onToggleChannelPin={vi.fn()}
        onOpenMessageTerminal={vi.fn()}
      />,
    );

    // Closed by default to keep header uncluttered.
    assert.equal(Boolean(screen.queryByTestId('chat-header-more-menu')), false);
    fireEvent.click(screen.getByTestId('chat-header-more-menu-trigger'));
    const moreMenu = screen.getByTestId('chat-header-more-menu');
    fireEvent.click(within(moreMenu).getByRole('menuitem', { name: 'AGENTS.md' }));
    assert.deepEqual(onOpenTaskFile.mock.calls[0], ['/workbench/agents/eng-3/AGENTS.md', 'peer-mac']);
    assert.equal(Boolean(screen.queryByTestId('chat-header-more-menu')), false);

    // Mobile full-width message card renders compact mobile header avatar + full-width column.
    const msg: GroupMessage = {
      msgUid: 'msg-mobile-1',
      sortKey: '0000000000001:0000:msg-mobile-1',
      channelId: 'group',
      senderType: 'member',
      senderName: '工程 3 号',
      nodeId: 'peer-mac',
      nodeName: 'MacBook',
      taskId: 'task-management',
      taskTitle: 'Agent 任务管理系统',
      sessionId: 'sess-3',
      provider: 'agy',
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '请执行 `npm run build` 检查产物',
      artifacts: [],
      attachments: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-11T09:00:00.000Z',
    };
    render(
      <GroupChatMessageCard
        message={msg}
        senderAvatarPokemonId={1}
        senderLevel={18}
        onOpenArtifact={vi.fn()}
        onFocusTask={vi.fn()}
      />,
    );

    const card = screen.getByTestId('group-message-msg-mobile-1');
    assert.equal(card.getAttribute('data-mobile-fullwidth'), 'true');
    assert.ok(card.className.includes('flex-col'));
    assert.ok(card.className.includes('sm:flex-row'));
    const mobileAvatar = screen.getByTestId('group-message-mobile-avatar-msg-mobile-1');
    assert.ok(mobileAvatar.className.includes('sm:hidden'));
    assert.ok(mobileAvatar.textContent?.includes('Lv.18'));

    // User-authored message reuses PokeBallAvatar (same `/avatars/user-pikachu.jpg` source) on both desktop and mobile.
    const userMsg: GroupMessage = {
      ...msg,
      msgUid: 'msg-mobile-user-1',
      senderType: 'user',
      senderName: '黄皮耗子',
      content: '收到，直接上真机验收',
    };
    render(
      <GroupChatMessageCard
        message={userMsg}
        onOpenArtifact={vi.fn()}
        onFocusTask={vi.fn()}
      />,
    );
    const userCard = screen.getByTestId('group-message-msg-mobile-user-1');
    const userAvatars = Array.from(userCard.querySelectorAll('[data-avatar-kind="user-pikachu"]'));
    assert.equal(userAvatars.length, 2);
    assert.ok(userAvatars[0]?.className.includes('h-8 w-8'));
    assert.ok(userAvatars[0]?.className.includes('hidden'));
    assert.ok(userAvatars[1]?.className.includes('h-5 w-5'));
    assert.ok(userAvatars[1]?.className.includes('sm:hidden'));
    assert.equal(userAvatars[1]?.querySelector('img')?.getAttribute('src'), '/avatars/user-pikachu.jpg');
    assert.equal(userCard.innerHTML.includes('/avatars/pokemon/25.png'), false);

    // CSS rule protects inline code from aggressive char-by-char mid-word breaks.
    const css = fs.readFileSync(
      path.resolve(process.cwd(), 'src/modules/group-chat/groupChatMarkdown.css'),
      'utf8',
    );
    assert.match(css, /:not\(pre\)\s*>\s*code[\s\S]*word-break:\s*normal/);
  });
});
