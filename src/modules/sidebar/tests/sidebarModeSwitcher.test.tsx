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

test('Desktop SidebarContent renders minimalist drawer header without horizontal mode switcher or bottom rail buttons', () => {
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

  // 1. Minimalist desktop Workbench drawer header: title "工作台" without single-node badge + compact inline search toggle,
  //    no redundant header "+ 新建" (each collapsible section owns its own "+ 新建").
  assert.equal(Boolean(screen.queryByTestId('sidebar-mode-switcher')), false);
  assert.equal(Boolean(screen.queryByTestId('sidebar-tasks-section-header')), false);
  assert.equal(Boolean(screen.queryByTestId('sidebar-header-new-task-button')), false);
  assert.equal(Boolean(screen.queryByTestId('sidebar-new-terminal-button')), false);
  assert.equal(Boolean(screen.queryByTestId('sidebar-collapse-button')), false);
  assert.equal(screen.getByTestId('sidebar-drawer-title').textContent?.includes('工作台'), true);
  assert.equal(screen.queryByTestId('sidebar-drawer-node-badge'), null);
  assert.ok(screen.getByTestId('sidebar-workbench-scroll'));
  assert.ok(screen.getByTestId('workbench-projects-section'));
  assert.ok(screen.getByTestId('workbench-team-section'));
  assert.ok(screen.getByTestId('workbench-new-project-button'));
  assert.ok(screen.getByTestId('workbench-new-agent-button'));
  assert.ok(screen.getByTestId('sidebar-agents-panel'));
  assert.equal(screen.getByTestId('workbench-projects-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(screen.getByTestId('workbench-team-toggle').getAttribute('aria-expanded'), 'true');
  // v3.4.2 removed duplicate `<<` collapse button in drawer header.
  assert.equal(screen.queryByTestId('sidebar-header-collapse-button'), null);

  // Compact inline search toggle lives in the desktop drawer header and uses unified "搜索项目或人员…" placeholder.
  const inlineSearchToggle = screen.getByTestId('sidebar-inline-search-toggle');
  assert.equal(inlineSearchToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(Boolean(screen.queryByTestId('sidebar-search-bar')), false);
  fireEvent.click(inlineSearchToggle);
  assert.equal(inlineSearchToggle.getAttribute('aria-expanded'), 'true');
  const searchInput = within(screen.getByTestId('sidebar-search-bar')).getByRole('textbox');
  assert.equal(searchInput.getAttribute('placeholder'), '搜索项目或人员…');
  fireEvent.click(inlineSearchToggle);
  assert.equal(Boolean(screen.queryByTestId('sidebar-search-bar')), false);
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
  });
  assert.ok(screen.getByTestId('sidebar-search-bar'));
  fireEvent.click(inlineSearchToggle);
  assert.equal(Boolean(screen.queryByTestId('sidebar-search-bar')), false);
  assert.ok(screen.getByText('侧栏融合改造'));

  // Collapsible Projects and Team sections toggle cleanly inside the unified Workbench drawer.
  fireEvent.click(screen.getByTestId('workbench-projects-toggle'));
  assert.equal(screen.getByTestId('workbench-projects-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal(screen.queryByText('侧栏融合改造'), null);
  fireEvent.click(screen.getByTestId('workbench-projects-toggle'));
  assert.equal(screen.getByTestId('workbench-projects-toggle').getAttribute('aria-expanded'), 'true');
  assert.ok(screen.getByText('侧栏融合改造'));

  fireEvent.click(screen.getByTestId('workbench-team-toggle'));
  assert.equal(screen.getByTestId('workbench-team-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal(screen.queryByTestId('sidebar-agents-panel'), null);
  fireEvent.click(screen.getByTestId('workbench-team-toggle'));
  assert.equal(screen.getByTestId('workbench-team-toggle').getAttribute('aria-expanded'), 'true');
  assert.ok(screen.getByTestId('sidebar-agents-panel'));

  // Legacy Inbox ("未归类") footer is completely removed, along with duplicate terminal/collapse buttons or legacy nested session rows.
  assert.equal(screen.queryByTestId('sidebar-tasks-footer'), null);
  assert.equal(screen.queryByText('未归类'), null);
  assert.equal(Boolean(container.querySelector('button[title="tooltips.refresh"]')), false);
  assert.equal(Boolean(screen.queryByTestId('sidebar-session-dm-sess-sidebar-1')), false);

  // 2. Switching to Chat mode via Dockview sync shows minimalist "消息" header + frameless "+" icon + always-visible search capsule and no empty footer.
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'groupChat' } }));
  });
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
  // Under v3.1.0, 2-agent DMs live inside the default-collapsed 员工协作（旁观） section.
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
  assert.equal(
    screen.getByTestId('chat-channel-item-dm:session:local:task-management:s1__task:local:_friday').getAttribute('data-active'),
    'false',
  );
  // Clicking even the previously viewed channel ('group') immediately reopens GroupChat on that channel.
  fireEvent.click(screen.getByTestId('chat-channel-item-group'));
  assert.equal(mockOpenGroupChat.mock.calls.length, 2);
  assert.equal(mockOpenGroupChat.mock.calls[1]?.[0], 'group');

  // Switching right pane to pokedex-board likewise clears strong active selection on left chat channels.
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'pokedex-board' } }));
  });
  assert.equal(screen.getByTestId('sidebar-drawer-title').textContent?.includes('消息'), true);
  assert.equal(screen.getByTestId('chat-channel-item-group').getAttribute('data-active'), 'false');
  fireEvent.click(screen.getByTestId('chat-channel-item-group'));
  assert.equal(mockOpenGroupChat.mock.calls.length, 3);
  assert.equal(mockOpenGroupChat.mock.calls[2]?.[0], 'group');

  // Focusing a terminal tab keeps SidebarContent on its current mode ('chat') instead of jumping to 'tasks', and clears channel highlight.
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'terminal' } }));
  });
  assert.equal(screen.getByTestId('sidebar-drawer-title').textContent?.includes('消息'), true);
  assert.equal(screen.getByTestId('chat-channel-item-group').getAttribute('data-active'), 'false');

  // Switching back to Kanban returns drawer to unified Workbench mode.
  act(() => {
    window.dispatchEvent(new CustomEvent('workbench:active-dock-panel', { detail: { component: 'kanban' } }));
  });
  assert.equal(screen.getByTestId('sidebar-drawer-title').textContent?.includes('工作台'), true);
  assert.ok(screen.getByText('侧栏融合改造'));
  assert.ok(screen.getByTestId('sidebar-agents-panel'));
});

test('Desktop SidebarContent normalizes legacy "agents" mode onto unified "工作台" with both Projects and Team sections', () => {
  render(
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

  assert.equal(screen.getByTestId('sidebar-drawer-title').textContent?.includes('工作台'), true);
  assert.ok(screen.getByTestId('workbench-new-project-button'));
  assert.ok(screen.getByTestId('workbench-new-agent-button'));
  assert.equal(screen.queryByTestId('sidebar-header-collapse-button'), null);
  assert.ok(screen.getByTestId('sidebar-agents-panel'));
  assert.ok(screen.getByText('侧栏融合改造'));
});

test('Mobile SidebarContent renders compact 2-tab [ 聊天 | 工作台 ] switcher, node switcher, and unified search toggle', () => {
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
  assert.equal(switcherTabs[1]?.getAttribute('data-testid'), 'sidebar-mode-tasks');
  assert.equal(switcherTabs[2]?.getAttribute('data-testid'), 'sidebar-mode-files');
  assert.equal(switcherTabs.length, 3);
  assert.equal(screen.queryByTestId('sidebar-mode-agents'), null);
  assert.equal(screen.getByTestId('sidebar-chat-unread-badge').textContent, '5');
  assert.ok(screen.getByTestId('node-switcher-trigger'));
  assert.ok(screen.getByTestId('sidebar-inline-search-toggle'));
  assert.equal(Boolean(screen.queryByTestId('sidebar-header-collapse-button')), false);
  // Unified Workbench renders both Projects and Team sections on mobile too.
  assert.ok(screen.getByTestId('workbench-projects-section'));
  assert.ok(screen.getByTestId('workbench-team-section'));
  assert.ok(screen.getByTestId('sidebar-agents-panel'));

  // Toggle search bar open and filter embedded Chat channels after switching to Chat tab.
  fireEvent.click(screen.getByTestId('sidebar-mode-chat'));
  assert.equal(mockOpenGroupChat.mock.calls.length, 1);
  assert.equal(Boolean(screen.queryByTestId('node-switcher-trigger')), false);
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

  // Verify unified v3.5.0 icon order: Top Brand+NodeSwitcher -> Chat -> Workbench (Bag) -> Files -> Quota -> Pokédex -> Terminal -> Bottom Settings only.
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

test('SidebarContent persists Projects and Team collapsible section states across remounts and handles corrupt storage safely', () => {
  const { unmount } = render(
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
      t={fakeT}
    />,
  );

  const projectsToggle = screen.getByTestId('workbench-projects-toggle');
  const teamToggle = screen.getByTestId('workbench-team-toggle');
  assert.equal(projectsToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(teamToggle.getAttribute('aria-expanded'), 'true');

  // Collapse Projects section -> persisted to localStorage.
  fireEvent.click(projectsToggle);
  assert.equal(projectsToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(screen.queryByText('侧栏融合改造'), null);
  assert.deepEqual(
    JSON.parse(window.localStorage.getItem('friday.v3.sidebar-workbench-sections') ?? '{}'),
    { projects: false, team: true },
  );

  // Remounting restores collapsed Projects and expanded Team.
  unmount();
  const remounted = render(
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
      t={fakeT}
    />,
  );
  assert.equal(screen.getByTestId('workbench-projects-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal(screen.getByTestId('workbench-team-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(screen.queryByText('侧栏融合改造'), null);
  assert.ok(screen.getByTestId('sidebar-agents-panel'));

  // Corrupt JSON falls back gracefully to both expanded.
  remounted.unmount();
  window.localStorage.setItem('friday.v3.sidebar-workbench-sections', '{broken-json');
  render(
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
      t={fakeT}
    />,
  );
  assert.equal(screen.getByTestId('workbench-projects-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(screen.getByTestId('workbench-team-toggle').getAttribute('aria-expanded'), 'true');
});

test('Desktop SidebarContent suppresses left floating SidebarRepoFilesPanel in chat mode while preserving it in non-chat tasks mode', () => {
  mockActiveRepoDrawer = { name: 'friday', path: '/Users/dev/workbench/friday', nodeId: 'local' };

  const { rerender } = render(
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
      sidebarMode="chat"
      t={fakeT}
    />,
  );
  assert.equal(screen.queryByTestId('floating-repo-files-panel'), null);

  rerender(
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
      sidebarMode="tasks"
      t={fakeT}
    />,
  );
  assert.ok(screen.getByTestId('floating-repo-files-panel'));
});

test('v3.4.1 Desktop Workbench preserves node groups while unifying visual tokens with Messages sidebar', () => {
  render(
    <SidebarContent
      isPWA={false}
      isMobile={false}
      isLoading={false}
      projects={[]}
      selectedSession={null}
      activeDockPanel={{ component: 'kanban' }}
      searchFilter=""
      onSearchFilterChange={vi.fn()}
      onClearSearchFilter={vi.fn()}
      onDeleteSession={vi.fn()}
      onCollapseSidebar={vi.fn()}
      sidebarMode="tasks"
      t={fakeT}
    />,
  );

  // Node collapsible groups stay intact for both Projects and Team, with soft borderless platform tags (no bright bordered boxes).
  const projectPlatform = screen.getByTestId('projects-node-platform-local');
  const teamPlatform = screen.getByTestId('agents-platform-badge-local');
  assert.equal(projectPlatform.textContent?.trim(), 'MAC');
  assert.equal(teamPlatform.textContent?.trim(), 'MAC');
  assert.equal(projectPlatform.className.includes('border'), false);
  assert.equal(teamPlatform.className.includes('border'), false);

  // Selected project row uses soft rounded-[10px] + --surface-active matching Messages sidebar.
  const selectedTaskCard = screen.getByTestId('sidebar-task-card-task-1');
  assert.equal(selectedTaskCard.getAttribute('data-selected'), 'true');
  assert.ok(selectedTaskCard.className.includes('rounded-[10px]'));
  assert.ok(selectedTaskCard.className.includes('bg-[var(--surface-active)]'));

  // Desktop Workbench header omits hard bottom divider just like Messages drawer.
  const brandBar = screen.getByTestId('sidebar-brand-bar');
  assert.equal(brandBar.className.includes('border-b'), false);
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
