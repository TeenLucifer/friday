import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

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
  const onStartDm = vi.fn(async () => null);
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

  // Local group: coordinator '星期五 · high' (canonical name, NOT bare 'high') pinned first, then busy '工程 1 号' (deduplicated!), then offline '工程 2 号'.
  const localGroup = screen.getByTestId('chat-members-node-group-local');
  const localRows = within(localGroup).getAllByTestId(/^chat-member-row-/);
  assert.equal(localRows.length, 3);
  assert.ok(localRows[0]!.textContent?.includes('星期五 · high'));
  assert.equal(localRows[0]!.textContent?.includes('创世神'), false);
  assert.ok(localRows[1]!.textContent?.includes('工程 1 号'));
  assert.equal(localRows[1]!.getAttribute('data-member-status'), 'busy');
  assert.ok(localRows[2]!.textContent?.includes('工程 2 号'));
  assert.equal(localRows[2]!.getAttribute('data-member-status'), 'offline');

  // Win group: coordinator '星期五 · Win' pinned above online 'Win 工程 4 号' (decluttered easter-egg badge in v3.4.2).
  const winGroup = screen.getByTestId('chat-members-node-group-node-win');
  const winRows = within(winGroup).getAllByTestId(/^chat-member-row-/);
  assert.equal(winRows.length, 2);
  assert.ok(winRows[0]!.textContent?.includes('星期五 · Win'));
  assert.ok(winRows[1]!.textContent?.includes('Win 工程 4 号'));
  assert.equal(winRows[1]!.textContent?.includes('不会飞'), false);

  // Left-clicking row opens full-page agent profile; right-clicking -> 打开终端 opens terminal; hover DM triggers onStartDm.
  const detailEvents: Array<Record<string, unknown>> = [];
  const onDetail = (e: Event) => detailEvents.push((e as CustomEvent<Record<string, unknown>>).detail);
  window.addEventListener('friday:open-workbench-detail', onDetail);
  try {
    fireEvent.click(within(localRows[1]!).getByRole('button', { name: '查看 工程 1 号 员工档案' }));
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
