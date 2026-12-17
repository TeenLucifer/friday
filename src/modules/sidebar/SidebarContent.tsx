import { useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { ChevronDown, ChevronRight, ChevronsDownUp, Folder, FolderPlus, RefreshCw } from 'lucide-react';

import { SidebarAgentsPanel, useAgentsOptional } from '@/modules/agents';
import {
  GroupChatChannelSidebar,
  groupSessionMembersByTask,
  useGroupChatOptional,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { useTasks, type NodeTaskSnapshot } from '@/modules/tasks';
import {
  ACTIVE_DOCK_PANEL_EVENT,
  getLastKnownActiveDockPanel,
  parseActiveDockPanelEvent,
  type ActiveDockPanelState,
} from '@/shared/hooks/useActiveDockPanel';
import { COORDINATOR_TASK_ID, normalizePeerId } from '@/shared/nodeRouting';
import {
  PixelChatIcon,
  PixelPlusIcon,
  PixelTaskIcon,
} from '@/shared/ui';
import type { Project, ProjectSession } from '@/shared/types';
import {
  normalizeSidebarMode,
  resolveSidebarSyncForDockPanel,
  type SidebarMode,
} from '@/modules/sidebar/SidebarActivityRail';
import SidebarFilesPanel from '@/modules/sidebar/SidebarFilesPanel';
import SidebarHeader from '@/modules/sidebar/SidebarHeader';
import SidebarNodeSwitcherMenu from '@/modules/sidebar/SidebarNodeSwitcherMenu';
import SidebarRepoFilesPanel from '@/modules/sidebar/SidebarRepoFilesPanel';
import SidebarTaskList from '@/modules/sidebar/SidebarTaskList';

const WORKBENCH_SECTIONS_STORAGE_KEY = 'friday.v3.sidebar-workbench-sections';

type WorkbenchSectionsState = {
  projects: boolean;
  team: boolean;
};

function readPersistedWorkbenchSections(): WorkbenchSectionsState {
  if (typeof window === 'undefined') {
    return { projects: true, team: true };
  }
  try {
    const raw = window.localStorage.getItem(WORKBENCH_SECTIONS_STORAGE_KEY);
    if (!raw) return { projects: true, team: true };
    const parsed = JSON.parse(raw) as Partial<WorkbenchSectionsState> | null;
    return {
      projects: typeof parsed?.projects === 'boolean' ? parsed.projects : true,
      team: typeof parsed?.team === 'boolean' ? parsed.team : true,
    };
  } catch {
    return { projects: true, team: true };
  }
}

function writePersistedWorkbenchSections(state: WorkbenchSectionsState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(WORKBENCH_SECTIONS_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or restricted storage errors.
  }
}

type TasksContextWithSnapshots = ReturnType<typeof useTasks> & {
  snapshotsByNode?: Record<string, NodeTaskSnapshot>;
};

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
  /** Optional controlled active Dockview panel metadata owned by ProjectSidebarRegion. */
  activeDockPanel?: ActiveDockPanelState | null;
  /** Optional controlled search-bar expansion state owned by ProjectSidebarRegion on desktop. */
  searchExpanded?: boolean;
  onSearchExpandedChange?: (expanded: boolean) => void;
  /** Reports whether the active view currently has a non-empty search query (for Activity Rail indicator dot). */
  onHasActiveSearchQueryChange?: (hasQuery: boolean) => void;
  t: TFunction;
};

/** Rendered by Sidebar as a unified single left column switching cleanly between Workbench (Projects + Team) and Chat channels. */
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
  activeDockPanel: controlledActiveDockPanel,
  searchExpanded: controlledSearchExpanded,
  onSearchExpandedChange,
  onHasActiveSearchQueryChange,
  t,
}: SidebarContentProps) {
  const {
    tasks,
    activeNodeId,
    snapshotsByNode,
    getNodeSnapshot,
    activeRepoDrawer,
    openRepoDrawer,
    workbenchProjectId,
  } = useTasks() as TasksContextWithSnapshots;
  const agentsCtx = useAgentsOptional();
  const { nodes, selfPeerId } = useNodes();
  const groupChat = useGroupChatOptional();

  // Top-level mode for the sidebar drawer: Workbench (tasks) vs Chat channels (controlled by desktop Activity Rail when provided).
  const [internalSidebarMode, setInternalSidebarMode] = useState<SidebarMode>('tasks');
  const sidebarMode = controlledSidebarMode !== undefined
    ? normalizeSidebarMode(controlledSidebarMode)
    : internalSidebarMode;
  const setSidebarMode = (nextMode: SidebarMode) => {
    const normalized = normalizeSidebarMode(nextMode);
    if (onSidebarModeChange) {
      onSidebarModeChange(normalized);
    } else {
      setInternalSidebarMode(normalized);
    }
  };
  // On-demand search input expansion state shared cleanly by Workbench & Chat modes (zero height at rest).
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
  // Controlled files tree filename search query & toolbar action triggers.
  const [fileSearch, setFileSearch] = useState({ nodeId: activeNodeId, query: '' });
  const filesSearchQuery = fileSearch.nodeId === activeNodeId ? fileSearch.query : '';
  const setFilesSearchQuery = (query: string) => setFileSearch({ nodeId: activeNodeId, query });
  const [filesRefreshNonce, setFilesRefreshNonce] = useState(0);
  const [filesCollapseAllNonce, setFilesCollapseAllNonce] = useState(0);
  const [filesCreateFolderNonce, setFilesCreateFolderNonce] = useState(0);
  // Coordinates "+ 发起单聊" button in the minimalist desktop Chat header with GroupChatChannelSidebar's popover.
  const [dmPickerOpen, setDmPickerOpen] = useState(false);
  // Collapsible sections inside the unified Workbench drawer (both expanded by default, persisted in localStorage).
  const [workbenchSections, setWorkbenchSections] = useState<WorkbenchSectionsState>(
    () => readPersistedWorkbenchSections(),
  );
  const projectsSectionExpanded = workbenchSections.projects;
  const teamSectionExpanded = workbenchSections.team;
  const setProjectsSectionExpanded = (next: boolean | ((prev: boolean) => boolean)) => {
    setWorkbenchSections((prev) => ({
      ...prev,
      projects: typeof next === 'function' ? next(prev.projects) : next,
    }));
  };
  const setTeamSectionExpanded = (next: boolean | ((prev: boolean) => boolean)) => {
    setWorkbenchSections((prev) => ({
      ...prev,
      team: typeof next === 'function' ? next(prev.team) : next,
    }));
  };
  const didMountSectionsRef = useRef(false);
  useEffect(() => {
    if (!didMountSectionsRef.current) {
      didMountSectionsRef.current = true;
      return;
    }
    writePersistedWorkbenchSections(workbenchSections);
  }, [workbenchSections]);
  // Triggers SidebarTaskList's create-task modal from the "项目" section "+ 新建" button.
  const [createTaskRequestNonce, setCreateTaskRequestNonce] = useState(0);
  // Triggers SidebarAgentsPanel's AgentCreateModal from the "团队" section "+ 新建" button.
  const [createAgentRequestNonce, setCreateAgentRequestNonce] = useState(0);
  const prevGroupChatOpenRef = useRef(Boolean(groupChat?.isOpen));

  // Tracks active Dockview panel when SidebarContent is rendered standalone without ProjectSidebarRegion.
  const [internalActiveDockPanel, setInternalActiveDockPanel] = useState<ActiveDockPanelState | null>(
    () => (controlledActiveDockPanel !== undefined ? null : getLastKnownActiveDockPanel()),
  );
  const resolvedActiveDockPanel = controlledActiveDockPanel !== undefined
    ? controlledActiveDockPanel
    : internalActiveDockPanel;

  // Sync left sidebar mode and active Dockview panel state when rendered standalone without ProjectSidebarRegion.
  useEffect(() => {
    if (onSidebarModeChange && controlledActiveDockPanel !== undefined) return undefined;
    const handleActiveDockPanel = (event: Event) => {
      const parsed = parseActiveDockPanelEvent(event);
      if (!parsed) return;
      if (controlledActiveDockPanel === undefined) {
        setInternalActiveDockPanel(parsed);
      }
      if (onSidebarModeChange) return;
      const sync = resolveSidebarSyncForDockPanel(parsed.component, Boolean(groupChat));
      if (!sync) return;
      if (sync.closeRepoDrawer) {
        openRepoDrawer(null);
      }
      setInternalSidebarMode(sync.mode);
    };
    window.addEventListener(ACTIVE_DOCK_PANEL_EVENT, handleActiveDockPanel);
    return () => window.removeEventListener(ACTIVE_DOCK_PANEL_EVENT, handleActiveDockPanel);
  }, [controlledActiveDockPanel, groupChat, onSidebarModeChange, openRepoDrawer]);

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

  const activeProjectCount = useMemo(() => {
    const nodeIds = new Set<string>();
    for (const node of nodes) {
      const nid = normalizePeerId(node.id, selfPeerId);
      if (nid) {
        nodeIds.add(nid);
      }
    }
    if (snapshotsByNode) {
      for (const key of Object.keys(snapshotsByNode)) {
        const nid = normalizePeerId(key, selfPeerId);
        if (nid) {
          nodeIds.add(nid);
        }
      }
    }
    const normalizedActive = normalizePeerId(activeNodeId, selfPeerId);
    if (nodeIds.size === 0 && normalizedActive) {
      nodeIds.add(normalizedActive);
    }

    let total = 0;
    for (const nid of nodeIds) {
      const fromMap = snapshotsByNode?.[nid];
      const fromGetter = typeof getNodeSnapshot === 'function' ? getNodeSnapshot(nid) : undefined;
      const nodeTasks = (fromMap && Array.isArray(fromMap.tasks) ? fromMap.tasks : undefined)
        ?? (fromGetter && Array.isArray(fromGetter.tasks) ? fromGetter.tasks : undefined)
        ?? (nid === normalizedActive ? tasks : []);
      for (const task of nodeTasks) {
        if (task.id !== COORDINATOR_TASK_ID && !task.parentId && task.status !== 'archived') {
          total += 1;
        }
      }
    }
    return total;
  }, [activeNodeId, getNodeSnapshot, nodes, selfPeerId, snapshotsByNode, tasks]);
  const activeAgentCount = useMemo(
    () =>
      (agentsCtx?.agents ?? []).filter((agent) => agent.status !== 'archived').length,
    [agentsCtx?.agents],
  );

  const effectiveMode: SidebarMode = !groupChat && sidebarMode === 'chat' ? 'tasks' : sidebarMode;
  const activeDockComponent = resolvedActiveDockPanel?.component ?? null;
  const isChatPanelActive = activeDockComponent !== null
    ? activeDockComponent === 'groupChat'
    : Boolean(groupChat?.isOpen);
  const totalUnread = groupChat?.totalUnreadCount ?? 0;
  const isDmPickerOpen = effectiveMode === 'chat' && dmPickerOpen;

  const handleSelectSidebarMode = (nextMode: SidebarMode) => {
    const normalized = normalizeSidebarMode(nextMode);
    setSidebarMode(normalized);
    if (normalized === 'chat' && groupChat) {
      openRepoDrawer(null);
      groupChat.openGroupChat();
    } else if (normalized === 'files') {
      openRepoDrawer(null);
    }
  };

  // Segmented switcher stays on Mobile drawer only; Desktop uses the permanent 44px Activity Rail.
  const modeSwitcher = isMobile ? (
    <div
      role="tablist"
      aria-label="侧边栏模式切换"
      data-testid="sidebar-mode-switcher"
      className={`grid gap-1 rounded-md bg-muted/70 p-0.5 ${groupChat ? 'grid-cols-3' : 'grid-cols-2'}`}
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
        <span>工作台</span>
      </button>

      <button
        type="button"
        role="tab"
        aria-selected={effectiveMode === 'files'}
        data-testid="sidebar-mode-files"
        onClick={() => handleSelectSidebarMode('files')}
        className={`inline-flex h-7 items-center justify-center gap-1 rounded-[3px] text-xs font-medium transition-all ${
          effectiveMode === 'files'
            ? 'border border-border/75 border-b-primary/70 bg-background text-foreground shadow-sm'
            : 'border border-transparent text-muted-foreground hover:text-foreground'
        }`}
      >
        <Folder className="h-3.5 w-3.5 shrink-0" />
        <span>文件</span>
      </button>
    </div>
  ) : null;

  const activeSearchValue = effectiveMode === 'chat'
    ? chatSearchQuery
    : effectiveMode === 'files'
      ? filesSearchQuery
      : searchFilter;
  const hasActiveSearchQuery = activeSearchValue.trim().length > 0;
  const hasWorkbenchSearchQuery = effectiveMode === 'tasks' && searchFilter.trim().length > 0;
  const isProjectsOpen = projectsSectionExpanded || hasWorkbenchSearchQuery;
  const isTeamOpen = teamSectionExpanded || hasWorkbenchSearchQuery;

  const handleRequestNewProject = () => {
    if (!isProjectsOpen) {
      setProjectsSectionExpanded(true);
      window.requestAnimationFrame(() => {
        setCreateTaskRequestNonce((prev) => prev + 1);
      });
    } else {
      setCreateTaskRequestNonce((prev) => prev + 1);
    }
  };

  const handleRequestNewAgent = () => {
    if (!isTeamOpen) {
      setTeamSectionExpanded(true);
      window.requestAnimationFrame(() => {
        setCreateAgentRequestNonce((prev) => prev + 1);
      });
    } else {
      setCreateAgentRequestNonce((prev) => prev + 1);
    }
  };

  useEffect(() => {
    onHasActiveSearchQueryChange?.(hasActiveSearchQuery);
  }, [hasActiveSearchQuery, onHasActiveSearchQueryChange]);

  const handleActiveSearchChange = (value: string) => {
    if (effectiveMode === 'chat') {
      setChatSearchQuery(value);
    } else if (effectiveMode === 'files') {
      setFilesSearchQuery(value);
    } else {
      onSearchFilterChange(value);
    }
  };
  const handleActiveSearchClear = () => {
    if (effectiveMode === 'chat') {
      setChatSearchQuery('');
    } else if (effectiveMode === 'files') {
      setFilesSearchQuery('');
    } else {
      onClearSearchFilter();
    }
  };

  // Minimalist desktop header right action: frameless "+" icon in Chat mode; compact folder/refresh/collapse icons in Files mode.
  const isDesktopChat = !isMobile && effectiveMode === 'chat';
  const isDesktopFiles = !isMobile && effectiveMode === 'files';
  const headerRightSlot = isMobile ? (
    effectiveMode === 'tasks' ? (
      <SidebarNodeSwitcherMenu />
    ) : null
  ) : effectiveMode === 'chat' ? (
    <button
      type="button"
      data-testid="chat-new-dm-button"
      aria-label="发起单聊"
      aria-expanded={isDmPickerOpen}
      title="发起单聊"
      onClick={() => setDmPickerOpen((prev) => !prev)}
      className={`flex h-7 w-7 items-center justify-center transition-colors ${
        isDmPickerOpen
          ? 'bg-[var(--gba-cta)] text-primary'
          : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
      }`}
      style={{ clipPath: 'var(--gba-cut-sm)' }}
    >
      <PixelPlusIcon className="h-3.5 w-3.5" />
    </button>
  ) : effectiveMode === 'files' ? (
    <div className="flex items-center gap-0.5">
      <button
        type="button"
        data-testid="files-header-new-folder"
        aria-label="新建文件夹"
        title="新建文件夹"
        onClick={() => setFilesCreateFolderNonce((n) => n + 1)}
        className="flex h-7 w-7 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
        style={{ clipPath: 'var(--gba-cut-sm)' }}
      >
        <FolderPlus className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        data-testid="files-header-refresh"
        aria-label="刷新目录"
        title="刷新目录"
        onClick={() => setFilesRefreshNonce((n) => n + 1)}
        className="flex h-7 w-7 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
        style={{ clipPath: 'var(--gba-cut-sm)' }}
      >
        <RefreshCw className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        data-testid="files-header-collapse-all"
        aria-label="全部折叠"
        title="全部折叠"
        onClick={() => setFilesCollapseAllNonce((n) => n + 1)}
        className="flex h-7 w-7 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
        style={{ clipPath: 'var(--gba-cut-sm)' }}
      >
        <ChevronsDownUp className="h-3.5 w-3.5" />
      </button>
    </div>
  ) : null;

  const drawerTitle = effectiveMode === 'chat'
    ? '消息'
    : effectiveMode === 'files'
      ? '文件'
      : '工作台';

  const searchPlaceholder = effectiveMode === 'chat'
    ? '搜索…'
    : effectiveMode === 'files'
      ? '查找文件…'
      : '搜索项目或人员…';

  return (
    <div className="relative flex h-full flex-col bg-[var(--surface-sidebar)] md:w-full md:select-none">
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
        showSearchToggleButton={!isDesktopChat && !isDesktopFiles}
        alwaysShowSearchCapsule={isDesktopChat || isDesktopFiles}
        hideTopBarBorder={!isMobile}
        disableGlobalSearchShortcut={Boolean(onSearchExpandedChange)}
        searchPlaceholder={searchPlaceholder}
        searchExpanded={searchExpanded}
        onSearchExpandedChange={setSearchExpanded}
        showSearch
        t={t}
      />

      {effectiveMode === 'files' ? (
        <SidebarFilesPanel
          projects={projects}
          searchQuery={filesSearchQuery}
          directoryRefreshVersion={filesRefreshNonce}
          collapseAllNonce={filesCollapseAllNonce}
          createFolderRequestNonce={filesCreateFolderNonce}
          t={t}
        />
      ) : effectiveMode === 'chat' && groupChat ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <GroupChatChannelSidebar
            embedded
            hideSearchBar
            hideInlineNewDmButton={!isMobile}
            pickerOpen={!isMobile ? isDmPickerOpen : undefined}
            onPickerOpenChange={!isMobile ? setDmPickerOpen : undefined}
            externalSearchQuery={chatSearchQuery}
            channels={groupChat.channels}
            activeChannelId={isChatPanelActive ? groupChat.activeChannelId : null}
            members={groupChat.members}
            unassignedTasks={groupChat.unassignedTasks}
            agentAvatarIndex={groupChat.agentAvatarIndex}
            onlineMemberCount={onlineSessionCount}
            messagesByChannel={groupChat.messagesByChannel}
            onSelectChannel={(channelId) => groupChat.openGroupChat(channelId)}
            onStartDm={groupChat.startDmChannel}
          />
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
        <div
          data-testid="sidebar-workbench-scroll"
          className="min-h-0 flex-1 overflow-y-auto pb-4 pt-1"
        >
          <section data-testid="workbench-projects-section">
            <div className="flex items-center justify-between gap-1.5 px-3 pb-1.5 pt-1">
              <button
                type="button"
                data-testid="workbench-projects-toggle"
                aria-expanded={isProjectsOpen}
                onClick={() => setProjectsSectionExpanded((prev) => !prev)}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[12px] font-medium text-muted-foreground/80 transition-colors hover:text-foreground"
              >
                {isProjectsOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground/55" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/55" />
                )}
                <span className="truncate">项目</span>
                <span className="text-[11px] font-normal tabular-nums text-muted-foreground/55">
                  ({activeProjectCount})
                </span>
              </button>
              <button
                type="button"
                data-testid="workbench-new-project-button"
                aria-label="新建项目"
                title="新建项目"
                onClick={handleRequestNewProject}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted-foreground/80 transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
              >
                <PixelPlusIcon className="h-3 w-3" />
                <span>新建</span>
              </button>
            </div>
            {isProjectsOpen && (
              <SidebarTaskList
                embedded
                projects={projects}
                selectedSession={selectedSession}
                activeDockPanel={resolvedActiveDockPanel}
                searchFilter={searchFilter}
                onDeleteSession={onDeleteSession}
                hideSectionHeader
                createTaskRequestNonce={createTaskRequestNonce}
              />
            )}
          </section>

          <div aria-hidden="true" className="mx-3 my-2.5 h-px shrink-0 bg-[var(--surface-hairline)]" />

          <section data-testid="workbench-team-section">
            <div className="flex items-center justify-between gap-1.5 px-3 pb-1.5 pt-1">
              <button
                type="button"
                data-testid="workbench-team-toggle"
                aria-expanded={isTeamOpen}
                onClick={() => setTeamSectionExpanded((prev) => !prev)}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[12px] font-medium text-muted-foreground/80 transition-colors hover:text-foreground"
              >
                {isTeamOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground/55" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/55" />
                )}
                <span className="truncate">团队</span>
                <span className="text-[11px] font-normal tabular-nums text-muted-foreground/55">
                  ({activeAgentCount})
                </span>
              </button>
              <button
                type="button"
                data-testid="workbench-new-agent-button"
                aria-label="新建人员"
                title="新建人员"
                onClick={handleRequestNewAgent}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted-foreground/80 transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
              >
                <PixelPlusIcon className="h-3 w-3" />
                <span>新建</span>
              </button>
            </div>
            {isTeamOpen && (
              <SidebarAgentsPanel
                embedded
                searchFilter={searchFilter}
                createAgentRequestNonce={createAgentRequestNonce}
              />
            )}
          </section>
        </div>
      )}

      {!isMobile && activeRepoDrawer && effectiveMode === 'tasks' && (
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
