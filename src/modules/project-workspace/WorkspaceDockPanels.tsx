import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { Columns2, Maximize2, Minimize2, Rows2 } from 'lucide-react';
import {
  DockviewDefaultTab,
  type IDockviewHeaderActionsProps,
  type IDockviewPanel,
  type IDockviewPanelHeaderProps,
  type IDockviewPanelProps,
  type IWatermarkPanelProps,
} from 'dockview-react';

import { PokedexPanel, TeamBoard } from '@/modules/agents';
import { FileReadOnlyViewer } from '@/modules/code-editor';
import { GroupChatPanel, useGroupChatOptional } from '@/modules/group-chat';
import { NodePillSwitcher, useNodes } from '@/modules/nodes';
import { QuotaBoardPanel } from '@/modules/sidebar';
import { KanbanBoard, useTasks } from '@/modules/tasks';
import type { TerminalFileLinkTarget } from '@/modules/shell';
import FilesWorkspaceView from '@/modules/project-workspace/FilesWorkspaceView';
import type { WorkspaceFileReturnTarget } from '@/modules/project-workspace/filesWorkspaceNav';
import WorkspaceErrorBoundary from '@/modules/project-workspace/WorkspaceErrorBoundary';
import WorkspaceTerminal from '@/modules/project-workspace/WorkspaceTerminal';
import {
  consumePendingWorkbenchDetail,
  FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT,
  parseWorkbenchDetailNavEvent,
  registerWorkbenchHostMount,
} from '@/modules/project-workspace/workbenchDetailNav';
import {
  ACTIVE_DOCK_PANEL_EVENT,
  parseActiveDockPanelEvent,
} from '@/shared/hooks/useActiveDockPanel';
import { formatPlatformBadge, isLocalNode, isRemoteNode, KANBAN_PANEL_ID, normalizePeerId } from '@/shared/nodeRouting';
import type { CodeEditorFile, LLMProvider, Project, ProjectSession, WorkbenchNodeInfo } from '@/shared/types';
import {
  AppContextMenu,
  FridayPokemonLogo,
  PixelCloseIcon,
  PixelPokeBallBrandMark,
  PixelPokedexIcon,
  PixelQuotaIcon,
  PixelSearchIcon,
  PixelTerminalIcon,
  useContextMenu,
  type ContextMenuItem,
} from '@/shared/ui';

export type TerminalDockParams = {
  kind: 'terminal';
  project: Project;
  session: ProjectSession | null;
  newSessionTrigger: number;
  terminalId: string;
  nodeId?: string;
  agentId?: string;
  initialProvider?: LLMProvider;
  isPlainShell?: boolean;
  taskId?: string;
  onPanelFocus?: (panelId: string) => void;
  onSessionBound?: (panelId: string, sessionId: string, provider: string) => void;
  onRegisterKill?: (panelId: string, kill: () => void) => () => void;
  onOpenFile?: (target: TerminalFileLinkTarget, sourceProject: Project, sourceNodeId?: string) => void;
};

export type FileDockParams = {
  kind: 'file';
  file: CodeEditorFile;
  projectPath?: string;
  nodeId?: string;
  baseTitle?: string;
  onPanelFocus?: (panelId: string) => void;
};

export const GROUP_CHAT_PANEL_ID = 'group-chat';
export const QUOTA_BOARD_PANEL_ID = 'quota-board';
export const POKEDEX_BOARD_PANEL_ID = 'pokedex-board';
export const FILES_WORKSPACE_PANEL_ID = 'files-workspace';

export type FilesWorkspaceDockParams = {
  onReturnToSource?: (target: WorkspaceFileReturnTarget) => void;
};

export type DockActions = {
  isMobile?: boolean;
  openKanban: () => void;
  openQuotaBoard?: () => void;
  openPokedexBoard?: () => void;
  openGroupChat: () => void;
  openTabContextMenu?: (
    event: ReactMouseEvent<HTMLElement>,
    api: IDockviewPanelHeaderProps['api'],
    containerApi: IDockviewPanelHeaderProps['containerApi'],
  ) => void;
  openNewTerminal: (options?: {
    groupId?: string;
    direction?: 'within' | 'right' | 'below';
    isPlainShell?: boolean;
    project?: Project;
    initialProvider?: LLMProvider;
    taskId?: string;
    nodeId?: string;
  }) => void;
};

const DockActionsContext = createContext<DockActions>({
  isMobile: false,
  openKanban: () => undefined,
  openQuotaBoard: () => undefined,
  openPokedexBoard: () => undefined,
  openGroupChat: () => undefined,
  openNewTerminal: () => undefined,
});

/** Provides dock-level pane creation actions to DockHeaderActions and DockWatermark without ref-passing during render. */
export const DockActionsProvider = DockActionsContext.Provider;

type WorkbenchSubPage = 'projects' | 'team';

/** Dockview content renderer for the GBA full-page dual-tab Workbench (`项目 | 人员`). */
export function KanbanDockPanel({ api }: IDockviewPanelProps) {
  const { activeNodeId, selfPeerId, setActiveNodeId } = useNodes();
  const [activePage, setActivePage] = useState<WorkbenchSubPage>('projects');
  const [searchQuery, setSearchQuery] = useState('');
  const [isWorkbenchVisible, setIsWorkbenchVisible] = useState(() => {
    if (api && typeof api.isActive === 'boolean' && typeof api.isVisible === 'boolean') {
      return api.isActive && api.isVisible;
    }
    return true;
  });
  const projectsScrollRef = useRef<HTMLDivElement | null>(null);
  const teamScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollPositionsRef = useRef<Record<WorkbenchSubPage, number>>({
    projects: 0,
    team: 0,
  });

  useEffect(() => {
    const syncFromApi = () => {
      if (api && typeof api.isActive === 'boolean' && typeof api.isVisible === 'boolean') {
        setIsWorkbenchVisible(api.isActive && api.isVisible);
      }
    };
    syncFromApi();
    const d1 = api?.onDidActiveChange?.(syncFromApi);
    const d2 = api?.onDidVisibilityChange?.(syncFromApi);
    const handleActiveDockPanel = (event: Event) => {
      const parsed = parseActiveDockPanelEvent(event);
      if (!parsed?.component) return;
      setIsWorkbenchVisible(parsed.component === 'kanban');
    };
    window.addEventListener(ACTIVE_DOCK_PANEL_EVENT, handleActiveDockPanel);
    return () => {
      d1?.dispose?.();
      d2?.dispose?.();
      window.removeEventListener(ACTIVE_DOCK_PANEL_EVENT, handleActiveDockPanel);
    };
  }, [api]);

  const normalizedActiveNodeId = normalizePeerId(activeNodeId, selfPeerId);
  const activeNodeFilterIds = useMemo(
    () => (normalizedActiveNodeId ? [normalizedActiveNodeId] : []),
    [normalizedActiveNodeId],
  );

  const switchWorkbenchPage = useCallback((nextPage: WorkbenchSubPage) => {
    setActivePage((prevPage) => {
      if (prevPage === nextPage) return prevPage;
      const prevEl = prevPage === 'projects' ? projectsScrollRef.current : teamScrollRef.current;
      if (prevEl) {
        scrollPositionsRef.current[prevPage] = prevEl.scrollTop;
      }
      return nextPage;
    });
  }, []);

  // Restore saved scrollTop whenever returning to a tab after switching pages or closing detail.
  useEffect(() => {
    const targetEl = activePage === 'projects' ? projectsScrollRef.current : teamScrollRef.current;
    if (targetEl) {
      targetEl.scrollTop = scrollPositionsRef.current[activePage] ?? 0;
    }
  }, [activePage]);

  // Register stable Workbench host mount, replay any buffered cold-start cross-page target
  // exactly once (after child KanbanBoard/TeamBoard effects attach their listeners), switch
  // to the matching tab (`projects` vs `team`), and sync the active node pill.
  useEffect(() => {
    const unregister = registerWorkbenchHostMount();
    const pending = consumePendingWorkbenchDetail();
    if (pending) {
      switchWorkbenchPage(pending.kind === 'agent' ? 'team' : 'projects');
      if (pending.nodeId) {
        setActiveNodeId(normalizePeerId(pending.nodeId, selfPeerId));
      }
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, {
          detail: { ...pending, __replayed: true },
        }),
      );
    }

    const handleWarmNav = (event: Event) => {
      const parsed = parseWorkbenchDetailNavEvent((event as CustomEvent<unknown>).detail);
      if (!parsed || parsed.__replayed) return;
      switchWorkbenchPage(parsed.kind === 'agent' ? 'team' : 'projects');
      if (parsed.nodeId) {
        setActiveNodeId(normalizePeerId(parsed.nodeId, selfPeerId));
      }
    };
    window.addEventListener(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, handleWarmNav);
    return () => {
      window.removeEventListener(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, handleWarmNav);
      unregister();
    };
  }, [selfPeerId, setActiveNodeId, switchWorkbenchPage]);

  return (
    <div
      data-testid="workbench-dock-panel"
      data-active-page={activePage}
      className="flex h-full w-full flex-col overflow-hidden bg-[var(--surface-chat)]"
      onMouseDownCapture={() => {
        if (!api.isGroupActive) api.setActive();
      }}
    >
      {/* Unified 66px GBA top bar: `项目 | 人员` 16px tabs + single-node switcher + 244×40 search + rightmost action portal slot */}
      <div
        data-testid="workbench-filter-bar"
        className="flex h-[66px] shrink-0 flex-nowrap items-center justify-between gap-4 border-b border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-[26px]"
      >
        <div className="flex min-w-0 flex-1 items-center gap-4">
          <div
            role="tablist"
            aria-label="工作台视图"
            data-testid="workbench-page-tabs"
            className="flex shrink-0 items-center gap-[26px]"
          >
            {(
              [
                { id: 'projects', label: '项目' },
                { id: 'team', label: '人员' },
              ] as const
            ).map((tab) => {
              const isSelected = activePage === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  data-testid={`workbench-tab-${tab.id}`}
                  data-selected={isSelected ? 'true' : 'false'}
                  onClick={() => switchWorkbenchPage(tab.id)}
                  className={`relative inline-flex h-[65px] shrink-0 items-center whitespace-nowrap text-[16px] transition-colors ${
                    isSelected
                      ? 'font-semibold text-foreground shadow-[inset_0_-3px_0_var(--gba-brand)]'
                      : 'font-medium text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>

          <NodePillSwitcher
            selectedNodeId={normalizedActiveNodeId}
            onSelectNode={setActiveNodeId}
            ariaLabel="节点切换"
            containerTestId="workbench-node-tabs"
            testIdPrefix="workbench-node-filter"
            className="min-w-0 shrink overflow-hidden"
          />
        </div>

        <div className="flex shrink-0 items-center gap-2.5">
          <div className="relative h-10 w-[244px] shrink-0">
            <PixelSearchIcon className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/65" />
            <input
              type="text"
              aria-label={activePage === 'projects' ? '搜索项目' : '搜索人员'}
              data-testid="workbench-search-input"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={activePage === 'projects' ? '搜索项目…' : '搜索人员…'}
              className="friday-gba-input h-10 w-full pl-9 pr-8 text-[14px] text-foreground placeholder:text-muted-foreground/60"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label="清空搜索"
                data-testid="workbench-search-clear"
                onClick={() => setSearchQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <PixelCloseIcon className="h-3 w-3" />
              </button>
            )}
          </div>

          {/* Shared portal slot for active sub-page primary toolbar buttons (Track C2 KanbanBoard / TeamBoard) */}
          <div
            id="friday-workbench-toolbar-actions"
            data-testid="workbench-toolbar-actions"
            className="flex shrink-0 items-center gap-2"
          />
        </div>
      </div>

      {/* Independent full-page scroll panes (`项目` / `人员`): keep both mounted so filters, scrollTop & cross-page jump listeners survive tab switches */}
      <div
        ref={projectsScrollRef}
        data-testid="workbench-projects-board-section"
        data-active={activePage === 'projects' ? 'true' : 'false'}
        onScroll={(event) => {
          scrollPositionsRef.current.projects = event.currentTarget.scrollTop;
        }}
        className={
          activePage === 'projects'
            ? 'min-h-0 flex-1 overflow-y-auto px-6 py-5'
            : 'hidden'
        }
      >
        <WorkspaceErrorBoundary showDetails>
          <KanbanBoard
            embedded
            externalSearchQuery={searchQuery}
            externalSelectedNodeIds={activeNodeFilterIds}
            hostHidden={!isWorkbenchVisible}
          />
        </WorkspaceErrorBoundary>
      </div>

      <div
        ref={teamScrollRef}
        data-testid="workbench-team-board-section"
        data-active={activePage === 'team' ? 'true' : 'false'}
        onScroll={(event) => {
          scrollPositionsRef.current.team = event.currentTarget.scrollTop;
        }}
        className={
          activePage === 'team'
            ? 'friday-gba-page-enter min-h-0 flex-1 overflow-y-auto px-6 py-5'
            : 'hidden'
        }
      >
        <WorkspaceErrorBoundary showDetails>
          <TeamBoard
            embedded
            externalSearchQuery={searchQuery}
            externalSelectedNodeIds={activeNodeFilterIds}
          />
        </WorkspaceErrorBoundary>
      </div>
    </div>
  );
}

/** Native Dockview close glyph (`11x11`, `.dv-svg`) matching `DockviewDefaultTab` used by terminal/chat tabs. */
function DockviewCloseIcon() {
  return (
    <svg
      height="11"
      width="11"
      viewBox="0 0 28 28"
      aria-hidden="true"
      focusable="false"
      className="dv-svg"
    >
      <path d="M2.1 27.3L0 25.2L11.55 13.65L0 2.1L2.1 0L13.65 11.55L25.2 0L27.3 2.1L15.75 13.65L27.3 25.2L25.2 27.3L13.65 15.75L2.1 27.3Z" />
    </svg>
  );
}

const CORE_PINNED_DOCK_PANEL_IDS = new Set<string>([
  GROUP_CHAT_PANEL_ID,
  KANBAN_PANEL_ID,
]);

const CORE_PINNED_DOCK_PANEL_COMPONENTS = new Set<string>([
  'groupChat',
  'kanban',
]);

type DockPanelLike = {
  id?: string | null;
  api?: { id?: string | null; component?: string | null; close?: () => void };
  params?: Record<string, unknown>;
};

/** Returns true for core permanent workspace panels (`聊天`, `工作台`) that are protected from tab-menu closing. */
export function isCorePinnedDockPanel(panel: DockPanelLike | null | undefined): boolean {
  if (!panel) return false;
  const id = panel.id ?? panel.api?.id ?? '';
  if (id && CORE_PINNED_DOCK_PANEL_IDS.has(id)) return true;
  const component = panel.api?.component ?? '';
  if (component && CORE_PINNED_DOCK_PANEL_COMPONENTS.has(component)) return true;
  return false;
}

/** Returns true for terminal dock panels (both Agent CLI and plain shell tabs). */
export function isTerminalDockPanel(panel: DockPanelLike | null | undefined): boolean {
  if (!panel) return false;
  if (panel.api?.component === 'terminal') return true;
  if (panel.params && (panel.params as { kind?: unknown }).kind === 'terminal') return true;
  return false;
}

function resolveGroupPanelsForTab(
  api: IDockviewPanelHeaderProps['api'],
  containerApi: IDockviewPanelHeaderProps['containerApi'],
): IDockviewPanel[] {
  if (Array.isArray(api.group?.panels)) {
    return [...api.group.panels];
  }
  if (Array.isArray(containerApi?.groups)) {
    const matchedGroup = containerApi.groups.find(
      (group) => Array.isArray(group.panels) && group.panels.some((panel) => panel.id === api.id),
    );
    if (matchedGroup && Array.isArray(matchedGroup.panels)) {
      return [...matchedGroup.panels];
    }
  }
  return Array.isArray(containerApi?.panels) ? [...containerApi.panels] : [];
}

/** Builds the right-click context menu items for any top workspace Dockview tab. */
export function buildDockTabContextMenuItems(
  api: IDockviewPanelHeaderProps['api'],
  containerApi: IDockviewPanelHeaderProps['containerApi'],
): ContextMenuItem[] {
  const allPanels: IDockviewPanel[] = Array.isArray(containerApi?.panels) ? [...containerApi.panels] : [];
  const groupPanels = resolveGroupPanelsForTab(api, containerApi);
  const currentPanel =
    allPanels.find((panel) => panel.id === api.id)
    ?? groupPanels.find((panel) => panel.id === api.id)
    ?? { id: api.id, api };

  const canCloseCurrent = !isCorePinnedDockPanel(currentPanel);
  const otherClosablePanels = groupPanels.filter(
    (panel) => panel.id !== api.id && !isCorePinnedDockPanel(panel),
  );
  const currentIdx = groupPanels.findIndex((panel) => panel.id === api.id);
  const rightClosablePanels = currentIdx >= 0
    ? groupPanels.slice(currentIdx + 1).filter((panel) => !isCorePinnedDockPanel(panel))
    : [];
  const terminalPanels = allPanels.filter(
    (panel) => isTerminalDockPanel(panel) && !isCorePinnedDockPanel(panel),
  );

  const closePanels = (panels: readonly IDockviewPanel[]) => {
    for (const panel of [...panels]) {
      panel.api?.close?.();
    }
  };

  return [
    {
      id: 'close-current',
      label: '关闭当前标签',
      icon: <PixelCloseIcon className="h-3 w-3" />,
      disabled: !canCloseCurrent,
      onSelect: () => {
        if (canCloseCurrent) {
          api.close();
        }
      },
    },
    {
      id: 'close-others',
      label: '关闭其他标签',
      disabled: otherClosablePanels.length === 0,
      onSelect: () => closePanels(otherClosablePanels),
    },
    {
      id: 'close-right',
      label: '关闭右侧标签',
      disabled: rightClosablePanels.length === 0,
      onSelect: () => closePanels(rightClosablePanels),
    },
    {
      type: 'separator',
      id: 'sep-terminals',
    },
    {
      id: 'close-all-terminals',
      label: '关闭全部终端标签',
      icon: <PixelTerminalIcon className="h-3.5 w-3.5" />,
      danger: true,
      disabled: terminalPanels.length === 0,
      onSelect: () => closePanels(terminalPanels),
    },
  ];
}

function useDockTabContextMenu(
  api: IDockviewPanelHeaderProps['api'],
  containerApi: IDockviewPanelHeaderProps['containerApi'],
) {
  const { openTabContextMenu } = useContext(DockActionsContext);
  const localMenuState = useContextMenu<void>();

  const handleContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (openTabContextMenu) {
        openTabContextMenu(event, api, containerApi);
        return;
      }
      localMenuState.open(event);
    },
    [api, containerApi, localMenuState, openTabContextMenu],
  );

  const localItems = useMemo(
    () => (localMenuState.state ? buildDockTabContextMenuItems(api, containerApi) : []),
    [api, containerApi, localMenuState.state],
  );

  const localMenu = !openTabContextMenu ? (
    <AppContextMenu
      anchor={localMenuState.state?.anchor ?? null}
      items={localItems}
      onClose={localMenuState.close}
      ariaLabel="工作区标签菜单"
      testId="workspace-tab-context-menu"
    />
  ) : null;

  return { handleContextMenu, localMenu };
}

/** Default Dockview tab renderer preserving native title sync, close glyph & middle-click close while adding right-click actions. */
export function WorkspaceDefaultDockTab(props: IDockviewPanelHeaderProps) {
  const { api, containerApi } = props;
  const { handleContextMenu, localMenu } = useDockTabContextMenu(api, containerApi);
  const isPinned = isCorePinnedDockPanel({ id: api.id, api });
  return (
    <>
      <DockviewDefaultTab {...props} hideClose={isPinned} onContextMenu={handleContextMenu} />
      {localMenu}
    </>
  );
}

type IconDockTabProps = {
  api: IDockviewPanelHeaderProps['api'];
  containerApi: IDockviewPanelHeaderProps['containerApi'];
  fallbackTitle: string;
  closeAriaLabel: string;
  icon: ReactNode;
};

/** Shared custom Dockview tab header matching `DockviewDefaultTab` close icon, spacing, middle-click close, and right-click menu. */
function IconDockTab({ api, containerApi, fallbackTitle, closeAriaLabel, icon }: IconDockTabProps) {
  const { handleContextMenu, localMenu } = useDockTabContextMenu(api, containerApi);
  const [titleState, setTitleState] = useState<{ api: IDockviewPanelHeaderProps['api']; title?: string }>(() => ({
    api,
    title: api.title,
  }));
  const isMiddleMouseButtonRef = useRef(false);

  useEffect(() => {
    const disposable = api.onDidTitleChange?.((event) => {
      setTitleState({ api, title: event.title });
    });
    return () => disposable?.dispose();
  }, [api]);

  const title = (titleState.api === api ? titleState.title : api.title) ?? fallbackTitle;

  const handleClose = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement> | ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      api.close();
    },
    [api],
  );

  const handleClosePointerDown = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    event.preventDefault();
  }, []);

  const handleTabPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    isMiddleMouseButtonRef.current = event.button === 1;
  }, []);

  const handleTabPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (isMiddleMouseButtonRef.current && event.button === 1) {
        isMiddleMouseButtonRef.current = false;
        handleClose(event);
      }
    },
    [handleClose],
  );

  const handleTabPointerLeave = useCallback(() => {
    isMiddleMouseButtonRef.current = false;
  }, []);

  return (
    <>
      <div
        className="dv-default-tab"
        onPointerDown={handleTabPointerDown}
        onPointerUp={handleTabPointerUp}
        onPointerLeave={handleTabPointerLeave}
        onContextMenu={handleContextMenu}
      >
        <span className="dv-default-tab-content flex min-w-0 items-center gap-1.5">
          {icon}
          <span className="truncate">{title}</span>
        </span>
        <button
          type="button"
          className="dv-default-tab-action"
          aria-label={closeAriaLabel}
          onPointerDown={handleClosePointerDown}
          onClick={handleClose}
        >
          <DockviewCloseIcon />
        </button>
      </div>
      {localMenu}
    </>
  );
}

/** Custom Dockview tab header for the Quota Board panel showing the pixel quota icon. */
export function QuotaBoardDockTab({ api, containerApi }: IDockviewPanelHeaderProps) {
  return (
    <IconDockTab
      api={api}
      containerApi={containerApi}
      fallbackTitle="额度"
      closeAriaLabel="关闭额度"
      icon={<PixelQuotaIcon className="h-3.5 w-3.5 shrink-0 opacity-85" />}
    />
  );
}

/** Dockview content renderer for the wide-screen Coding Agent Quota Board. */
export function QuotaBoardDockPanel({ api }: IDockviewPanelProps) {
  return (
    <div
      className="h-full w-full overflow-hidden bg-[var(--surface-chat)]"
      onMouseDownCapture={() => {
        if (!api.isGroupActive) api.setActive();
      }}
    >
      <WorkspaceErrorBoundary showDetails>
        <QuotaBoardPanel />
      </WorkspaceErrorBoundary>
    </div>
  );
}

/** Custom Dockview tab header for the Pokédex panel showing the pixel Pokédex icon. */
export function PokedexBoardDockTab({ api, containerApi }: IDockviewPanelHeaderProps) {
  return (
    <IconDockTab
      api={api}
      containerApi={containerApi}
      fallbackTitle="精灵图鉴"
      closeAriaLabel="关闭精灵图鉴"
      icon={<PixelPokedexIcon className="h-3.5 w-3.5 shrink-0 opacity-85" />}
    />
  );
}

/** Dockview content renderer for the wide-screen National Pokédex panel. */
export function PokedexBoardDockPanel({ api }: IDockviewPanelProps) {
  return (
    <div
      className="h-full w-full overflow-hidden bg-[var(--surface-chat)]"
      onMouseDownCapture={() => {
        if (!api.isGroupActive) api.setActive();
      }}
    >
      <WorkspaceErrorBoundary showDetails>
        <PokedexPanel />
      </WorkspaceErrorBoundary>
    </div>
  );
}

/** Dockview content renderer for the FRIDAY agent group-chat tab. */
export function GroupChatDockPanel({ api, containerApi }: IDockviewPanelProps) {
  const groupChat = useGroupChatOptional();
  const groupChatRef = useRef(groupChat);

  useEffect(() => {
    groupChatRef.current = groupChat;
  }, [groupChat]);

  const computePanelVisible = useCallback(() => {
    if (!api.isVisible) return false;
    const hasMaximized = typeof containerApi.hasMaximizedGroup === 'function'
      ? containerApi.hasMaximizedGroup()
      : false;
    if (hasMaximized && !api.group?.api?.isMaximized?.()) {
      return false;
    }
    return true;
  }, [api, containerApi]);

  // Tracks whether this tab is currently visible in the Dockview layout (including split view, excluding obscured/maximized-away states).
  const [isVisible, setIsVisible] = useState(computePanelVisible);

  useEffect(() => {
    const sync = () => {
      const visible = computePanelVisible();
      setIsVisible(visible);
      groupChatRef.current?.setPanelActive(visible);
    };
    sync();
    const d1 = api.onDidActiveChange?.(sync);
    const d2 = api.onDidVisibilityChange?.(sync);
    const d3 = containerApi.onDidMaximizedGroupChange?.(sync);
    return () => {
      d1?.dispose();
      d2?.dispose();
      d3?.dispose();
      groupChatRef.current?.setPanelActive(false);
    };
  }, [api, computePanelVisible, containerApi]);

  return (
    <div
      className="h-full w-full overflow-hidden bg-[var(--surface-chat)]"
      onMouseDownCapture={() => {
        if (!api.isGroupActive) api.setActive();
      }}
    >
      <WorkspaceErrorBoundary showDetails>
        <GroupChatPanel isActive={isVisible} />
      </WorkspaceErrorBoundary>
    </div>
  );
}

/** Per-node keepalive pane for a multi-machine plain shell tab so switching machines never kills running commands. */
function PlainShellNodePane({
  nodeId,
  project,
  isActive,
  visible,
  newSessionTrigger,
  initialTerminalId,
  onRegisterNodeKill,
  onOpenNodeFile,
}: {
  nodeId: string;
  project: Project;
  isActive: boolean;
  visible: boolean;
  newSessionTrigger: number;
  initialTerminalId: string;
  onRegisterNodeKill: (nodeId: string, kill: () => void) => () => void;
  onOpenNodeFile: (target: TerminalFileLinkTarget, sourceProject: Project, sourceNodeId: string) => void;
}) {
  const handleRegisterKill = useCallback(
    (kill: () => void) => onRegisterNodeKill(nodeId, kill),
    [nodeId, onRegisterNodeKill],
  );
  const handleOpenFile = useCallback(
    (target: TerminalFileLinkTarget) => onOpenNodeFile(target, project, nodeId),
    [nodeId, onOpenNodeFile, project],
  );

  return (
    <div
      data-testid={`shell-node-pane-${nodeId}`}
      data-shell-active={visible ? 'true' : 'false'}
      className={visible ? 'h-full w-full' : 'hidden h-full w-full'}
    >
      <WorkspaceErrorBoundary showDetails>
        <WorkspaceTerminal
          project={project}
          session={null}
          isActive={isActive && visible}
          newSessionTrigger={newSessionTrigger}
          initialTerminalId={initialTerminalId}
          nodeId={nodeId}
          isPlainShell
          onRegisterKill={handleRegisterKill}
          onOpenFile={handleOpenFile}
        />
      </WorkspaceErrorBoundary>
    </div>
  );
}

/** Dockview content renderer for interactive Agent CLI and plain shell terminals. */
export function TerminalDockPanel({ api, params }: IDockviewPanelProps<TerminalDockParams>) {
  const { getNodeSnapshot } = useTasks();
  const { nodes, onlineNodes, selfPeerId, isLoading: isNodesLoading } = useNodes();
  // Tracks whether this tab is the visible active panel in its dock group so focus stays scoped.
  const [isActive, setIsActive] = useState(() => api.isActive && api.isVisible);

  useEffect(() => {
    const sync = () => setIsActive(api.isActive && api.isVisible);
    sync();
    const d1 = api.onDidActiveChange(sync);
    const d2 = api.onDidVisibilityChange(sync);
    return () => {
      d1.dispose();
      d2.dispose();
    };
  }, [api]);

  const isPlainShell = params.isPlainShell === true;
  const panelNodeId = normalizePeerId(params.nodeId, selfPeerId);
  const [activeShellNodeId, setActiveShellNodeId] = useState<string>(panelNodeId);
  const [mountedShellNodes, setMountedShellNodes] = useState<string[]>(() => (panelNodeId ? [panelNodeId] : []));

  useEffect(() => {
    if (!panelNodeId) return;
    setActiveShellNodeId((prev) => prev || panelNodeId);
    setMountedShellNodes((prev) => (prev.length > 0 ? prev : [panelNodeId]));
  }, [panelNodeId]);

  const onlineNodeIdSet = useMemo(() => {
    const source = Array.isArray(onlineNodes)
      ? onlineNodes
      : nodes.filter(
          (node) => node.isLocal || isLocalNode(node.id, selfPeerId) || node.status === 'online',
        );
    const ids = new Set<string>();
    if (selfPeerId) ids.add(selfPeerId);
    for (const node of source) {
      if (node.isLocal || isLocalNode(node.id, selfPeerId) || node.status === 'online') {
        const nid = normalizePeerId(node.id, selfPeerId);
        if (nid) ids.add(nid);
      }
    }
    return ids;
  }, [nodes, onlineNodes, selfPeerId]);

  useEffect(() => {
    if (!isPlainShell || isNodesLoading || !selfPeerId) return;
    if (!isRemoteNode(activeShellNodeId, selfPeerId)) return;
    if (onlineNodeIdSet.has(activeShellNodeId)) return;
    setActiveShellNodeId(selfPeerId);
    setMountedShellNodes((prev) => {
      const remaining = prev.filter((nid) => !isRemoteNode(nid, selfPeerId) || onlineNodeIdSet.has(nid));
      return remaining.includes(selfPeerId) ? remaining : [selfPeerId, ...remaining];
    });
  }, [activeShellNodeId, isNodesLoading, isPlainShell, onlineNodeIdSet, selfPeerId]);

  const handleSwitchShellNode = useCallback((nextNodeId: string) => {
    const normalized = normalizePeerId(nextNodeId, selfPeerId);
    if (!normalized) return;
    setActiveShellNodeId(normalized);
    setMountedShellNodes((prev) => (prev.includes(normalized) ? prev : [...prev, normalized]));
  }, [selfPeerId]);

  const shellProjectsByNode = useMemo(() => {
    const map = new Map<string, Project>();
    if (!isPlainShell) return map;
    for (const nid of mountedShellNodes) {
      if (nid === panelNodeId) {
        map.set(nid, params.project);
        continue;
      }
      const snapshot = getNodeSnapshot?.(nid);
      const root = snapshot?.workbenchRoot?.trim() || '';
      const nodeInfo = nodes.find((node) => normalizePeerId(node.id, selfPeerId) === nid);
      const displayName =
        nodeInfo?.displayName?.trim()
        || nodeInfo?.name?.trim()
        || (isRemoteNode(nid, selfPeerId) ? nid : '本机');
      map.set(nid, {
        projectId: snapshot?.workbenchProjectId || `workbench-${nid}`,
        displayName,
        path: root,
        fullPath: root,
      });
    }
    return map;
  }, [getNodeSnapshot, isPlainShell, mountedShellNodes, nodes, panelNodeId, params.project, selfPeerId]);

  const handleSessionIdentified = useCallback(
    (sessionId: string, provider: string) => {
      params.onSessionBound?.(api.id, sessionId, provider);
    },
    [api.id, params],
  );

  const shellKillsByNodeRef = useRef<Map<string, () => void>>(new Map());

  const handleRegisterKill = useCallback(
    (kill: () => void) => params.onRegisterKill?.(api.id, kill) ?? (() => undefined),
    [api.id, params],
  );

  const handleRegisterShellNodeKill = useCallback((nid: string, kill: () => void) => {
    shellKillsByNodeRef.current.set(nid, kill);
    return () => {
      if (shellKillsByNodeRef.current.get(nid) === kill) {
        shellKillsByNodeRef.current.delete(nid);
      }
    };
  }, []);

  useEffect(() => {
    if (!isPlainShell) return undefined;
    const killAll = () => {
      const kills = Array.from(shellKillsByNodeRef.current.values());
      shellKillsByNodeRef.current.clear();
      for (const kill of kills) {
        kill();
      }
    };
    return params.onRegisterKill?.(api.id, killAll);
  }, [api.id, isPlainShell, params]);

  const handleOpenFile = useCallback(
    (target: TerminalFileLinkTarget) => {
      params.onOpenFile?.(target, params.project, params.nodeId);
    },
    [params],
  );

  const handleOpenShellNodeFile = useCallback(
    (target: TerminalFileLinkTarget, sourceProject: Project, sourceNodeId: string) => {
      params.onOpenFile?.(target, sourceProject, sourceNodeId);
    },
    [params],
  );

  return (
    <div
      className="flex h-full w-full flex-col overflow-hidden bg-card"
      onMouseDownCapture={() => {
        if (!api.isGroupActive) api.setActive();
        params.onPanelFocus?.(api.id);
      }}
    >
      {isPlainShell && (
        <div
          data-testid="shell-node-toolbar"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-3 py-1.5"
        >
          <NodePillSwitcher
            selectedNodeId={activeShellNodeId}
            onSelectNode={handleSwitchShellNode}
            onlineOnly
            ariaLabel="终端机器切换"
            containerTestId="shell-node-switcher"
            testIdPrefix="shell-node-filter"
          />
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-hidden">
        {isPlainShell ? (
          mountedShellNodes.map((nid) => (
            <PlainShellNodePane
              key={nid}
              nodeId={nid}
              project={shellProjectsByNode.get(nid) ?? params.project}
              isActive={isActive}
              visible={nid === activeShellNodeId}
              newSessionTrigger={params.newSessionTrigger}
              initialTerminalId={`${params.terminalId || api.id}:${nid}`}
              onRegisterNodeKill={handleRegisterShellNodeKill}
              onOpenNodeFile={handleOpenShellNodeFile}
            />
          ))
        ) : (
          <WorkspaceErrorBoundary showDetails>
            <WorkspaceTerminal
              project={params.project}
              session={params.session}
              isActive={isActive}
              newSessionTrigger={params.newSessionTrigger}
              initialTerminalId={params.terminalId}
              nodeId={params.nodeId}
              agentId={params.agentId}
              initialProvider={params.initialProvider}
              isPlainShell={false}
              onSessionIdentified={handleSessionIdentified}
              onRegisterKill={handleRegisterKill}
              onOpenFile={handleOpenFile}
            />
          </WorkspaceErrorBoundary>
        )}
      </div>
    </div>
  );
}

type WorkbenchFileRenamedDetail = {
  nodeId?: string;
  oldPath?: string;
  newPath?: string;
  newName?: string;
  type?: 'file' | 'directory';
};

function remapDockFilePath(
  currentPath: string,
  oldPath: string,
  newPath: string,
  type: 'file' | 'directory',
): string | null {
  if (!currentPath || !oldPath || !newPath) return null;
  const normCurrent = currentPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const normOld = oldPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const normNew = newPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const caseInsensitive = /^[a-z]:|^\/\//i.test(normCurrent) || /^[a-z]:|^\/\//i.test(normOld);
  const cmpCurrent = caseInsensitive ? normCurrent.toLowerCase() : normCurrent;
  const cmpOld = caseInsensitive ? normOld.toLowerCase() : normOld;
  const preserveSeparator = (mapped: string) =>
    currentPath.includes('\\') && !currentPath.includes('/') ? mapped.replace(/\//g, '\\') : mapped;

  if (cmpCurrent === cmpOld) return preserveSeparator(normNew);
  if (type === 'directory' && cmpCurrent.startsWith(`${cmpOld}/`)) {
    return preserveSeparator(`${normNew}${normCurrent.slice(normOld.length)}`);
  }
  return null;
}

/** WorkspaceMain keeps the Files dock mounted so Neovim buffers survive tab switches. */
export function FilesWorkspaceDockPanel({ api, params }: IDockviewPanelProps<FilesWorkspaceDockParams>) {
  // Suppress focus and defer terminal redraws until this panel is visible again.
  const [isActive, setIsActive] = useState(() => api.isActive && api.isVisible);
  useEffect(() => {
    const sync = () => setIsActive(api.isActive && api.isVisible);
    sync();
    const active = api.onDidActiveChange(sync);
    const visible = api.onDidVisibilityChange(sync);
    return () => {
      active.dispose();
      visible.dispose();
    };
  }, [api]);

  return (
    <div data-testid="files-workspace-dock-panel" className="h-full w-full overflow-hidden bg-[var(--surface-chat)]">
      <WorkspaceErrorBoundary showDetails>
        <FilesWorkspaceView isActive={isActive} onReturnToSource={params?.onReturnToSource} />
      </WorkspaceErrorBoundary>
    </div>
  );
}

/** Legacy compatibility shim for any persisted `component: 'file'` Dockview panel (stripped on startup in v3.5.0). */
export function FileDockPanel({ api, params }: IDockviewPanelProps<FileDockParams>) {
  const [reloadVersion, setReloadVersion] = useState(0);
  const [activeFile, setActiveFile] = useState<CodeEditorFile>(params.file);
  const activeFileRef = useRef<CodeEditorFile>(params.file);
  const baseTitleRef = useRef(params.baseTitle || params.file.name);

  useEffect(() => {
    activeFileRef.current = params.file;
    setActiveFile(params.file);
  }, [params.file]);

  useEffect(() => {
    baseTitleRef.current = params.baseTitle || activeFile.name;
  }, [activeFile.name, params.baseTitle]);

  useEffect(() => {
    const normalizedFilePath = (activeFile.path || '').replace(/\\/g, '/').toLowerCase();
    const handleBranchChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ rootPath?: string }>).detail;
      const root = (detail?.rootPath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (!root || !normalizedFilePath) return;
      if (normalizedFilePath === root || normalizedFilePath.startsWith(`${root}/`)) {
        setReloadVersion((version) => version + 1);
      }
    };
    window.addEventListener('workbench:git-branch-changed', handleBranchChanged);
    return () => window.removeEventListener('workbench:git-branch-changed', handleBranchChanged);
  }, [activeFile.path]);

  useEffect(() => {
    const handleFileRenamed = (event: Event) => {
      const detail = (event as CustomEvent<WorkbenchFileRenamedDetail | undefined>).detail;
      if (!detail?.oldPath || !detail?.newPath) return;
      const currentFile = activeFileRef.current;
      if (normalizePeerId(detail.nodeId) !== normalizePeerId(currentFile.nodeId ?? params.nodeId)) return;
      const nextPath = remapDockFilePath(
        currentFile.path,
        detail.oldPath,
        detail.newPath,
        detail.type === 'directory' ? 'directory' : 'file',
      );
      if (!nextPath || nextPath === currentFile.path) return;

      const oldFileName = currentFile.name || (currentFile.path.replace(/\\/g, '/').split('/').pop() ?? '');
      const nextFileName = nextPath.replace(/\\/g, '/').split('/').pop() || currentFile.name;
      const prevBaseTitle = baseTitleRef.current || oldFileName;
      const nextBaseTitle =
        oldFileName && prevBaseTitle.endsWith(oldFileName)
          ? `${prevBaseTitle.slice(0, prevBaseTitle.length - oldFileName.length)}${nextFileName}`
          : nextFileName;

      const nextFile: CodeEditorFile = {
        ...currentFile,
        path: nextPath,
        name: nextFileName,
      };
      activeFileRef.current = nextFile;
      baseTitleRef.current = nextBaseTitle;
      setActiveFile(nextFile);
      api.setTitle(nextBaseTitle);
      api.updateParameters?.({
        ...params,
        file: nextFile,
        baseTitle: nextBaseTitle,
      } satisfies FileDockParams);
    };
    window.addEventListener('workbench:file-renamed', handleFileRenamed);
    return () => window.removeEventListener('workbench:file-renamed', handleFileRenamed);
  }, [api, params]);

  return (
    <div
      className="h-full w-full overflow-hidden bg-background"
      onMouseDownCapture={() => {
        if (!api.isGroupActive) api.setActive();
        params.onPanelFocus?.(api.id);
      }}
    >
      <WorkspaceErrorBoundary showDetails>
        <FileReadOnlyViewer
          file={{
            name: activeFile.name,
            path: activeFile.path,
            projectName: activeFile.projectId,
            nodeId: activeFile.nodeId ?? params.nodeId,
            ...(activeFile.diffInfo ? { diffInfo: activeFile.diffInfo } : {}),
          }}
          nodeId={activeFile.nodeId ?? params.nodeId}
          reloadToken={reloadVersion}
        />
      </WorkspaceErrorBoundary>
    </div>
  );
}

const NON_SPLITTABLE_SINGLETON_IDS = new Set<string>([
  GROUP_CHAT_PANEL_ID,
  KANBAN_PANEL_ID,
  QUOTA_BOARD_PANEL_ID,
  POKEDEX_BOARD_PANEL_ID,
  FILES_WORKSPACE_PANEL_ID,
]);

const NON_SPLITTABLE_SINGLETON_COMPONENTS = new Set<string>([
  'groupChat',
  'kanban',
  'quota-board',
  'pokedex-board',
  'files',
]);

/** Per-group header actions: split right/down on terminal & file tabs, and dynamic maximize/restore only when split or maximized. */
export function DockHeaderActions({ containerApi, group, activePanel }: IDockviewHeaderActionsProps) {
  const { openNewTerminal } = useContext(DockActionsContext);
  // Reflects whether this group is currently zoomed to fill the dock canvas.
  const [maximized, setMaximized] = useState(() => group.api.isMaximized());
  // Reflects total dock groups so Maximize/Restore appears only in multi-pane splits (or when already maximized).
  const [groupCount, setGroupCount] = useState(() =>
    Array.isArray(containerApi.groups) ? containerApi.groups.length : 1,
  );
  const activeComponent = activePanel?.api?.component;
  const canSplit =
    !(activePanel?.id && NON_SPLITTABLE_SINGLETON_IDS.has(activePanel.id))
    && !(activeComponent && NON_SPLITTABLE_SINGLETON_COMPONENTS.has(activeComponent));
  const canToggleMaximize = groupCount > 1 || maximized;

  useEffect(() => {
    const syncGroups = () => {
      setGroupCount(Array.isArray(containerApi.groups) ? containerApi.groups.length : 1);
    };
    const d1 = containerApi.onDidMaximizedGroupChange(() => {
      setMaximized(group.api.isMaximized());
    });
    const d2 = containerApi.onDidAddGroup?.(syncGroups);
    const d3 = containerApi.onDidRemoveGroup?.(syncGroups);
    syncGroups();
    return () => {
      d1.dispose();
      d2?.dispose();
      d3?.dispose();
    };
  }, [containerApi, group]);

  if (!canSplit && !canToggleMaximize) {
    return null;
  }

  const buttonClass = 'flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground';

  return (
    <div className="flex h-full items-center gap-0.5 px-1.5">
      {canSplit && (
        <>
          <button
            type="button"
            className={buttonClass}
            title="向右分屏"
            aria-label="向右分屏"
            onClick={() => openNewTerminal({ groupId: group.id, direction: 'right', isPlainShell: true })}
          >
            <Columns2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            className={buttonClass}
            title="向下分屏"
            aria-label="向下分屏"
            onClick={() => openNewTerminal({ groupId: group.id, direction: 'below', isPlainShell: true })}
          >
            <Rows2 className="h-3.5 w-3.5" />
          </button>
        </>
      )}
      {canToggleMaximize && (
        <button
          type="button"
          className={buttonClass}
          title={maximized ? '还原分屏' : '最大化当前分屏'}
          aria-label={maximized ? '还原分屏' : '最大化当前分屏'}
          onClick={() => {
            if (group.api.isMaximized()) group.api.exitMaximized();
            else group.api.maximize();
          }}
        >
          {maximized ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
        </button>
      )}
    </div>
  );
}

function resolveOnlineNodeToken(node: WorkbenchNodeInfo): string | null {
  if (node.platform) {
    return formatPlatformBadge(node.platform, !node.isLocal);
  }
  const combined = [
    node.displayName,
    node.name,
    node.machineName,
    node.remoteHostname,
    node.hostname,
  ]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join(' ');

  if (/mac|mbp|mba|darwin/i.test(combined)) return 'MAC';
  if (/win|desktop-/i.test(combined)) return 'WIN';
  if (/linux|ubuntu|debian/i.test(combined)) return 'LINUX';

  const primary = (node.displayName || node.name || '').trim();
  if (node.isLocal) {
    if (!primary || primary === '本机') return null;
    if (/^[A-Za-z0-9_-]{1,10}$/.test(primary)) return primary.toUpperCase();
    return 'LOCAL';
  }
  if (/^[A-Za-z0-9_-]{1,10}$/.test(primary)) return primary.toUpperCase();
  return 'NODE';
}

function formatHomeOnlineStatus(nodes: WorkbenchNodeInfo[]): string {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return 'FRIDAY ONLINE';
  }
  const onlineNodes = nodes.filter((node) => node.isLocal || node.status === 'online');
  const tokens: string[] = [];
  for (const node of onlineNodes) {
    const token = resolveOnlineNodeToken(node);
    if (token && !tokens.includes(token)) {
      tokens.push(token);
    }
  }
  return tokens.length > 0 ? `${tokens.join(' · ')} ONLINE` : 'FRIDAY ONLINE';
}

export function getQuickJumpShortcutLabel(platformHint?: string): string {
  const source = platformHint !== undefined
    ? platformHint
    : typeof navigator !== 'undefined'
      ? `${navigator.platform || ''} ${navigator.userAgent || ''}`
      : '';
  return /mac|iphone|ipad|ipod/i.test(source) ? '⌘K' : 'Ctrl+K';
}

/** Quiet GBA home canvas shown when all dock panels are closed (zero 72-sprite marquee bloat). */
export function DockWatermark(_props: IWatermarkPanelProps) {
  const { nodes } = useNodes();
  const statusLabel = formatHomeOnlineStatus(nodes);
  const quickJumpShortcut = getQuickJumpShortcutLabel();

  return (
    <div
      data-testid="friday-home-watermark"
      className="relative flex h-full w-full select-none flex-col items-center justify-center overflow-hidden bg-[var(--surface-chat)] px-6 py-8 text-center"
    >
      <div
        data-testid="friday-home-hero"
        className="friday-gba-modal relative z-10 flex w-full max-w-[385px] flex-col items-start px-6 py-6 text-left"
      >
        <div
          data-testid="friday-home-brand-stack"
          className="flex items-center gap-3"
        >
          <PixelPokeBallBrandMark variant="color" className="h-9 w-9 shrink-0" />
          <FridayPokemonLogo className="h-auto w-40 select-none" />
        </div>

        <div
          data-testid="friday-home-status"
          className="mt-4 flex items-center gap-2 text-muted-foreground"
        >
          <span
            aria-hidden="true"
            className="inline-block h-1.5 w-1.5 shrink-0 bg-[var(--gba-green)]"
          />
          <span className="font-pixel text-[10px] uppercase leading-none tracking-[0.12em]">
            {statusLabel}
          </span>
        </div>

        <div
          data-testid="friday-home-shortcuts"
          className="mt-5 flex w-full items-center gap-3 border-t border-[var(--surface-hairline)] pt-3.5 text-xs text-muted-foreground"
        >
          <span>
            <kbd className="font-mono text-[11px] font-medium text-foreground">Ctrl + `</kbd> 终端
          </span>
          <span aria-hidden="true">·</span>
          <span>
            <kbd className="font-mono text-[11px] font-medium text-foreground">{quickJumpShortcut}</kbd> 命令面板
          </span>
        </div>
      </div>
    </div>
  );
}
