import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type {
  GroupChannelSummary,
  GroupMemberRecord,
  WorkbenchTask,
} from '@/shared/types';

const mockOpenGroupChat = vi.fn();
const mockStartDmChannel = vi.fn();
const mockRefreshChannels = vi.fn(async () => undefined);
const mockRefreshMembers = vi.fn(async () => undefined);
const mockOpenRepoDrawer = vi.fn();
const mockRefreshTasks = vi.fn(async () => undefined);
const mockOpenNewTerminal = vi.fn();
let mockActiveRepoDrawer: { name: string; path: string; nodeId?: string } | null = null;

const SAMPLE_CHANNELS: GroupChannelSummary[] = [
  {
    id: 'group',
    kind: 'group',
    title: '工作群',
    participants: [],
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:12:00.000Z',
    lastMessageSortKey: '0000001764807120000:msg-10',
    lastMessagePreview: '最新群消息',
    lastMessageAt: '2026-12-04T00:12:00.000Z',
    lastSenderName: '星期五',
    unreadCount: 2,
  },
  {
    id: 'dm:session:local:task-management:s1__task:local:_friday',
    kind: 'dm',
    title: '星期五 ↔ 前端改造',
    participants: [
      { key: 'task:local:_friday', kind: 'owner', nodeId: 'local', taskId: '_friday', label: '星期五' },
      {
        key: 'session:local:task-management:s1',
        kind: 'session',
        nodeId: 'local',
        taskId: 'task-management',
        taskTitle: 'Agent 任务管理系统',
        sessionId: 's1',
        sessionLabel: '前端改造',
        label: '前端改造',
      },
    ],
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:13:00.000Z',
    lastMessageSortKey: '0000001764807180000:msg-11',
    lastMessagePreview: '收到，马上改',
    lastMessageAt: '2026-12-04T00:13:00.000Z',
    lastSenderName: '前端改造',
    unreadCount: 3,
  },
];

const SAMPLE_MEMBERS: GroupMemberRecord[] = [
  {
    memberId: 'local:_friday:f1',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: '_friday',
    taskTitle: '星期五',
    taskStatus: 'in_progress',
    repos: [],
    sessionId: 'f1',
    provider: 'agy',
    sessionLabel: 'high',
    role: 'owner',
    mentionHandle: '@星期五',
    alive: true,
    busy: false,
    state: 'idle',
    lastMessageAt: null,
    messageCount: 0,
  },
];

const SAMPLE_TASKS: WorkbenchTask[] = [
  {
    id: 'task-1',
    title: '侧栏融合改造',
    status: 'in_progress',
    priority: 'medium',
    repos: ['claudecodeui'],
    sessions: [{ provider: 'agy', id: 'sess-sidebar-1', label: '前端重构' }],
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    checklist: { done: 0, total: 0 },
    taskDir: '/Users/dev/workbench/tasks/task-1',
    readmePath: '/Users/dev/workbench/tasks/task-1/README.md',
    files: [],
  },
];

vi.mock('@/modules/group-chat', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/modules/group-chat');
  const buildIndex = actual.buildAgentAvatarIndex as (
    records: Array<{ id: string; nodeId: string; sessionId: string; name: string; avatarPokemonId: number }>,
  ) => unknown;
  const mockAvatarIndex = buildIndex([
    {
      id: 'eng-1',
      nodeId: 'local',
      sessionId: 's1',
      name: '工程 1 号',
      avatarPokemonId: 150,
    },
  ]);
  return {
    ...actual,
    useGroupChatOptional: () => ({
      isOpen: false,
      channels: SAMPLE_CHANNELS,
      activeChannelId: 'group',
      activeChannel: SAMPLE_CHANNELS[0],
      messagesByChannel: {},
      messages: [],
      hasMore: false,
      isLoading: false,
      isLoadingChannels: false,
      isLoadingMembers: false,
      isLoadingOlder: false,
      isSending: false,
      error: null,
      unreadCount: 5,
      totalUnreadCount: 5,
      connectionStatus: 'connected' as const,
      notifications: [],
      members: SAMPLE_MEMBERS,
      unassignedTasks: [],
      memberNodes: [],
      agentAvatarIndex: mockAvatarIndex,
      selectChannel: vi.fn(),
      startDmChannel: mockStartDmChannel,
      openGroupChat: mockOpenGroupChat,
      setPanelActive: vi.fn(),
      registerOpenGroupChatPanel: vi.fn(() => () => undefined),
      refreshChannels: mockRefreshChannels,
      refreshMembers: mockRefreshMembers,
      refreshAgentAvatars: vi.fn(),
      refreshMessages: vi.fn(),
      loadOlderMessages: vi.fn(),
      sendMessage: vi.fn(),
      markRead: vi.fn(),
      dismissNotification: vi.fn(),
    }),
    useGroupChatDraftsOptional: () => ({
      draftsByChannel: {},
      setChannelDraftText: vi.fn(),
      setChannelDraftImages: vi.fn(),
      clearChannelDraft: vi.fn(),
    }),
  };
});

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: SAMPLE_TASKS,
    localFridayTask: null,
    activeNodeId: 'local',
    focusedNodeId: 'local',
    availableRepos: [],
    workbenchRoot: '/Users/dev/workbench',
    workbenchProjectId: 'p1',
    selectedTaskId: 'task-1',
    setSelectedTaskId: vi.fn(),
    setFocusedTask: vi.fn(),
    getNodeSnapshot: vi.fn(),
    activeRepoDrawer: mockActiveRepoDrawer,
    openRepoDrawer: mockOpenRepoDrawer,
    toggleRepoDrawer: vi.fn(),
    toggleRepoByName: vi.fn(),
    repoGitSummaries: {},
    isLoading: false,
    isLoadingArchived: false,
    includeArchived: false,
    isActiveNodeOffline: false,
    error: null,
    refreshTasks: mockRefreshTasks,
    loadArchivedTasks: vi.fn(),
    createTask: vi.fn(),
    updateTask: vi.fn(),
    renameSession: vi.fn(),
    addChecklistItem: vi.fn(),
    updateChecklistItem: vi.fn(),
    deleteChecklistItem: vi.fn(),
    addArtifact: vi.fn(),
    deleteArtifact: vi.fn(),
    deleteTask: vi.fn(),
    workspaceActions: {
      openKanban: vi.fn(),
      openNewTerminal: mockOpenNewTerminal,
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
    },
    registerWorkspaceActions: vi.fn(() => () => undefined),
  }),
  TaskFormModal: () => null,
}));

vi.mock('@/modules/nodes', () => ({
  isNodeOnline: (node: { isLocal?: boolean; status?: string }) => Boolean(node?.isLocal || node?.status === 'online'),
  useNodes: () => ({
    selfPeerId: 'local',
    nodes: [{ id: 'local', displayName: '本机', isLocal: true, status: 'online', platform: 'darwin' }],
    onlineNodes: [{ id: 'local', displayName: '本机', isLocal: true, status: 'online', platform: 'darwin' }],
    activeNodeId: 'local',
    activeNode: { id: 'local', displayName: '本机', isLocal: true, status: 'online', platform: 'darwin' },
    setActiveNodeId: vi.fn(),
    isLocalNodeId: (nodeId?: string | null) => !nodeId || nodeId === 'local',
    isNodeOffline: () => false,
    refreshNodes: vi.fn(),
  }),
  NodeManagerModal: () => null,
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set<string>(),
  useBusySessionIdSetOptional: () => new Set<string>(),
}));

vi.mock('@/modules/sidebar/SidebarRepoFilesPanel', () => ({
  default: () => <div data-repo-files-panel data-testid="floating-repo-files-panel" />,
}));

const { default: SidebarContent } = await import('@/modules/sidebar/SidebarContent');
const { default: SidebarActivityRail, normalizeSidebarMode } = await import('@/modules/sidebar/SidebarActivityRail');

const fakeT = ((key: string) => key) as unknown as TFunction;

beforeEach(() => {
  mockActiveRepoDrawer = null;
  setCurrentSelfPeerId('local');
  mockOpenGroupChat.mockReset();
  mockStartDmChannel.mockReset();
  mockOpenRepoDrawer.mockReset();
  mockOpenNewTerminal.mockReset();
});

afterEach(() => {
  cleanup();
  setCurrentSelfPeerId('');
  window.localStorage.removeItem('friday.v3.sidebar-workbench-sections');
});

test('Desktop SidebarContent renders minimalist Chat & Files drawers and returns null for full-width Workbench (tasks) mode', () => {
  const onCollapseSidebar = vi.fn();
  const { container } = render(
    <SidebarContent
      isPWA={false}
      isMobile={false}
      isLoading={false}
      projects={[]}
      selectedSession={null}
      searchFilter=""
      onSearchFilterChange={vi.fn()}
      onClearSearchFilter={vi.fn()}
      onDeleteSession={vi.fn()}
      onCollapseSidebar={onCollapseSidebar}
      t={fakeT}
    />,
  );

  // 1. Default desktop mode is Chat ("消息"): minimalist header + frameless "+" icon + always-visible search capsule.
  assert.equal(Boolean(screen.queryByTestId('sidebar-mode-switcher')), false);
  assert.equal(screen.getByTestId('sidebar-drawer-title').textContent?.includes('消息'), true);
  assert.ok(screen.getByTestId('sidebar-search-bar'));
  assert.equal(screen.queryByTestId('sidebar-search-shortcut-hint'), null);
  assert.equal(Boolean(screen.queryByTestId('sidebar-inline-search-toggle')), false);
  const chatCapsuleInput = within(screen.getByTestId('sidebar-search-bar')).getByRole('textbox');
  assert.equal(chatCapsuleInput.getAttribute('placeholder'), '搜索…');
  // D-P0-1: Cmd/Ctrl+K belongs exclusively to global CommandPalette and MUST NOT hijack focus into sidebar search.
  (document.activeElement as HTMLElement | null)?.blur?.();
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, metaKey: false, bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, ctrlKey: false, bubbles: true, cancelable: true }));
  });
  assert.notEqual(document.activeElement, chatCapsuleInput);
  // Pressing "/" focuses the permanent chat search capsule cleanly.
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'groupChat' } }));
  });
  assert.equal(document.activeElement, chatCapsuleInput);
  assert.equal(screen.getByTestId('chat-channel-item-group').getAttribute('data-active'), 'true');
  assert.equal(Boolean(screen.queryByTestId('sidebar-chat-footer')), false);
  assert.equal(screen.queryByTestId('sidebar-header-collapse-button'), null);
  const newDmButtons = screen.getAllByTestId('chat-new-dm-button');
  assert.equal(newDmButtons.length, 1);
  assert.equal(newDmButtons[0]?.textContent?.trim(), '');
  fireEvent.click(newDmButtons[0]!);
  assert.ok(screen.getByTestId('chat-new-dm-popover'));
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(Boolean(screen.queryByTestId('chat-new-dm-popover')), false);

  // Desktop SidebarContent must forward groupChat.agentAvatarIndex to GroupChatChannelSidebar so authoritative Pokémon avatars render.
  fireEvent.click(screen.getByTestId('chat-oversight-toggle'));
  const dmItem = screen.getByTestId('chat-channel-item-dm:session:local:task-management:s1__task:local:_friday');
  const dmAvatarImg = dmItem.querySelector('img[src="/avatars/pokemon/150.png"]');
  assert.ok(dmAvatarImg, 'desktop GroupChatChannelSidebar should receive agentAvatarIndex from SidebarContent');

  // Clicking a DM channel focuses that channel in GroupChat.
  fireEvent.click(dmItem);
  assert.equal(mockOpenGroupChat.mock.calls.length, 1);
  assert.equal(
    mockOpenGroupChat.mock.calls[0]?.[0],
    'dm:session:local:task-management:s1__task:local:_friday',
  );

  // Switching right pane to quota-board clears strong active selection on left chat channels while keeping click-to-reopen working.
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'quota-board' } }));
  });
  assert.equal(screen.getByTestId('sidebar-drawer-title').textContent?.includes('消息'), true);
  assert.equal(screen.getByTestId('chat-channel-item-group').getAttribute('data-active'), 'false');
  fireEvent.click(screen.getByTestId('chat-channel-item-group'));
  assert.equal(mockOpenGroupChat.mock.calls.length, 2);
  assert.equal(mockOpenGroupChat.mock.calls[1]?.[0], 'group');

  // Switching right pane to pokedex-board likewise clears strong active selection on left chat channels.
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'pokedex-board' } }));
  });
  assert.equal(screen.getByTestId('sidebar-drawer-title').textContent?.includes('消息'), true);
  assert.equal(screen.getByTestId('chat-channel-item-group').getAttribute('data-active'), 'false');

  // Focusing a terminal tab keeps SidebarContent on its current mode ('chat') instead of jumping to 'tasks', and clears channel highlight.
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'terminal' } }));
  });
  assert.equal(screen.getByTestId('sidebar-drawer-title').textContent?.includes('消息'), true);
  assert.equal(screen.getByTestId('chat-channel-item-group').getAttribute('data-active'), 'false');

  // Switching to Kanban (`tasks`) renders no dead left drawer (Workbench is full-width).
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'kanban' } }));
  });
  assert.equal(container.innerHTML, '');
});

test('Desktop SidebarContent normalizes legacy "agents" mode onto empty full-width tasks drawer (no dead SidebarTaskList/SidebarAgentsPanel)', () => {
  const { container } = render(
    <SidebarContent
      isPWA={false}
      isMobile={false}
      isLoading={false}
      projects={[]}
      selectedSession={null}
      searchFilter=""
      onSearchFilterChange={vi.fn()}
      onClearSearchFilter={vi.fn()}
      onDeleteSession={vi.fn()}
      onCollapseSidebar={vi.fn()}
      sidebarMode={'agents' as unknown as 'tasks'}
      onSidebarModeChange={vi.fn()}
      t={fakeT}
    />,
  );

  assert.equal(container.innerHTML, '');
});

test('Mobile SidebarContent renders compact 2-tab [ 聊天 | 文件 ] switcher and unified search toggle', () => {
  render(
    <SidebarContent
      isPWA={false}
      isMobile
      isLoading={false}
      projects={[]}
      selectedSession={null}
      searchFilter=""
      onSearchFilterChange={vi.fn()}
      onClearSearchFilter={vi.fn()}
      onDeleteSession={vi.fn()}
      onCollapseSidebar={vi.fn()}
      t={fakeT}
    />,
  );

  const switcher = screen.getByTestId('sidebar-mode-switcher');
  const switcherTabs = within(switcher).getAllByRole('tab');
  assert.equal(switcherTabs[0]?.getAttribute('data-testid'), 'sidebar-mode-chat');
  assert.equal(switcherTabs[1]?.getAttribute('data-testid'), 'sidebar-mode-files');
  assert.equal(switcherTabs.length, 2);
  assert.equal(screen.queryByTestId('sidebar-mode-tasks'), null);
  assert.equal(screen.getByTestId('sidebar-chat-unread-badge').textContent, '5');
  assert.ok(screen.getByTestId('sidebar-inline-search-toggle'));
  assert.equal(Boolean(screen.queryByTestId('sidebar-header-collapse-button')), false);

  const channelSidebar = screen.getByTestId('group-chat-channel-sidebar');
  assert.ok(within(channelSidebar).getByTestId('chat-new-dm-button'));

  fireEvent.click(screen.getByTestId('sidebar-inline-search-toggle'));
  const chatSearchInput = within(screen.getByTestId('sidebar-search-bar')).getByRole('textbox');
  fireEvent.change(chatSearchInput, { target: { value: '前端改造' } });
  assert.equal(Boolean(screen.queryByTestId('chat-channel-item-group')), false);
  assert.ok(screen.getByTestId('chat-channel-item-dm:session:local:task-management:s1__task:local:_friday'));
});

test('SidebarActivityRail merges Team + Projects into unified 工作台 icon and normalizes legacy agents/kanban modes', () => {
  const onSelectMode = vi.fn();
  const onOpenQuotaBoard = vi.fn();
  const onNewTerminal = vi.fn();
  const onToggleSidebar = vi.fn();

  assert.equal(normalizeSidebarMode('kanban'), 'tasks');
  assert.equal(normalizeSidebarMode('projects'), 'tasks');
  assert.equal(normalizeSidebarMode('agents'), 'tasks');
  assert.equal(normalizeSidebarMode('chat'), 'chat');
  assert.equal(normalizeSidebarMode('files'), 'files');

  const { rerender } = render(
    <SidebarActivityRail
      activeMode="agents"
      sidebarVisible
      onSelectMode={onSelectMode}
      onOpenQuotaBoard={onOpenQuotaBoard}
      onNewTerminal={onNewTerminal}
      onToggleSidebar={onToggleSidebar}
    />,
  );

  const rail = screen.getByTestId('sidebar-activity-rail');
  // Online node stays quiet on top-left Poké Ball (dot only renders when offline).
  assert.equal(screen.queryByTestId('friday-online-dot'), null);
  assert.equal(screen.getByTestId('rail-chat-unread-badge').textContent, '5');
  assert.equal(screen.queryByTestId('rail-mode-agents'), null);
  assert.ok(screen.getByTestId('rail-active-bar-tasks'));
  assert.equal(screen.getByTestId('rail-mode-tasks').getAttribute('aria-label'), '工作台');
  assert.equal(screen.getByTestId('rail-mode-tasks').getAttribute('title'), '工作台（项目与人员）');
  assert.equal(Boolean(screen.queryByTestId('rail-active-bar-chat')), false);
  assert.equal(Boolean(screen.queryByTestId('rail-open-kanban')), false);
  assert.equal(Boolean(screen.queryByTestId('rail-toggle-search')), false);
  assert.equal(Boolean(screen.queryByTestId('rail-action-search')), false);
  const nodeSwitcherTrigger = screen.getByTestId('node-switcher-trigger');
  const brandMark = nodeSwitcherTrigger.querySelector('[data-testid="pixel-dino-mark"]');
  assert.ok(brandMark);
  assert.equal(brandMark?.getAttribute('data-brand-variant'), 'color');
  assert.equal(nodeSwitcherTrigger.textContent?.trim(), '');
  assert.equal(Boolean(screen.queryByTestId('rail-brand-button')), false);

  // Verify unified icon order: Top Brand+NodeSwitcher -> Chat -> Workbench (Bag) -> Files -> Quota -> Pokédex -> Terminal -> Lower Utility Dock (Needs You Bell + Settings).
  const navButtons = within(rail)
    .getAllByRole('button')
    .map((btn) => btn.getAttribute('data-testid'));
  assert.deepEqual(navButtons, [
    'node-switcher-trigger',
    'rail-mode-chat',
    'rail-mode-tasks',
    'rail-mode-files',
    'rail-mode-quota',
    'rail-open-pokedex',
    'rail-new-terminal',
    'rail-needs-you-trigger',
    'rail-open-settings',
  ]);

  // Clicking top-left Poké Ball brand button opens the L2 node switcher menu positioned top-right below top edge.
  fireEvent.click(nodeSwitcherTrigger);
  const switcherMenu = screen.getByTestId('node-switcher-menu');
  assert.ok(switcherMenu.className.includes('friday-gba-menu'));
  assert.ok(switcherMenu.className.includes('top-1'));
  assert.ok(switcherMenu.className.includes('left-[calc(100%+6px)]'));
  fireEvent.click(nodeSwitcherTrigger);

  // Clicking Workbench switches to tasks.
  fireEvent.click(screen.getByTestId('rail-mode-tasks'));
  assert.equal(onSelectMode.mock.calls[0]?.[0], 'tasks');

  fireEvent.click(screen.getByTestId('rail-mode-quota'));
  assert.equal(onOpenQuotaBoard.mock.calls.length, 1);
  fireEvent.click(screen.getByTestId('rail-new-terminal'));
  assert.equal(onNewTerminal.mock.calls.length, 1);

  // v3.4.2 removes both `>>` collapse/expand button and rail theme toggle.
  assert.equal(screen.queryByTestId('rail-toggle-sidebar'), null);
  assert.equal(screen.queryByTestId('rail-toggle-theme'), null);

  rerender(
    <SidebarActivityRail
      activeMode="tasks"
      sidebarVisible={false}
      onSelectMode={onSelectMode}
      onNewTerminal={onNewTerminal}
      onToggleSidebar={onToggleSidebar}
    />,
  );
  assert.equal(screen.queryByTestId('rail-toggle-sidebar'), null);
});

test('v3.4.3 C01: SidebarActivityRail aligns first item to y=70 (pt-[29px]) with 51px vertical pitch (gap-[11px])', () => {
  render(
    <SidebarActivityRail
      activeMode="tasks"
      sidebarVisible={false}
      activeDockPanel="kanban"
      onSelectMode={vi.fn()}
      onNewTerminal={vi.fn()}
      onToggleSidebar={vi.fn()}
      onOpenSettings={vi.fn()}
    />,
  );

  const tasksBtn = screen.getByTestId('rail-mode-tasks');
  const iconContainer = tasksBtn.parentElement;
  assert.ok(iconContainer);
  assert.ok(iconContainer.className.includes('pt-[29px]'));
  assert.ok(iconContainer.className.includes('gap-[11px]'));
});
