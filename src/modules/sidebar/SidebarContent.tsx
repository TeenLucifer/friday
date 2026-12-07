import { useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';

import { SidebarAgentsPanel } from '@/modules/agents';
import {
  GroupChatChannelSidebar,
  groupSessionMembersByTask,
  useGroupChatOptional,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { useTasks } from '@/modules/tasks';
import { formatPlatformBadge } from '@/shared/nodeRouting';
import {
  PixelChatIcon,
  PixelPlusIcon,
  PixelQuotaIcon,
  PixelTaskIcon,
  PixelUsersIcon,
} from '@/shared/ui';
import type { Project, ProjectSession, WorkbenchNodeInfo } from '@/shared/types';
import { normalizeSidebarMode, type SidebarMode } from '@/modules/sidebar/SidebarActivityRail';
import SidebarHeader from '@/modules/sidebar/SidebarHeader';
import SidebarNodeSwitcherMenu, { formatUltraCompactNodeLabel } from '@/modules/sidebar/SidebarNodeSwitcherMenu';
import SidebarQuotaPanel, { SidebarQuotaHeaderActions } from '@/modules/sidebar/SidebarQuotaPanel';
import SidebarRepoFilesPanel from '@/modules/sidebar/SidebarRepoFilesPanel';
import SidebarTaskList from '@/modules/sidebar/SidebarTaskList';

function formatDrawerNodePixelBadge(node: WorkbenchNodeInfo): string {
  if (node.platform) {
    return formatPlatformBadge(node.platform, !node.isLocal);
  }
  const compact = formatUltraCompactNodeLabel(node);
  if (/^mac/i.test(compact)) return 'MAC';
  if (/^win/i.test(compact)) return 'WIN';
  if (node.isLocal) return 'MAC';
  return compact.toUpperCase();
}

type SidebarContentProps = {
  sessionPanelWidth?: number;
  onSessionPanelWidthChange?: (width: number, persist?: boolean) => void;
  isPWA: boolean;
  isMobile: boolean;
  isLoading: boolean;
  projects: Project[];
  selectedSession: ProjectSession | null;
  searchFilter: string;
  onSearchFilterChange: (value: string) => void;
  onClearSearchFilter: () => void;
  onDeleteSession?: (sessionId: string, sessionTitle: string) => void;
  onCollapseSidebar: () => void;
  /** Optional controlled sidebar mode owned by ProjectSidebarRegion on desktop (shared with 44px Activity Rail). */
  sidebarMode?: SidebarMode;
  onSidebarModeChange?: (mode: SidebarMode) => void;
  /** Optional controlled search-bar expansion state owned by ProjectSidebarRegion on desktop. */
  searchExpanded?: boolean;
  onSearchExpandedChange?: (expanded: boolean) => void;
  /** Reports whether the active view currently has a non-empty search query (for Activity Rail indicator dot). */
  onHasActiveSearchQueryChange?: (hasQuery: boolean) => void;
  t: TFunction;
};

/** Rendered by Sidebar as a unified single left column switching cleanly between Tasks and Chat channels. */
export default function SidebarContent({
  sessionPanelWidth = 288,
  onSessionPanelWidthChange,
  isPWA,
  isMobile,
  isLoading,
  projects,
  selectedSession,
  searchFilter,
  onSearchFilterChange,
  onClearSearchFilter,
  onDeleteSession,
  onCollapseSidebar,
  sidebarMode: controlledSidebarMode,
  onSidebarModeChange,
  searchExpanded: controlledSearchExpanded,
  onSearchExpandedChange,
  onHasActiveSearchQueryChange,
  t,
}: SidebarContentProps) {
  const { activeRepoDrawer, openRepoDrawer, workbenchProjectId, isActiveNodeOffline } = useTasks();
  const { activeNode } = useNodes();
  const groupChat = useGroupChatOptional();

  // Top-level mode for the sidebar drawer: Tasks vs Agents vs Chat channels (controlled by desktop Activity Rail when provided).
  const [internalSidebarMode, setInternalSidebarMode] = useState<SidebarMode>('tasks');
  const sidebarMode = controlledSidebarMode !== undefined
    ? normalizeSidebarMode(controlledSidebarMode)
    : internalSidebarMode;
  const setSidebarMode = (nextMode: SidebarMode) => {
    if (onSidebarModeChange) {
      onSidebarModeChange(nextMode);
    } else {
      setInternalSidebarMode(nextMode);
    }
  };
  // On-demand search input expansion state shared cleanly by Tasks & Chat modes (zero height at rest).
  const [internalSearchExpanded, setInternalSearchExpanded] = useState(false);
  const searchExpanded = controlledSearchExpanded ?? internalSearchExpanded;
  const setSearchExpanded = (nextExpanded: boolean) => {
    if (onSearchExpandedChange) {
      onSearchExpandedChange(nextExpanded);
    } else {
      setInternalSearchExpanded(nextExpanded);
    }
  };
  // Controlled chat channel filter driven by the unified drawer search input.
  const [chatSearchQuery, setChatSearchQuery] = useState('');
  // Controlled team roster filter when in "agents" mode.
  const [agentsSearchQuery, setAgentsSearchQuery] = useState('');
  // Coordinates "+ 发起单聊" button in the minimalist desktop Chat header with GroupChatChannelSidebar's popover.
  const [dmPickerOpen, setDmPickerOpen] = useState(false);
  // Triggers SidebarTaskList's create-task modal from the minimalist desktop Projects header "+ 新建" button.
  const [createTaskRequestNonce, setCreateTaskRequestNonce] = useState(0);
  // Triggers SidebarAgentsPanel's AgentCreateModal from the desktop Team header "+ 新建人员" button.
  const [createAgentRequestNonce, setCreateAgentRequestNonce] = useState(0);
  const prevGroupChatOpenRef = useRef(Boolean(groupChat?.isOpen));

  // Sync left sidebar mode bidirectionally when the user clicks middle Dockview tabs (Chat vs Kanban/Terminal).
  // When controlled by ProjectSidebarRegion, ProjectSidebarRegion already manages this sync.
  useEffect(() => {
    if (onSidebarModeChange) return undefined;
    const handleActiveDockPanel = (event: Event) => {
      const component = (event as CustomEvent<{ component?: string }>).detail?.component;
      if (component === 'groupChat') {
        if (groupChat) {
          openRepoDrawer(null);
          setInternalSidebarMode('chat');
        }
      } else if (component === 'kanban') {
        setInternalSidebarMode('tasks');
      }
    };
    window.addEventListener('workbench:active-dock-panel', handleActiveDockPanel);
    return () => window.removeEventListener('workbench:active-dock-panel', handleActiveDockPanel);
  }, [groupChat, onSidebarModeChange, openRepoDrawer]);

  // Also switch left sidebar to Chat when GroupChat opens programmatically (e.g. Toast click or session DM button).
  useEffect(() => {
    if (onSidebarModeChange) return;
    const isNowOpen = Boolean(groupChat?.isOpen);
    if (isNowOpen && !prevGroupChatOpenRef.current) {
      openRepoDrawer(null);
      setInternalSidebarMode('chat');
    }
    prevGroupChatOpenRef.current = isNowOpen;
  }, [groupChat?.isOpen, onSidebarModeChange, openRepoDrawer]);

  const onlineSessionCount = useMemo(
    () =>
      groupChat
        ? groupSessionMembersByTask(groupChat.members, groupChat.unassignedTasks).onlineSessionCount
        : 0,
    [groupChat],
  );

  const effectiveMode: SidebarMode = !groupChat && sidebarMode === 'chat' ? 'tasks' : sidebarMode;
  const totalUnread = groupChat?.totalUnreadCount ?? 0;
  const drawerNodeBadge = formatDrawerNodePixelBadge(activeNode);
  const isDmPickerOpen = effectiveMode === 'chat' && dmPickerOpen;

  const handleSelectSidebarMode = (nextMode: SidebarMode) => {
    setSidebarMode(nextMode);
    if (nextMode === 'chat' && groupChat) {
      openRepoDrawer(null);
      groupChat.openGroupChat();
    } else if (nextMode === 'agents' || nextMode === 'quota') {
      openRepoDrawer(null);
    }
  };

  // Segmented switcher stays on Mobile drawer only; Desktop uses the permanent 44px Activity Rail.
  const modeSwitcher = isMobile ? (
    <div
      role="tablist"
      aria-label="侧边栏模式切换"
      data-testid="sidebar-mode-switcher"
      className={`grid gap-1 rounded-md bg-muted/70 p-0.5 ${groupChat ? 'grid-cols-4' : 'grid-cols-3'}`}
    >
      {groupChat && (
        <button
          type="button"
          role="tab"
          aria-selected={effectiveMode === 'chat'}
          data-testid="sidebar-mode-chat"
          onClick={() => handleSelectSidebarMode('chat')}
          className={`inline-flex h-7 items-center justify-center gap-1 rounded-[3px] text-xs font-medium transition-all ${
            effectiveMode === 'chat'
              ? 'border border-border/75 border-b-primary/70 bg-background text-foreground shadow-sm'
              : 'border border-transparent text-muted-foreground hover:text-foreground'
          }`}
        >
          <PixelChatIcon className="h-3.5 w-3.5 shrink-0" />
          <span>聊天</span>
          {totalUnread > 0 && (
            <span
              data-testid="sidebar-chat-unread-badge"
              className="font-pixel inline-flex h-4 min-w-[16px] items-center justify-center rounded-sm bg-destructive px-1 text-[8px] font-semibold tabular-nums leading-none text-destructive-foreground"
            >
              {totalUnread > 99 ? '99+' : totalUnread}
            </span>
          )}
        </button>
      )}

      <button
        type="button"
        role="tab"
        aria-selected={effectiveMode === 'agents'}
        data-testid="sidebar-mode-agents"
        onClick={() => handleSelectSidebarMode('agents')}
        className={`inline-flex h-7 items-center justify-center gap-1 rounded-[3px] text-xs font-medium transition-all ${
          effectiveMode === 'agents'
            ? 'border border-border/75 border-b-primary/70 bg-background text-foreground shadow-sm'
            : 'border border-transparent text-muted-foreground hover:text-foreground'
        }`}
      >
        <PixelUsersIcon className="h-3.5 w-3.5 shrink-0" />
        <span>团队</span>
      </button>

      <button
        type="button"
        role="tab"
        aria-selected={effectiveMode === 'tasks'}
        data-testid="sidebar-mode-tasks"
        onClick={() => handleSelectSidebarMode('tasks')}
        className={`inline-flex h-7 items-center justify-center gap-1 rounded-[3px] text-xs font-medium transition-all ${
          effectiveMode === 'tasks'
            ? 'border border-border/75 border-b-primary/70 bg-background text-foreground shadow-sm'
            : 'border border-transparent text-muted-foreground hover:text-foreground'
        }`}
      >
        <PixelTaskIcon className="h-3.5 w-3.5 shrink-0" />
        <span>项目</span>
      </button>

      <button
        type="button"
        role="tab"
        aria-selected={effectiveMode === 'quota'}
        data-testid="sidebar-mode-quota"
        onClick={() => handleSelectSidebarMode('quota')}
        className={`inline-flex h-7 items-center justify-center gap-1 rounded-[3px] text-xs font-medium transition-all ${
          effectiveMode === 'quota'
            ? 'border border-border/75 border-b-primary/70 bg-background text-foreground shadow-sm'
            : 'border border-transparent text-muted-foreground hover:text-foreground'
        }`}
      >
        <PixelQuotaIcon className="h-3.5 w-3.5 shrink-0" />
        <span>额度</span>
      </button>
    </div>
  ) : null;

  const activeSearchValue = effectiveMode === 'chat'
    ? chatSearchQuery
    : effectiveMode === 'agents'
      ? agentsSearchQuery
      : effectiveMode === 'quota'
        ? ''
        : searchFilter;
  const hasActiveSearchQuery = effectiveMode !== 'quota' && activeSearchValue.trim().length > 0;

  useEffect(() => {
    onHasActiveSearchQueryChange?.(hasActiveSearchQuery);
  }, [hasActiveSearchQuery, onHasActiveSearchQueryChange]);

  const handleActiveSearchChange = (value: string) => {
    if (effectiveMode === 'chat') {
      setChatSearchQuery(value);
    } else if (effectiveMode === 'agents') {
      setAgentsSearchQuery(value);
    } else {
      onSearchFilterChange(value);
    }
  };
  const handleActiveSearchClear = () => {
    if (effectiveMode === 'chat') {
      setChatSearchQuery('');
    } else if (effectiveMode === 'agents') {
      setAgentsSearchQuery('');
    } else {
      onClearSearchFilter();
    }
  };

  // Minimalist desktop 40px drawer header right action; Mobile keeps the node switcher in its header.
  const headerRightSlot = isMobile ? (
    effectiveMode === 'tasks' ? (
      <SidebarNodeSwitcherMenu />
    ) : effectiveMode === 'agents' ? (
      <button
        type="button"
        data-testid="sidebar-header-new-agent-button"
        aria-label="新建人员"
        title="新建人员"
        onClick={() => setCreateAgentRequestNonce((prev) => prev + 1)}
        className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/80 hover:text-foreground"
      >
        <PixelPlusIcon className="h-3 w-3" />
        <span>新建人员</span>
      </button>
    ) : null
  ) : effectiveMode === 'chat' ? (
    <button
      type="button"
      data-testid="chat-new-dm-button"
      aria-label="发起单聊"
      aria-expanded={isDmPickerOpen}
      title="发起单聊"
      onClick={() => setDmPickerOpen((prev) => !prev)}
      className={`inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium transition-colors ${
        isDmPickerOpen
          ? 'bg-primary/15 text-primary'
          : 'text-muted-foreground hover:bg-accent/80 hover:text-foreground'
      }`}
    >
      <PixelPlusIcon className="h-3 w-3" />
      <span>发起单聊</span>
    </button>
  ) : effectiveMode === 'agents' ? (
    <button
      type="button"
      data-testid="sidebar-header-new-agent-button"
      aria-label="新建人员"
      title="新建人员"
      onClick={() => setCreateAgentRequestNonce((prev) => prev + 1)}
      className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/80 hover:text-foreground"
    >
      <PixelPlusIcon className="h-3 w-3" />
      <span>新建人员</span>
    </button>
  ) : effectiveMode === 'quota' ? (
    <SidebarQuotaHeaderActions />
  ) : (
    <button
      type="button"
      data-testid="sidebar-header-new-task-button"
      aria-label="新建项目"
      title="新建项目"
      disabled={isActiveNodeOffline}
      onClick={() => setCreateTaskRequestNonce((prev) => prev + 1)}
      className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/80 hover:text-foreground disabled:opacity-45"
    >
      <PixelPlusIcon className="h-3 w-3" />
      <span>新建</span>
    </button>
  );

  const drawerTitle = effectiveMode === 'chat'
    ? '聊天'
    : effectiveMode === 'agents'
      ? '团队'
      : effectiveMode === 'quota'
        ? '额度'
        : '项目';

  const searchPlaceholder = effectiveMode === 'chat'
    ? '搜索会话或成员…'
    : effectiveMode === 'agents'
      ? '搜索人员、职能或项目…'
      : '搜索项目 / 会话…';

  return (
    <div className="relative flex h-full flex-col bg-background/80 md:w-full md:select-none">
      <SidebarHeader
        isPWA={isPWA}
        isMobile={isMobile}
        isLoading={isLoading}
        projectsCount={projects.length}
        searchFilter={activeSearchValue}
        onSearchFilterChange={handleActiveSearchChange}
        onClearSearchFilter={handleActiveSearchClear}
        onCollapseSidebar={onCollapseSidebar}
        headerRightSlot={headerRightSlot}
        modeSwitcher={modeSwitcher}
        drawerTitle={!isMobile ? drawerTitle : undefined}
        drawerNodeBadge={!isMobile && effectiveMode !== 'quota' ? drawerNodeBadge : undefined}
        showSearchToggleButton={effectiveMode !== 'quota'}
        disableGlobalSearchShortcut={Boolean(onSearchExpandedChange)}
        searchPlaceholder={searchPlaceholder}
        searchExpanded={effectiveMode !== 'quota' && searchExpanded}
        onSearchExpandedChange={setSearchExpanded}
        showSearch={effectiveMode !== 'quota'}
        t={t}
      />

      {effectiveMode === 'chat' && groupChat ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <GroupChatChannelSidebar
            embedded
            hideSearchBar
            hideInlineNewDmButton={!isMobile}
            pickerOpen={!isMobile ? isDmPickerOpen : undefined}
            onPickerOpenChange={!isMobile ? setDmPickerOpen : undefined}
            externalSearchQuery={chatSearchQuery}
            channels={groupChat.channels}
            activeChannelId={groupChat.activeChannelId}
            members={groupChat.members}
            unassignedTasks={groupChat.unassignedTasks}
            onlineMemberCount={onlineSessionCount}
            messagesByChannel={groupChat.messagesByChannel}
            draftsByChannel={groupChat.draftsByChannel}
            onSelectChannel={(channelId) => groupChat.openGroupChat(channelId)}
            onStartDm={groupChat.startDmChannel}
          />
        </div>
      ) : effectiveMode === 'agents' ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <SidebarAgentsPanel
            searchFilter={agentsSearchQuery}
            createAgentRequestNonce={createAgentRequestNonce}
          />
        </div>
      ) : effectiveMode === 'quota' ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <SidebarQuotaPanel hideHeader={!isMobile} />
        </div>
      ) : isMobile && activeRepoDrawer ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <SidebarRepoFilesPanel
            embedded
            target={activeRepoDrawer}
            projects={projects}
            workbenchProjectId={workbenchProjectId}
            directoryRefreshVersion={0}
            width={sessionPanelWidth}
            onWidthChange={onSessionPanelWidthChange}
            onClose={() => openRepoDrawer(null)}
            t={t}
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-hidden">
          <SidebarTaskList
            projects={projects}
            selectedSession={selectedSession}
            searchFilter={searchFilter}
            onDeleteSession={onDeleteSession}
            hideSectionHeader={!isMobile}
            createTaskRequestNonce={createTaskRequestNonce}
          />
        </div>
      )}

      {!isMobile && activeRepoDrawer && (
        <SidebarRepoFilesPanel
          target={activeRepoDrawer}
          projects={projects}
          workbenchProjectId={workbenchProjectId}
          directoryRefreshVersion={0}
          width={sessionPanelWidth}
          onWidthChange={onSessionPanelWidthChange}
          onClose={() => openRepoDrawer(null)}
          t={t}
        />
      )}
    </div>
  );
}
