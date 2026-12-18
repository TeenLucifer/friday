import { useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { ChevronsDownUp, Folder, FolderPlus, RefreshCw } from 'lucide-react';

import {
  GroupChatChannelSidebar,
  groupSessionMembersByTask,
  useGroupChatOptional,
} from '@/modules/group-chat';
import { useTasks } from '@/modules/tasks';
import {
  ACTIVE_DOCK_PANEL_EVENT,
  getLastKnownActiveDockPanel,
  parseActiveDockPanelEvent,
  type ActiveDockPanelState,
} from '@/shared/hooks/useActiveDockPanel';
import { PixelChatIcon, PixelPlusIcon } from '@/shared/ui';
import type { Project, ProjectSession } from '@/shared/types';
import {
  normalizeSidebarMode,
  resolveSidebarSyncForDockPanel,
  type SidebarMode,
} from '@/modules/sidebar/SidebarActivityRail';
import SidebarFilesPanel from '@/modules/sidebar/SidebarFilesPanel';
import SidebarHeader from '@/modules/sidebar/SidebarHeader';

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

/** Rendered by Sidebar as the collapsible left drawer for Chat channels and global Files workspace. */
export default function SidebarContent({
  isPWA,
  isMobile,
  isLoading,
  projects,
  searchFilter,
  onSearchFilterChange,
  onClearSearchFilter,
  onCollapseSidebar,
  sidebarMode: controlledSidebarMode,
  onSidebarModeChange,
  activeDockPanel: controlledActiveDockPanel,
  searchExpanded: controlledSearchExpanded,
  onSearchExpandedChange,
  onHasActiveSearchQueryChange,
  t,
}: SidebarContentProps) {
  const { activeNodeId } = useTasks();
  const groupChat = useGroupChatOptional();

  const [internalSidebarMode, setInternalSidebarMode] = useState<SidebarMode>(
    () => (groupChat ? 'chat' : 'files'),
  );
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
      setInternalSidebarMode(sync.mode);
    };
    window.addEventListener(ACTIVE_DOCK_PANEL_EVENT, handleActiveDockPanel);
    return () => window.removeEventListener(ACTIVE_DOCK_PANEL_EVENT, handleActiveDockPanel);
  }, [controlledActiveDockPanel, groupChat, onSidebarModeChange]);

  // Also switch left sidebar to Chat when GroupChat opens programmatically (e.g. Toast click or session DM button).
  useEffect(() => {
    if (onSidebarModeChange) return;
    const isNowOpen = Boolean(groupChat?.isOpen);
    if (isNowOpen && !prevGroupChatOpenRef.current) {
      setInternalSidebarMode('chat');
    }
    prevGroupChatOpenRef.current = isNowOpen;
  }, [groupChat?.isOpen, onSidebarModeChange]);

  const onlineSessionCount = useMemo(
    () =>
      groupChat
        ? groupSessionMembersByTask(groupChat.members, groupChat.unassignedTasks).onlineSessionCount
        : 0,
    [groupChat],
  );

  const effectiveMode: SidebarMode = !groupChat && sidebarMode === 'chat' ? 'tasks' : sidebarMode;
  const activeDockComponent = resolvedActiveDockPanel?.component ?? null;
  const isChatPanelActive = activeDockComponent !== null
    ? activeDockComponent === 'groupChat'
    : Boolean(groupChat?.isOpen);
  const totalUnread = groupChat?.totalUnreadCount ?? 0;
  const isDmPickerOpen = effectiveMode === 'chat' && dmPickerOpen;

  const activeSearchValue = effectiveMode === 'chat'
    ? chatSearchQuery
    : effectiveMode === 'files'
      ? filesSearchQuery
      : searchFilter;
  const hasActiveSearchQuery = activeSearchValue.trim().length > 0;

  useEffect(() => {
    onHasActiveSearchQueryChange?.(hasActiveSearchQuery);
  }, [hasActiveSearchQuery, onHasActiveSearchQueryChange]);

  // Workbench (`tasks`) runs as a full-width board without a left drawer.
  if (effectiveMode !== 'files' && !(effectiveMode === 'chat' && groupChat)) {
    return null;
  }

  const handleSelectSidebarMode = (nextMode: SidebarMode) => {
    const normalized = normalizeSidebarMode(nextMode);
    setSidebarMode(normalized);
    if (normalized === 'chat' && groupChat) {
      groupChat.openGroupChat();
    }
  };

  const modeSwitcher = isMobile ? (
    <div
      role="tablist"
      aria-label="侧边栏模式切换"
      data-testid="sidebar-mode-switcher"
      className={`grid gap-1 rounded-md bg-muted/70 p-0.5 ${groupChat ? 'grid-cols-2' : 'grid-cols-1'}`}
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
  const headerRightSlot = isMobile ? null : effectiveMode === 'chat' ? (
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

  const drawerTitle = effectiveMode === 'chat' ? '消息' : '文件';
  const searchPlaceholder = effectiveMode === 'chat' ? '搜索…' : '查找文件…';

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
      ) : groupChat ? (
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
      ) : null}
    </div>
  );
}
