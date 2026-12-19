import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import {
  buildAgentAvatarIndex,
  hydrateMembersWithAgentAvatarIndex,
} from '@/modules/group-chat/agentAvatarIndex';
import {
  CHAT_MEMBERS_NODE_EXPANDED_STORAGE_KEY,
  CHAT_MEMBERS_SIDEBAR_WIDTH_STORAGE_KEY,
  DEFAULT_CHAT_MEMBERS_SIDEBAR_WIDTH,
  GroupChatMembersSidebar,
  MAX_CHAT_MEMBERS_SIDEBAR_WIDTH,
  MIN_CHAT_MEMBERS_SIDEBAR_WIDTH,
} from '@/modules/group-chat/GroupChatMembersSidebar';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupMemberNodeStatus,
  GroupMemberRecord,
  GroupUnassignedTaskRecord,
} from '@/shared/types';

function makeMainGroupChannel(): GroupChannelSummary {
  return {
    id: 'group',
    kind: 'group',
    title: '总工作群',
    participants: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    lastMessageSortKey: '0000000000001:0000:msg-1',
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };
}

function makeProjectGroupChannel(): GroupChannelSummary {
  return {
    id: 'project:local:task-management',
    kind: 'group',
    title: 'Agent 任务管理系统 · 项目群',
    projectId: 'task-management',
    projectNodeId: 'local',
    participants: [
      {
        key: 'session:local:_friday:sess-friday',
        kind: 'owner',
        nodeId: 'local',
        nodeName: 'MacBook Air',
        taskId: '_friday',
        taskTitle: '星期五',
        sessionId: 'sess-friday',
        sessionLabel: 'high',
        label: '星期五 · high',
      },
      {
        key: 'session:local:task-management:sess-eng1',
        kind: 'session',
        nodeId: 'local',
        nodeName: 'MacBook Air',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        sessionId: 'sess-eng1',
        sessionLabel: '工程 1 号',
        label: '工程 1 号',
      },
    ],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    lastMessageSortKey: '0000000000001:0000:msg-1',
    lastMessagePreview: null,
    lastMessageAt: null,
    lastSenderName: null,
    unreadCount: 0,
  };
}

const SAMPLE_NODES: GroupMemberNodeStatus[] = [
  { nodeId: 'local', nodeName: 'MacBook Air', reachable: true, isLocal: true, platform: 'darwin' },
  { nodeId: 'node-win', nodeName: 'Win工作机', reachable: true, isLocal: false, platform: 'win32' },
  { nodeId: 'node-linux', nodeName: 'Linux小新', reachable: true, isLocal: false, platform: 'linux' },
];

type MemberWithExtra = GroupMemberRecord & {
  agentId?: string | null;
  agentRole?: string | null;
  avatarPokemonId?: number | null;
};

function makeMember(
  input: Pick<
    MemberWithExtra,
    'memberId' | 'nodeId' | 'nodeName' | 'taskId' | 'taskTitle' | 'role' | 'sessionId' | 'sessionLabel' | 'provider' | 'alive' | 'busy' | 'repos'
  > & Partial<MemberWithExtra>,
): MemberWithExtra {
  return {
    taskStatus: 'in_progress',
    mentionHandle: input.sessionLabel || input.taskTitle,
    state: input.alive ? (input.busy ? 'running' : 'idle') : 'exited',
    lastMessageAt: null,
    messageCount: 0,
    ...input,
  };
}

const SAMPLE_MEMBERS: MemberWithExtra[] = [
  // Local coordinator with bare 'high' label -> must render canonical '星期五 · high' and pin to top
  makeMember({
    memberId: 'local:_friday:sess-friday',
    nodeId: 'local',
    nodeName: 'MacBook Air',
    taskId: '_friday',
    taskTitle: '星期五',
    role: 'owner',
    agentId: 'friday-high',
    agentRole: '总控',
    avatarPokemonId: 493,
    sessionId: 'sess-friday',
    sessionLabel: 'high',
    provider: 'agy',
    alive: true,
    busy: false,
    repos: [],
  }),
  // Local busy engineer + duplicate stale offline row for same agentId (must dedupe keeping busy)
  makeMember({
    memberId: 'local:task-management:sess-eng1',
    nodeId: 'local',
    nodeName: 'MacBook Air',
    taskId: 'task-management',
    taskTitle: 'Agent 任务管理系统',
    role: 'member',
    agentId: 'eng-1',
    avatarPokemonId: 7,
    sessionId: 'sess-eng1',
    sessionLabel: '工程 1 号',
    provider: 'agy',
    alive: true,
    busy: true,
    repos: ['friday'],
  }),
  makeMember({
    memberId: 'local:other-proj:sess-eng1-old',
    nodeId: 'local',
    nodeName: 'MacBook Air',
    taskId: 'other-proj',
    taskTitle: '其他项目',
    role: 'member',
    agentId: 'eng-1',
    avatarPokemonId: 7,
    sessionId: 'sess-eng1-old',
    sessionLabel: '工程 1 号',
    provider: 'agy',
    alive: false,
    busy: false,
    repos: [],
  }),
  // Local offline engineer
  makeMember({
    memberId: 'local:task-management:sess-eng2',
    nodeId: 'local',
    nodeName: 'MacBook Air',
    taskId: 'task-management',
    taskTitle: 'Agent 任务管理系统',
    role: 'member',
    agentId: 'eng-2',
    avatarPokemonId: 25,
    sessionId: 'sess-eng2',
    sessionLabel: '工程 2 号',
    provider: 'codex',
    alive: false,
    busy: false,
    repos: [],
  }),
  // Remote Win members (offline member listed before owner to verify sorting pins owner first)
  makeMember({
    memberId: 'node-win:ai-proj:sess-win-eng',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    taskId: 'ai-proj',
    taskTitle: 'AI 项目',
    role: 'member',
    agentId: 'win-eng-4',
    avatarPokemonId: 383,
    sessionId: 'sess-win-eng',
    sessionLabel: 'Win 工程 4 号',
    provider: 'claude',
    alive: true,
    busy: false,
    repos: [],
  }),
  makeMember({
    memberId: 'node-win:_friday:sess-win-friday',
    nodeId: 'node-win',
    nodeName: 'Win工作机',
    taskId: '_friday',
    taskTitle: '星期五',
    role: 'owner',
    agentId: 'friday-win',
    agentRole: '总控',
    avatarPokemonId: 493,
    sessionId: 'sess-win-friday',
    sessionLabel: 'Win',
    provider: 'agy',
    alive: false,
    busy: false,
    repos: [],
  }),
  // Remote Linux member
  makeMember({
    memberId: 'node-linux:_friday:sess-linux-friday',
    nodeId: 'node-linux',
    nodeName: 'Linux小新',
    taskId: '_friday',
    taskTitle: '星期五',
    role: 'owner',
    agentId: 'friday-linux',
    agentRole: '总控',
    avatarPokemonId: 487,
    sessionId: 'sess-linux-friday',
    sessionLabel: 'Linux',
    provider: 'claude',
    alive: true,
    busy: false,
    repos: [],
  }),
];

const SAMPLE_UNASSIGNED: GroupUnassignedTaskRecord[] = [
  {
    nodeId: 'local',
    nodeName: 'MacBook Air',
    taskId: 'fragmented-project-a',
    taskTitle: '零碎历史项目 A',
    taskStatus: 'in_progress',
    repos: [],
    role: 'member',
    mentionHandle: '零碎历史项目 A',
  },
  {
    nodeId: 'local',
    nodeName: 'MacBook Air',
    taskId: 'fragmented-project-b',
    taskTitle: '零碎历史项目 B',
    taskStatus: 'in_progress',
    repos: [],
    role: 'member',
    mentionHandle: '零碎历史项目 B',
  },
];

beforeEach(() => {
  setCurrentSelfPeerId('local');
  try {
    window.localStorage?.removeItem?.(CHAT_MEMBERS_SIDEBAR_WIDTH_STORAGE_KEY);
    window.localStorage?.removeItem?.(CHAT_MEMBERS_NODE_EXPANDED_STORAGE_KEY);
  } catch {
    // Ignore environments without localStorage.
  }
});

afterEach(() => {
  cleanup();
});

test('GroupChatMembersSidebar supports left-edge drag resize, clamping, localStorage persistence, keyboard resize, and double-click reset', () => {
  const firstRender = render(
    <GroupChatMembersSidebar
      activeChannel={makeMainGroupChannel()}
      members={SAMPLE_MEMBERS}
      unassignedTasks={SAMPLE_UNASSIGNED}
      nodes={SAMPLE_NODES}
      isLoading={false}
      onStartDm={vi.fn(async () => null)}
      onFocusTask={vi.fn()}
    />,
  );

  const aside = screen.getByTestId('group-chat-members-sidebar');
  const handle = screen.getByTestId('group-chat-members-resize-handle');
  assert.equal(aside.style.width, `${DEFAULT_CHAT_MEMBERS_SIDEBAR_WIDTH}px`);
  assert.equal(handle.getAttribute('role'), 'separator');
  assert.equal(handle.getAttribute('aria-orientation'), 'vertical');
  assert.equal(handle.getAttribute('aria-valuenow'), String(DEFAULT_CHAT_MEMBERS_SIDEBAR_WIDTH));

  // Drag left by 100px -> widens from 260px to 360px and persists on pointerup/mouseup.
  fireEvent(handle, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 400 }));
  fireEvent(window, new MouseEvent('pointermove', { bubbles: true, clientX: 300 }));
  assert.equal(aside.style.width, `${DEFAULT_CHAT_MEMBERS_SIDEBAR_WIDTH + 100}px`);
  fireEvent(window, new MouseEvent('pointerup', { bubbles: true, clientX: 300 }));
  assert.equal(
    window.localStorage.getItem(CHAT_MEMBERS_SIDEBAR_WIDTH_STORAGE_KEY),
    String(DEFAULT_CHAT_MEMBERS_SIDEBAR_WIDTH + 100),
  );

  // Remount restores persisted width (360px) from localStorage.
  firstRender.unmount();
  const secondRender = render(
    <GroupChatMembersSidebar
      activeChannel={makeMainGroupChannel()}
      members={SAMPLE_MEMBERS}
      unassignedTasks={SAMPLE_UNASSIGNED}
      nodes={SAMPLE_NODES}
      isLoading={false}
      onStartDm={vi.fn(async () => null)}
      onFocusTask={vi.fn()}
    />,
  );
  const restoredAside = screen.getByTestId('group-chat-members-sidebar');
  const restoredHandle = screen.getByTestId('group-chat-members-resize-handle');
  assert.equal(restoredAside.style.width, `${DEFAULT_CHAT_MEMBERS_SIDEBAR_WIDTH + 100}px`);

  // Clamps to MAX (420) when dragged far left, and MIN (180) when dragged far right.
  fireEvent(restoredHandle, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 500 }));
  fireEvent(window, new MouseEvent('pointermove', { bubbles: true, clientX: 100 }));
  fireEvent(window, new MouseEvent('pointerup', { bubbles: true, clientX: 100 }));
  assert.equal(restoredAside.style.width, `${MAX_CHAT_MEMBERS_SIDEBAR_WIDTH}px`);
  assert.equal(
    window.localStorage.getItem(CHAT_MEMBERS_SIDEBAR_WIDTH_STORAGE_KEY),
    String(MAX_CHAT_MEMBERS_SIDEBAR_WIDTH),
  );

  fireEvent(restoredHandle, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 100 }));
  fireEvent(window, new MouseEvent('pointermove', { bubbles: true, clientX: 600 }));
  fireEvent(window, new MouseEvent('pointerup', { bubbles: true, clientX: 600 }));
  assert.equal(restoredAside.style.width, `${MIN_CHAT_MEMBERS_SIDEBAR_WIDTH}px`);

  // Keyboard ArrowLeft widens (+12px) and ArrowRight narrows (-12px).
  fireEvent.keyDown(restoredHandle, { key: 'ArrowLeft' });
  assert.equal(restoredAside.style.width, `${MIN_CHAT_MEMBERS_SIDEBAR_WIDTH + 12}px`);
  fireEvent.keyDown(restoredHandle, { key: 'ArrowRight' });
  assert.equal(restoredAside.style.width, `${MIN_CHAT_MEMBERS_SIDEBAR_WIDTH}px`);

  // Double-click resets back to default 228px and updates localStorage.
  fireEvent.doubleClick(restoredHandle);
  assert.equal(restoredAside.style.width, `${DEFAULT_CHAT_MEMBERS_SIDEBAR_WIDTH}px`);
  assert.equal(
    window.localStorage.getItem(CHAT_MEMBERS_SIDEBAR_WIDTH_STORAGE_KEY),
    String(DEFAULT_CHAT_MEMBERS_SIDEBAR_WIDTH),
  );
  secondRender.unmount();
});

test('Main group groups members strictly by node (local first, coordinator pinned, deduplicated, no fragmented project headers) and persists collapse state in localStorage', () => {
  const onStartDm = vi.fn(
    async (_target: { toAgentId?: string; toSessionId?: string; toNodeId?: string }) => null,
  );
  const onOpenTerminal = vi.fn();

  const firstRender = render(
    <GroupChatMembersSidebar
      activeChannel={makeMainGroupChannel()}
      members={SAMPLE_MEMBERS}
      unassignedTasks={SAMPLE_UNASSIGNED}
      nodes={SAMPLE_NODES}
      isLoading={false}
      onStartDm={onStartDm}
      onOpenTerminal={onOpenTerminal}
      onFocusTask={vi.fn()}
    />,
  );

  // Header omits the redundant "N 在线" badge in the main work group.
  assert.equal(screen.queryByTestId('chat-members-online-count'), null);

  // Zero fragmented per-project headings render in main work group.
  assert.equal(screen.queryByText('零碎历史项目 A'), null);
  assert.equal(screen.queryByText('零碎历史项目 B'), null);
  assert.equal(screen.queryByText('Agent 任务管理系统'), null);

  // Node groups order: local (MAC) first, then remote nodes sorted by displayName (Linux小新, Win工作机).
  const nodeSections = screen.getAllByTestId(/^chat-members-node-group-/);
  assert.deepEqual(
    nodeSections.map((el) => el.getAttribute('data-testid')),
    [
      'chat-members-node-group-local',
      'chat-members-node-group-node-linux',
      'chat-members-node-group-node-win',
    ],
  );
  assert.equal(screen.getByTestId('chat-members-node-platform-local').textContent, 'MAC');
  assert.equal(screen.getByTestId('chat-members-node-platform-node-linux').textContent, 'LINUX');
  assert.equal(screen.getByTestId('chat-members-node-platform-node-win').textContent, 'WIN');

  // Local group: coordinator '星期五 · high' (canonical name, NOT bare 'high') pinned first with C14 golden #493 title, then busy '工程 1 号' (deduplicated!), then offline '工程 2 号'.
  const localGroup = screen.getByTestId('chat-members-node-group-local');
  const localRows = within(localGroup).getAllByTestId(/^chat-member-row-/);
  assert.equal(localRows.length, 3);
  assert.ok(localRows[0]!.textContent?.includes('星期五 · high'));
  assert.ok(localRows[0]!.textContent?.includes('创世神'));
  assert.ok(localRows[1]!.textContent?.includes('工程 1 号'));
  assert.equal(localRows[1]!.getAttribute('data-member-status'), 'busy');
  assert.ok(localRows[2]!.textContent?.includes('工程 2 号'));
  assert.equal(localRows[2]!.getAttribute('data-member-status'), 'offline');

  // Win group: coordinator '星期五 · Win' pinned above online 'Win 工程 4 号' (#383 Groudon -> 不会飞).
  const winGroup = screen.getByTestId('chat-members-node-group-node-win');
  const winRows = within(winGroup).getAllByTestId(/^chat-member-row-/);
  assert.equal(winRows.length, 2);
  assert.ok(winRows[0]!.textContent?.includes('星期五 · Win'));
  assert.ok(winRows[1]!.textContent?.includes('Win 工程 4 号'));
  assert.ok(winRows[1]!.textContent?.includes('不会飞'));

  // v3.5.20 Plan A: Left-clicking row opens lightweight in-chat quick card without leaving chat;
  // clicking "完整档案" inside the card dispatches full-page agent detail event.
  const detailEvents: Array<Record<string, unknown>> = [];
  const onDetail = (e: Event) => detailEvents.push((e as CustomEvent<Record<string, unknown>>).detail);
  window.addEventListener('friday:open-workbench-detail', onDetail);
  try {
    fireEvent.click(within(localRows[1]!).getByRole('button', { name: '查看 工程 1 号 员工档案' }));
    assert.equal(detailEvents.length, 0);
    assert.equal(screen.getByTestId('chat-agent-quick-card').getAttribute('data-agent-id'), 'eng-1');
    fireEvent.click(screen.getByTestId('chat-agent-quick-card-full-profile'));
    assert.equal(detailEvents.length, 1);
    assert.equal(detailEvents[0]?.kind, 'agent');
    assert.equal(detailEvents[0]?.id, 'eng-1');
  } finally {
    window.removeEventListener('friday:open-workbench-detail', onDetail);
  }
  fireEvent.contextMenu(localRows[1]!);
  fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByText('打开终端'));
  assert.equal(onOpenTerminal.mock.calls.length, 1);
  fireEvent.click(within(localRows[1]!).getByRole('button', { name: '与 工程 1 号 单聊' }));
  assert.equal(onStartDm.mock.calls.length, 1);

  // Collapsing node-win persists to localStorage and survives remount.
  const winToggle = screen.getByTestId('chat-members-node-toggle-node-win');
  assert.equal(winToggle.getAttribute('aria-expanded'), 'true');
  fireEvent.click(winToggle);
  assert.equal(winToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(within(winGroup).queryAllByTestId(/^chat-member-row-/).length, 0);
  assert.deepEqual(
    JSON.parse(window.localStorage.getItem(CHAT_MEMBERS_NODE_EXPANDED_STORAGE_KEY) ?? '{}'),
    { 'node-win': false },
  );
  firstRender.unmount();

  render(
    <GroupChatMembersSidebar
      activeChannel={makeMainGroupChannel()}
      members={SAMPLE_MEMBERS}
      unassignedTasks={SAMPLE_UNASSIGNED}
      nodes={SAMPLE_NODES}
      isLoading={false}
      onStartDm={vi.fn(async () => null)}
      onFocusTask={vi.fn()}
    />,
  );
  const restoredWinToggle = screen.getByTestId('chat-members-node-toggle-node-win');
  assert.equal(restoredWinToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(screen.getByTestId('chat-members-node-toggle-local').getAttribute('aria-expanded'), 'true');
  assert.equal(
    within(screen.getByTestId('chat-members-node-group-node-win')).queryAllByTestId(/^chat-member-row-/).length,
    0,
  );
});

test('Project group keeps flat member list intact while benefiting from left-edge resize handle', () => {
  render(
    <GroupChatMembersSidebar
      activeChannel={makeProjectGroupChannel()}
      members={SAMPLE_MEMBERS}
      unassignedTasks={[]}
      nodes={SAMPLE_NODES}
      isLoading={false}
      onStartDm={vi.fn(async () => null)}
      onFocusTask={vi.fn()}
    />,
  );

  assert.ok(screen.getByTestId('project-members-list'));
  assert.equal(screen.queryByTestId('chat-members-online-count'), null);
  assert.equal(screen.queryByTestId('project-group-members-readonly-badge'), null);
  assert.equal(screen.queryAllByTestId(/^chat-members-node-group-/).length, 0);
  assert.ok(screen.getByTestId('group-chat-members-resize-handle'));
  assert.ok(screen.getByText('星期五 · high'));
  assert.ok(screen.getByText('工程 1 号'));
});

test('Archived project group renders 历史成员 heading without redundant readonly or online-count badges', () => {
  render(
    <GroupChatMembersSidebar
      activeChannel={{ ...makeProjectGroupChannel(), projectStatus: 'archived' }}
      members={SAMPLE_MEMBERS}
      unassignedTasks={[]}
      nodes={SAMPLE_NODES}
      isLoading={false}
      onStartDm={vi.fn(async () => null)}
      onFocusTask={vi.fn()}
    />,
  );

  assert.equal(screen.getByTestId('project-group-members-heading').textContent, '历史成员 2');
  assert.equal(screen.queryByTestId('project-group-members-readonly-badge'), null);
  assert.equal(screen.queryByTestId('chat-members-online-count'), null);
});

test('v3.5.2: busy member rows omit 「输入中…」 and extra separator dot in both main group and project group while preserving avatar busy badge, PM, level, and dormant labels', () => {
  const busyMembers: GroupMemberRecord[] = [
    {
      ...SAMPLE_MEMBERS[0],
      agentId: 'friday-high',
      busy: true,
      alive: true,
    },
    {
      ...SAMPLE_MEMBERS[1],
      agentId: 'eng-1',
      busy: true,
      alive: true,
    },
    {
      ...SAMPLE_MEMBERS[3],
      agentId: 'eng-2',
      busy: false,
      alive: false,
    },
  ];
  const avatarIndex = buildAgentAvatarIndex([
    {
      id: 'friday-high',
      nodeId: 'local',
      name: '阿尔宙斯',
      sessionId: 'sess-friday',
      isCoordinator: true,
      provider: 'claude',
      avatarPokemonId: 493,
      level: 45,
      alive: true,
      busy: true,
    },
    {
      id: 'eng-1',
      nodeId: 'local',
      name: '工程 1 号',
      sessionId: 'sess-eng1',
      isCoordinator: false,
      provider: 'codex',
      avatarPokemonId: 8,
      level: 40,
      alive: true,
      busy: true,
    },
    {
      id: 'eng-2',
      nodeId: 'local',
      name: '工程 2 号',
      sessionId: 'sess-eng2',
      isCoordinator: false,
      provider: 'codex',
      avatarPokemonId: 25,
      level: 31,
      alive: false,
      busy: false,
    },
  ]);

  // 1. Main group (`renderSessionRow`): busy rows omit 「输入中…」 in subtitle & title while keeping busy avatar, level, and dormant label.
  const mainView = render(
    <GroupChatMembersSidebar
      activeChannel={makeMainGroupChannel()}
      members={busyMembers}
      unassignedTasks={[]}
      nodes={SAMPLE_NODES}
      agentAvatarIndex={avatarIndex}
      isLoading={false}
      onStartDm={vi.fn(async () => null)}
      onFocusTask={vi.fn()}
    />,
  );
  const mainBusyRow = screen.getByTestId('chat-member-row-local-task-management-sess-eng1');
  assert.equal(mainBusyRow.getAttribute('data-member-status'), 'busy');
  assert.equal(mainBusyRow.textContent?.includes('输入中'), false);
  assert.equal(mainBusyRow.textContent?.includes('工程全栈'), false);
  assert.equal(mainBusyRow.textContent?.includes('Lv.40'), true);
  assert.equal(mainBusyRow.textContent?.includes(' · '), false);
  assert.equal((mainBusyRow.getAttribute('title') ?? '').includes('输入中'), false);
  assert.ok(mainBusyRow.querySelector('[data-avatar-status="busy"]'));
  const mainDormantRow = screen.getByTestId('chat-member-row-local-task-management-sess-eng2');
  assert.equal(mainDormantRow.textContent?.includes('休眠'), true);
  mainView.unmount();

  // 2. Project group (`renderProjectMemberRow`): busy rows omit 「输入中…」 in subtitle & title while keeping busy avatar, PM, level, and dormant label.
  const projectChannelWithPmAndDormant: GroupChannelSummary = {
    ...makeProjectGroupChannel(),
    participants: [
      {
        ...makeProjectGroupChannel().participants[0],
        agentId: 'friday-high',
        memberRole: 'pm',
      },
      {
        ...makeProjectGroupChannel().participants[1],
        agentId: 'eng-1',
        memberRole: 'member',
      },
      {
        key: 'session:local:task-management:sess-eng2',
        kind: 'session',
        nodeId: 'local',
        nodeName: 'MacBook Air',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        agentId: 'eng-2',
        memberRole: 'member',
        sessionId: 'sess-eng2',
        sessionLabel: '工程 2 号',
        label: '工程 2 号',
      },
    ],
  };
  render(
    <GroupChatMembersSidebar
      activeChannel={projectChannelWithPmAndDormant}
      members={busyMembers}
      unassignedTasks={[]}
      nodes={SAMPLE_NODES}
      agentAvatarIndex={avatarIndex}
      isLoading={false}
      onStartDm={vi.fn(async () => null)}
      onFocusTask={vi.fn()}
    />,
  );
  const projectPmRow = screen.getByTestId('chat-member-row-local-_friday-sess-friday');
  assert.equal(projectPmRow.getAttribute('data-member-status'), 'busy');
  assert.equal(projectPmRow.textContent?.includes('输入中'), false);
  assert.equal(projectPmRow.textContent?.includes('总控'), true);
  assert.equal(projectPmRow.textContent?.includes('PM'), true);
  assert.equal(projectPmRow.textContent?.includes('Lv.45'), true);
  assert.equal((projectPmRow.getAttribute('title') ?? '').includes('输入中'), false);
  assert.equal((projectPmRow.getAttribute('title') ?? '').includes('PM'), true);
  assert.ok(projectPmRow.querySelector('[data-avatar-status="busy"]'));

  const projectEngRow = screen.getByTestId('chat-member-row-local-task-management-sess-eng1');
  assert.equal(projectEngRow.getAttribute('data-member-status'), 'busy');
  assert.equal(projectEngRow.textContent?.includes('输入中'), false);
  assert.equal(projectEngRow.textContent?.includes('工程全栈'), false);
  assert.equal(projectEngRow.textContent?.includes('Lv.40'), true);
  assert.equal((projectEngRow.getAttribute('title') ?? '').includes('输入中'), false);
  assert.ok(projectEngRow.querySelector('[data-avatar-status="busy"]'));

  const projectDormantRow = screen.getByTestId('chat-member-row-local-task-management-sess-eng2');
  assert.equal(projectDormantRow.textContent?.includes('休眠'), true);
  assert.equal((projectDormantRow.getAttribute('title') ?? '').includes('休眠'), true);
});

test('v3.5.2 (v3-5-2-drnr): main group preserves distinct agentIds sharing identical displayName, still merges duplicate snapshots of same (nodeId, agentId), isolates cross-node namesakes, routes click & context menu accurately, and keeps busy dot without 「输入中…」', () => {
  const sameNameMembers: GroupMemberRecord[] = [
    // Local coordinator
    makeMember({
      memberId: 'local:_friday:sess-friday',
      nodeId: 'local',
      nodeName: 'MacBook Air',
      taskId: '_friday',
      taskTitle: '星期五',
      role: 'owner',
      agentId: 'friday-high',
      agentRole: '总控',
      avatarPokemonId: 493,
      sessionId: 'sess-friday',
      sessionLabel: '阿尔宙斯',
      provider: 'claude',
      alive: true,
      busy: false,
      repos: [],
    }),
    // Local active agent A (busy) + duplicate stale offline snapshot for same agentId (must merge keeping busy)
    makeMember({
      memberId: 'local:task-management:sess-dup-a',
      nodeId: 'local',
      nodeName: 'MacBook Air',
      taskId: 'task-management',
      taskTitle: 'Agent 任务管理系统',
      role: 'member',
      agentId: 'qa-dup-a',
      agentRole: '前端工程',
      avatarPokemonId: 1,
      sessionId: 'sess-dup-a',
      sessionLabel: '同名测试',
      provider: 'codex',
      alive: true,
      busy: true,
      repos: ['friday'],
    }),
    makeMember({
      memberId: 'local:old-task:sess-dup-a-stale',
      nodeId: 'local',
      nodeName: 'MacBook Air',
      taskId: 'old-task',
      taskTitle: '旧项目',
      role: 'member',
      agentId: 'qa-dup-a',
      agentRole: '前端工程',
      avatarPokemonId: 1,
      sessionId: 'sess-dup-a-stale',
      sessionLabel: '同名测试',
      provider: 'agy',
      alive: false,
      busy: false,
      repos: [],
    }),
    // Local active agent B with identical displayName ('同名测试') and distinct agentId (MUST NOT be swallowed)
    makeMember({
      memberId: 'local:task-management:sess-dup-b',
      nodeId: 'local',
      nodeName: 'MacBook Air',
      taskId: 'task-management',
      taskTitle: 'Agent 任务管理系统',
      role: 'member',
      agentId: 'qa-dup-b',
      agentRole: '后端工程',
      avatarPokemonId: 4,
      sessionId: 'sess-dup-b',
      sessionLabel: '同名测试',
      provider: 'claude',
      alive: true,
      busy: false,
      repos: ['friday'],
    }),
    // Remote Win active agent with identical displayName ('同名测试') (cross-node unaffected)
    makeMember({
      memberId: 'node-win:task-management:sess-dup-win',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      taskId: 'task-management',
      taskTitle: 'Agent 任务管理系统',
      role: 'member',
      agentId: 'qa-dup-win',
      agentRole: '测试验收',
      avatarPokemonId: 7,
      sessionId: 'sess-dup-win',
      sessionLabel: '同名测试',
      provider: 'codex',
      alive: true,
      busy: true,
      repos: [],
    }),
  ];

  const avatarIndex = buildAgentAvatarIndex([
    {
      id: 'friday-high',
      nodeId: 'local',
      name: '阿尔宙斯',
      sessionId: 'sess-friday',
      isCoordinator: true,
      provider: 'claude',
      avatarPokemonId: 493,
      level: 45,
      alive: true,
      busy: false,
    },
    {
      id: 'qa-dup-a',
      nodeId: 'local',
      name: '同名测试',
      sessionId: 'sess-dup-a',
      isCoordinator: false,
      provider: 'codex',
      avatarPokemonId: 1,
      level: 12,
      alive: true,
      busy: true,
    },
    {
      id: 'qa-dup-b',
      nodeId: 'local',
      name: '同名测试',
      sessionId: 'sess-dup-b',
      isCoordinator: false,
      provider: 'claude',
      avatarPokemonId: 4,
      level: 18,
      alive: true,
      busy: false,
    },
    {
      id: 'qa-dup-win',
      nodeId: 'node-win',
      name: '同名测试',
      sessionId: 'sess-dup-win',
      isCoordinator: false,
      provider: 'codex',
      avatarPokemonId: 7,
      level: 20,
      alive: true,
      busy: true,
    },
  ]);

  const onStartDm = vi.fn(
    async (_target: { toAgentId?: string; toSessionId?: string; toNodeId?: string }) => null,
  );
  const onOpenTerminal = vi.fn();

  render(
    <GroupChatMembersSidebar
      activeChannel={makeMainGroupChannel()}
      members={sameNameMembers}
      unassignedTasks={[]}
      nodes={SAMPLE_NODES}
      agentAvatarIndex={avatarIndex}
      isLoading={false}
      onStartDm={onStartDm}
      onOpenTerminal={onOpenTerminal}
      onFocusTask={vi.fn()}
    />,
  );

  // Local group must keep coordinator + BOTH distinct same-name agents (3 rows total; stale duplicate of qa-dup-a merged).
  const localGroup = screen.getByTestId('chat-members-node-group-local');
  const localRows = within(localGroup).getAllByTestId(/^chat-member-row-/);
  assert.equal(localRows.length, 3);
  const rowA = screen.getByTestId('chat-member-row-local-task-management-sess-dup-a');
  const rowB = screen.getByTestId('chat-member-row-local-task-management-sess-dup-b');
  assert.equal(screen.queryByTestId('chat-member-row-local-old-task-sess-dup-a-stale'), null);

  // Busy dot preserved & 「输入中…」 omitted on busy same-name rows.
  assert.equal(rowA.getAttribute('data-member-status'), 'busy');
  assert.ok(rowA.querySelector('[data-avatar-status="busy"]'));
  assert.equal(rowA.textContent?.includes('输入中'), false);
  assert.equal((rowA.getAttribute('title') ?? '').includes('输入中'), false);
  assert.equal(rowA.textContent?.includes('前端工程'), false);
  assert.equal(rowA.textContent?.includes('Lv.12'), true);

  assert.equal(rowB.getAttribute('data-member-status'), 'idle');
  assert.equal(rowB.textContent?.includes('后端工程'), false);
  assert.equal(rowB.textContent?.includes('Lv.18'), true);

  // Cross-node namesake preserved independently in node-win group with busy dot and no 「输入中…」.
  const winGroup = screen.getByTestId('chat-members-node-group-node-win');
  const winRows = within(winGroup).getAllByTestId(/^chat-member-row-/);
  assert.equal(winRows.length, 1);
  const rowWin = screen.getByTestId('chat-member-row-node-win-task-management-sess-dup-win');
  assert.equal(rowWin.getAttribute('data-member-status'), 'busy');
  assert.ok(rowWin.querySelector('[data-avatar-status="busy"]'));
  assert.equal(rowWin.textContent?.includes('输入中'), false);

  // Left-click on each namesake opens THAT SPECIFIC agent's lightweight quick card -> 完整档案 routes accurately.
  const detailEvents: Array<Record<string, unknown>> = [];
  const onDetail = (e: Event) => detailEvents.push((e as CustomEvent<Record<string, unknown>>).detail);
  window.addEventListener('friday:open-workbench-detail', onDetail);
  try {
    for (const [row, expectedId, expectedNode] of [
      [rowA, 'qa-dup-a', 'local'],
      [rowB, 'qa-dup-b', 'local'],
      [rowWin, 'qa-dup-win', 'node-win'],
    ] as const) {
      fireEvent.click(within(row).getByRole('button', { name: '查看 同名测试 员工档案' }));
      const card = screen.getByTestId('chat-agent-quick-card');
      assert.equal(card.getAttribute('data-agent-id'), expectedId);
      assert.equal(card.getAttribute('data-node-id'), expectedNode);
      fireEvent.click(screen.getByTestId('chat-agent-quick-card-full-profile'));
    }
  } finally {
    window.removeEventListener('friday:open-workbench-detail', onDetail);
  }
  assert.deepEqual(
    detailEvents.map((e) => ({ kind: e.kind, id: e.id, nodeId: e.nodeId })),
    [
      { kind: 'agent', id: 'qa-dup-a', nodeId: 'local' },
      { kind: 'agent', id: 'qa-dup-b', nodeId: 'local' },
      { kind: 'agent', id: 'qa-dup-win', nodeId: 'node-win' },
    ],
  );

  // Right-click context menu on each namesake routes 打开终端 & 发起单聊 to THAT SPECIFIC agent.
  fireEvent.contextMenu(rowA, { clientX: 200, clientY: 160 });
  fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByRole('menuitem', { name: '打开终端' }));
  fireEvent.contextMenu(rowB, { clientX: 200, clientY: 200 });
  fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByRole('menuitem', { name: '打开终端' }));
  fireEvent.contextMenu(rowWin, { clientX: 200, clientY: 240 });
  fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByRole('menuitem', { name: '打开终端' }));
  assert.deepEqual(
    onOpenTerminal.mock.calls.map((c) => ({
      agentId: c[0]?.agentId,
      sessionId: c[0]?.sessionId,
      nodeId: c[0]?.nodeId,
    })),
    [
      { agentId: 'qa-dup-a', sessionId: 'sess-dup-a', nodeId: 'local' },
      { agentId: 'qa-dup-b', sessionId: 'sess-dup-b', nodeId: 'local' },
      { agentId: 'qa-dup-win', sessionId: 'sess-dup-win', nodeId: 'node-win' },
    ],
  );

  fireEvent.contextMenu(rowA, { clientX: 200, clientY: 160 });
  fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByRole('menuitem', { name: '发起单聊' }));
  fireEvent.contextMenu(rowB, { clientX: 200, clientY: 200 });
  fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByRole('menuitem', { name: '发起单聊' }));
  assert.deepEqual(
    onStartDm.mock.calls.map((c) => ({
      toAgentId: c[0]?.toAgentId,
      toSessionId: c[0]?.toSessionId,
      toNodeId: c[0]?.toNodeId,
    })),
    [
      { toAgentId: 'qa-dup-a', toSessionId: 'sess-dup-a', toNodeId: 'local' },
      { toAgentId: 'qa-dup-b', toSessionId: 'sess-dup-b', toNodeId: 'local' },
    ],
  );
});

test('v3.5.2 (v3-5-2-drnr): preserves case-sensitive agentIds (qa-A vs qa-a) on the same node and prevents busy legacy rows of superseded sessions from overwriting live agent session/identity', () => {
  const members: GroupMemberRecord[] = [
    // Two distinct same-name agents on the same node whose IDs differ only by letter case.
    makeMember({
      memberId: 'local:task-management:sess-upper',
      nodeId: 'local',
      nodeName: 'MacBook Air',
      taskId: 'task-management',
      taskTitle: 'Agent 任务管理系统',
      role: 'member',
      agentId: 'qa-A',
      agentRole: '前端工程',
      avatarPokemonId: 1,
      sessionId: 'sess-upper',
      sessionLabel: '同名大小写',
      provider: 'codex',
      alive: true,
      busy: false,
      repos: [],
    }),
    makeMember({
      memberId: 'local:task-management:new',
      nodeId: 'local',
      nodeName: 'MacBook Air',
      taskId: 'task-management',
      taskTitle: 'Agent 任务管理系统',
      role: 'member',
      agentId: 'qa-a',
      agentRole: '后端工程',
      avatarPokemonId: 4,
      sessionId: 'new',
      sessionLabel: '同名大小写',
      provider: 'codex',
      alive: true,
      busy: false,
      repos: [],
    }),
    // Superseded offline AGY snapshot for qa-a.
    makeMember({
      memberId: 'local:task-management:old',
      nodeId: 'local',
      nodeName: 'MacBook Air',
      taskId: 'task-management',
      taskTitle: 'Agent 任务管理系统',
      role: 'member',
      agentId: 'qa-a',
      agentRole: '后端工程',
      avatarPokemonId: 4,
      sessionId: 'old',
      sessionLabel: '同名大小写',
      provider: 'agy',
      alive: false,
      busy: false,
      repos: [],
    }),
    // Agentless legacy busy record carrying the superseded `old` sessionId — MUST NOT overwrite `qa-a + new` or spawn a ghost row.
    makeMember({
      memberId: 'local:legacy-task:old',
      nodeId: 'local',
      nodeName: 'MacBook Air',
      taskId: 'legacy-task',
      taskTitle: '旧任务',
      role: 'member',
      sessionId: 'old',
      sessionLabel: '同名大小写',
      provider: 'agy',
      alive: true,
      busy: true,
      repos: [],
    }),
  ];

  const avatarIndex = buildAgentAvatarIndex([
    {
      id: 'qa-A',
      nodeId: 'local',
      name: '同名大小写',
      sessionId: 'sess-upper',
      isCoordinator: false,
      provider: 'codex',
      avatarPokemonId: 1,
      level: 10,
      alive: true,
      busy: false,
    },
    {
      id: 'qa-a',
      nodeId: 'local',
      name: '同名大小写',
      sessionId: 'new',
      isCoordinator: false,
      provider: 'codex',
      avatarPokemonId: 4,
      level: 11,
      alive: true,
      busy: false,
    },
  ]);

  const onStartDm = vi.fn(
    async (_target: { toAgentId?: string; toSessionId?: string; toNodeId?: string }) => null,
  );
  const onOpenTerminal = vi.fn();

  render(
    <GroupChatMembersSidebar
      activeChannel={makeMainGroupChannel()}
      members={members}
      unassignedTasks={[]}
      nodes={SAMPLE_NODES}
      agentAvatarIndex={avatarIndex}
      isLoading={false}
      onStartDm={onStartDm}
      onOpenTerminal={onOpenTerminal}
      onFocusTask={vi.fn()}
    />,
  );

  // Exactly 2 rows (qa-A and qa-a); superseded `old` neither overwrites `qa-a` nor spawns a 3rd ghost row.
  const rows = screen.getAllByTestId(/^chat-member-row-/);
  assert.equal(rows.length, 2);
  const upperRow = screen.getByTestId('chat-member-row-local-task-management-sess-upper');
  const lowerRow = screen.getByTestId('chat-member-row-local-task-management-new');
  assert.equal(screen.queryByTestId('chat-member-row-local-legacy-task-old'), null);
  assert.equal(lowerRow.getAttribute('data-member-status'), 'idle');

  // Right-click terminal & DM confirm exact case-sensitive IDs and live `new` session preserved.
  for (const row of [upperRow, lowerRow]) {
    fireEvent.contextMenu(row, { clientX: 180, clientY: 160 });
    fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByRole('menuitem', { name: '打开终端' }));
    fireEvent.contextMenu(row, { clientX: 180, clientY: 180 });
    fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByRole('menuitem', { name: '发起单聊' }));
  }

  assert.deepEqual(
    onOpenTerminal.mock.calls.map((c) => [c[0]?.agentId, c[0]?.sessionId, c[0]?.provider]),
    [
      ['qa-A', 'sess-upper', 'codex'],
      ['qa-a', 'new', 'codex'],
    ],
  );
  assert.deepEqual(
    onStartDm.mock.calls.map((c) => [c[0]?.toAgentId, c[0]?.toSessionId]),
    [
      ['qa-A', 'sess-upper'],
      ['qa-a', 'new'],
    ],
  );
});

test('v3.5.2 (v3-5-2-drnr round 2): after hydrateMembersWithAgentAvatarIndex, authoritative (provider, sessionId) strictly outranks busy stale/mismatched snapshots across all 3 hydration paths and pre-bind empty sessions', () => {
  const boundAvatarIndex = buildAgentAvatarIndex([
    {
      id: 'qa-a',
      nodeId: 'local',
      name: '同名测试',
      sessionId: 'new',
      isCoordinator: false,
      provider: 'codex',
      avatarPokemonId: 4,
      level: 11,
      alive: true,
      busy: false,
    },
  ]);

  const currentBoundRow = makeMember({
    memberId: 'local:lab:new',
    nodeId: 'local',
    nodeName: 'MacBook Air',
    taskId: 'lab',
    taskTitle: 'Lab 项目',
    role: 'member',
    agentId: 'qa-a',
    agentRole: '后端工程',
    avatarPokemonId: 4,
    sessionId: 'new',
    sessionLabel: '同名测试',
    provider: 'codex',
    alive: true,
    busy: false,
    repos: [],
  });

  const scenarios: Array<{ label: string; rawMembers: GroupMemberRecord[] }> = [
    {
      label: '1. agentless busy row matching sessionId=new but mismatched provider=agy / taskId=legacy',
      rawMembers: [
        makeMember({
          memberId: 'local:legacy:new',
          nodeId: 'local',
          nodeName: 'MacBook Air',
          taskId: 'legacy',
          taskTitle: '历史项目',
          role: 'member',
          sessionId: 'new',
          sessionLabel: '同名测试',
          provider: 'agy',
          alive: true,
          busy: true,
          repos: [],
        }),
        currentBoundRow,
      ],
    },
    {
      label: '2. agentless busy row with old sessionId and taskId=qa-a alongside offline old snapshot',
      rawMembers: [
        makeMember({
          memberId: 'local:qa-a:old',
          nodeId: 'local',
          nodeName: 'MacBook Air',
          taskId: 'qa-a',
          taskTitle: '同名测试',
          role: 'member',
          sessionId: 'old',
          sessionLabel: '同名测试',
          provider: 'agy',
          alive: true,
          busy: true,
          repos: [],
        }),
        makeMember({
          memberId: 'local:qa-a:old',
          nodeId: 'local',
          nodeName: 'MacBook Air',
          taskId: 'qa-a',
          taskTitle: '同名测试',
          role: 'member',
          agentId: 'qa-a',
          sessionId: 'old',
          sessionLabel: '同名测试',
          provider: 'agy',
          alive: false,
          busy: false,
          repos: [],
        }),
        currentBoundRow,
      ],
    },
    {
      label: '3. explicit qa-a busy row with stale sessionId=old and provider=agy',
      rawMembers: [
        makeMember({
          memberId: 'local:lab:old',
          nodeId: 'local',
          nodeName: 'MacBook Air',
          taskId: 'lab',
          taskTitle: 'Lab 项目',
          role: 'member',
          agentId: 'qa-a',
          sessionId: 'old',
          sessionLabel: '同名测试',
          provider: 'agy',
          alive: true,
          busy: true,
          repos: [],
        }),
        currentBoundRow,
      ],
    },
  ];

  for (const scenario of scenarios) {
    const hydrated = hydrateMembersWithAgentAvatarIndex(scenario.rawMembers, boundAvatarIndex);
    const onStartDm = vi.fn(
      async (_target: { toAgentId?: string; toMemberId?: string; toSessionId?: string; toNodeId?: string }) => null,
    );
    const onOpenTerminal = vi.fn();

    const view = render(
      <GroupChatMembersSidebar
        activeChannel={makeMainGroupChannel()}
        members={hydrated}
        unassignedTasks={[]}
        nodes={SAMPLE_NODES}
        agentAvatarIndex={boundAvatarIndex}
        isLoading={false}
        onStartDm={onStartDm}
        onOpenTerminal={onOpenTerminal}
        onFocusTask={vi.fn()}
      />,
    );

    const rows = screen.getAllByTestId(/^chat-member-row-/);
    assert.equal(rows.length, 1, scenario.label);
    const row = rows[0]!;
    fireEvent.contextMenu(row, { clientX: 180, clientY: 160 });
    fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByRole('menuitem', { name: '打开终端' }));
    fireEvent.contextMenu(row, { clientX: 180, clientY: 180 });
    fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByRole('menuitem', { name: '发起单聊' }));

    assert.deepEqual(
      [onOpenTerminal.mock.calls[0]?.[0]?.sessionId, onOpenTerminal.mock.calls[0]?.[0]?.provider, onOpenTerminal.mock.calls[0]?.[0]?.taskId],
      ['new', 'codex', 'lab'],
      scenario.label,
    );
    assert.deepEqual(
      [onStartDm.mock.calls[0]?.[0]?.toAgentId, onStartDm.mock.calls[0]?.[0]?.toMemberId, onStartDm.mock.calls[0]?.[0]?.toSessionId],
      ['qa-a', 'local:lab:new', 'new'],
      scenario.label,
    );
    view.unmount();
  }

  // 4. Pre-binding empty session after engine switch (`authMeta.sessionId === null`, `provider === 'codex'`):
  // stale busy AGY `old` row must NOT overwrite the empty-session Codex row.
  const preBindAvatarIndex = buildAgentAvatarIndex([
    {
      id: 'qa-a',
      nodeId: 'local',
      name: '同名测试',
      sessionId: null,
      isCoordinator: false,
      provider: 'codex',
      avatarPokemonId: 4,
      level: 11,
      alive: false,
      busy: false,
    },
  ]);
  const preBindHydrated = hydrateMembersWithAgentAvatarIndex(
    [
      makeMember({
        memberId: 'local:lab:old',
        nodeId: 'local',
        nodeName: 'MacBook Air',
        taskId: 'lab',
        taskTitle: 'Lab 项目',
        role: 'member',
        agentId: 'qa-a',
        sessionId: 'old',
        sessionLabel: '同名测试',
        provider: 'agy',
        alive: true,
        busy: true,
        repos: [],
      }),
      makeMember({
        memberId: 'local:lab',
        nodeId: 'local',
        nodeName: 'MacBook Air',
        taskId: 'lab',
        taskTitle: 'Lab 项目',
        role: 'member',
        agentId: 'qa-a',
        sessionId: null,
        sessionLabel: '同名测试',
        provider: 'codex',
        alive: false,
        busy: false,
        repos: [],
      }),
    ],
    preBindAvatarIndex,
  );

  const onPreBindDm = vi.fn(
    async (_target: { toAgentId?: string; toMemberId?: string; toSessionId?: string; toNodeId?: string }) => null,
  );
  const onPreBindTerm = vi.fn();
  render(
    <GroupChatMembersSidebar
      activeChannel={makeMainGroupChannel()}
      members={preBindHydrated}
      unassignedTasks={[]}
      nodes={SAMPLE_NODES}
      agentAvatarIndex={preBindAvatarIndex}
      isLoading={false}
      onStartDm={onPreBindDm}
      onOpenTerminal={onPreBindTerm}
      onFocusTask={vi.fn()}
    />,
  );
  const preBindRows = screen.getAllByTestId(/^chat-member-row-/);
  assert.equal(preBindRows.length, 1);
  fireEvent.contextMenu(preBindRows[0]!, { clientX: 180, clientY: 160 });
  fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByRole('menuitem', { name: '打开终端' }));
  fireEvent.contextMenu(preBindRows[0]!, { clientX: 180, clientY: 180 });
  fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByRole('menuitem', { name: '发起单聊' }));
  assert.deepEqual(
    [onPreBindTerm.mock.calls[0]?.[0]?.sessionId, onPreBindTerm.mock.calls[0]?.[0]?.provider, onPreBindTerm.mock.calls[0]?.[0]?.taskId],
    [null, 'codex', 'lab'],
  );
  assert.deepEqual(
    [onPreBindDm.mock.calls[0]?.[0]?.toAgentId, onPreBindDm.mock.calls[0]?.[0]?.toMemberId, onPreBindDm.mock.calls[0]?.[0]?.toSessionId],
    ['qa-a', 'agent:local:qa-a', undefined],
  );
});

test('v3.5.2 (v3-5-2-drnr solo stale row): reconciles targets and respects explicit alive=true / alive=false / omitted alive + offline node priority', () => {
  const cases: Array<{
    label: string;
    authSessionId: string | null;
    authAlive?: boolean;
    authBusy?: boolean;
    nodeId?: string;
    nodes?: GroupMemberNodeStatus[];
    expectedStatus: 'busy' | 'idle' | 'offline';
    expectDormantText?: boolean;
  }> = [
    {
      label: 'omitted alive (unbound null) -> fallback item.alive=true, clear stale busy -> idle',
      authSessionId: null,
      expectedStatus: 'idle',
    },
    {
      label: 'omitted alive (bound new) -> fallback item.alive=true, clear stale busy -> idle',
      authSessionId: 'new',
      expectedStatus: 'idle',
    },
    {
      label: 'explicit alive=false, busy=false (unbound null) -> dormant (offline + 休眠)',
      authSessionId: null,
      authAlive: false,
      authBusy: false,
      expectedStatus: 'offline',
      expectDormantText: true,
    },
    {
      label: 'explicit alive=false, busy=false (bound new) -> dormant (offline + 休眠)',
      authSessionId: 'new',
      authAlive: false,
      authBusy: false,
      expectedStatus: 'offline',
      expectDormantText: true,
    },
    {
      label: 'explicit alive=true, busy=false (bound new) -> idle',
      authSessionId: 'new',
      authAlive: true,
      authBusy: false,
      expectedStatus: 'idle',
    },
    {
      label: 'explicit alive=true, busy=true (bound new) -> busy (with avatar dot, no 输入中…)',
      authSessionId: 'new',
      authAlive: true,
      authBusy: true,
      expectedStatus: 'busy',
    },
    {
      label: 'offline remote node always wins over explicit alive=true, busy=true',
      authSessionId: 'new',
      authAlive: true,
      authBusy: true,
      nodeId: 'node-win',
      nodes: [
        SAMPLE_NODES[0]!,
        { ...SAMPLE_NODES[1]!, reachable: false },
      ],
      expectedStatus: 'offline',
    },
  ];

  for (const tc of cases) {
    const nodeId = tc.nodeId ?? 'local';
    const meta = buildAgentAvatarIndex([
      {
        id: 'qa-a',
        name: '同名',
        nodeId,
        provider: 'codex',
        sessionId: tc.authSessionId,
        ...(tc.authAlive !== undefined ? { alive: tc.authAlive } : {}),
        ...(tc.authBusy !== undefined ? { busy: tc.authBusy } : {}),
        projects: [{ projectId: 'lab', projectTitle: '实验' }],
      },
    ]);
    const staleOnly = hydrateMembersWithAgentAvatarIndex(
      [
        makeMember({
          memberId: `${nodeId}:lab:old`,
          nodeId,
          nodeName: nodeId === 'local' ? 'MacBook Air' : 'Win工作机',
          taskId: 'lab',
          taskTitle: '实验',
          role: 'member',
          agentId: 'qa-a',
          agentRole: '项目验收',
          sessionId: 'old',
          sessionLabel: '同名',
          provider: 'agy',
          alive: true,
          busy: true,
          repos: [],
        }),
      ],
      meta,
    );

    const onStartDm = vi.fn(
      async (_target: { toAgentId?: string; toMemberId?: string; toSessionId?: string; toTaskId?: string }) => null,
    );
    const onOpenTerminal = vi.fn();

    const view = render(
      <GroupChatMembersSidebar
        activeChannel={makeMainGroupChannel()}
        members={staleOnly}
        unassignedTasks={[]}
        nodes={tc.nodes ?? SAMPLE_NODES}
        agentAvatarIndex={meta}
        isLoading={false}
        onStartDm={onStartDm}
        onOpenTerminal={onOpenTerminal}
        onFocusTask={vi.fn()}
      />,
    );

    const rows = screen.getAllByTestId(/^chat-member-row-/);
    assert.equal(rows.length, 1, tc.label);
    const row = rows[0]!;
    assert.equal(row.getAttribute('data-member-status'), tc.expectedStatus, tc.label);
    assert.equal(row.textContent?.includes('输入中'), false, tc.label);
    if (tc.expectDormantText) {
      assert.equal(row.textContent?.includes('休眠'), true, tc.label);
    }
    if (tc.expectedStatus === 'busy') {
      assert.ok(row.querySelector('[data-avatar-status="busy"]'), tc.label);
    } else {
      assert.equal(row.querySelector('[data-avatar-status="busy"]'), null, tc.label);
    }

    if (nodeId === 'local') {
      fireEvent.contextMenu(row, { clientX: 200, clientY: 160 });
      fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByRole('menuitem', { name: '打开终端' }));
      fireEvent.contextMenu(row, { clientX: 200, clientY: 180 });
      fireEvent.click(within(screen.getByTestId('chat-member-context-menu')).getByRole('menuitem', { name: '发起单聊' }));

      const expectedMemberId = tc.authSessionId ? `${nodeId}:lab:${tc.authSessionId}` : `agent:${nodeId}:qa-a`;
      const t = onOpenTerminal.mock.calls[0]?.[0];
      const d = onStartDm.mock.calls[0]?.[0];
      assert.deepEqual(
        [t?.agentId, t?.sessionId, t?.provider, t?.taskId, t?.memberId],
        ['qa-a', tc.authSessionId, 'codex', 'lab', expectedMemberId],
        tc.label,
      );
      assert.deepEqual(
        [d?.toAgentId, d?.toSessionId, d?.toTaskId, d?.toMemberId],
        ['qa-a', tc.authSessionId ?? undefined, 'lab', expectedMemberId],
        tc.label,
      );
    }
    view.unmount();
  }
});
