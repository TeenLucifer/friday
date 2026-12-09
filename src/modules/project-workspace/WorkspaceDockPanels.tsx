import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { Columns2, Maximize2, Minimize2, Rows2 } from 'lucide-react';
import type {
  IDockviewHeaderActionsProps,
  IDockviewPanelHeaderProps,
  IDockviewPanelProps,
  IWatermarkPanelProps,
} from 'dockview-react';

import { PokedexPanel, TeamBoard } from '@/modules/agents';
import { CodeEditor } from '@/modules/code-editor';
import { GroupChatPanel, useGroupChatOptional } from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { QuotaBoardPanel } from '@/modules/sidebar';
import { KanbanBoard, useTasks } from '@/modules/tasks';
import type { TerminalFileLinkTarget } from '@/modules/shell';
import WorkspaceErrorBoundary from '@/modules/project-workspace/WorkspaceErrorBoundary';
import WorkspaceTaskContextBar from '@/modules/project-workspace/WorkspaceTaskContextBar';
import WorkspaceTerminal from '@/modules/project-workspace/WorkspaceTerminal';
import { formatPlatformBadge, isRemoteNodeId, KANBAN_PANEL_ID, LOCAL_NODE_ID, normalizeNodeId } from '@/shared/nodeRouting';
import type { CodeEditorFile, LLMProvider, Project, ProjectSession, WorkbenchNodeInfo } from '@/shared/types';
import {
  FridayPokemonLogo,
  PixelChatIcon,
  PixelCloseIcon,
  PixelKanbanIcon,
  PixelPokeBallBrandMark,
  PixelPokeBallIcon,
  PixelPokedexIcon,
  PixelQuotaIcon,
  PixelSearchIcon,
} from '@/shared/ui';

export type TerminalDockParams = {
  kind: 'terminal';
  project: Project;
  session: ProjectSession | null;
  newSessionTrigger: number;
  terminalId: string;
  nodeId?: string;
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

export type DockActions = {
  isMobile?: boolean;
  openKanban: () => void;
  openQuotaBoard?: () => void;
  openPokedexBoard?: () => void;
  openGroupChat: () => void;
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

/** Dockview content renderer for the single-page unified Workbench panel (Projects wall + Team wall). */
export function KanbanDockPanel({ api }: IDockviewPanelProps) {
  const { nodes } = useNodes();
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState('');

  const orderedNodes = useMemo(() => {
    const list = Array.isArray(nodes) ? [...nodes] : [];
    return list.sort((a, b) => {
      const aLocal = a.isLocal || normalizeNodeId(a.id) === LOCAL_NODE_ID;
      const bLocal = b.isLocal || normalizeNodeId(b.id) === LOCAL_NODE_ID;
      if (aLocal !== bLocal) return aLocal ? -1 : 1;
      return (a.displayName || a.id).localeCompare(b.displayName || b.id, 'zh-CN');
    });
  }, [nodes]);

  const handleToggleNodeFilter = (nodeId: string) => {
    setSelectedNodeIds((prev) =>
      prev.includes(nodeId) ? prev.filter((id) => id !== nodeId) : [...prev, nodeId],
    );
  };

  return (
    <div
      data-testid="workbench-dock-panel"
      className="flex h-full w-full flex-col overflow-hidden bg-background"
      onMouseDownCapture={() => {
        if (!api.isGroupActive) api.setActive();
      }}
    >
      {/* Unified top filter bar: node filter pills (MAC / LINUX / WIN) + unified search box */}
      <div
        data-testid="workbench-filter-bar"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-card/55 px-4 py-2"
      >
        <div
          role="group"
          aria-label="节点筛选"
          data-testid="workbench-node-filters"
          className="flex flex-wrap items-center gap-1"
        >
          {orderedNodes.length > 1 && (
            <button
              type="button"
              data-testid="workbench-node-filter-all"
              aria-pressed={selectedNodeIds.length === 0}
              onClick={() => setSelectedNodeIds([])}
              className={`inline-flex h-6 items-center rounded-md border px-2 text-[11px] font-medium transition-colors ${
                selectedNodeIds.length === 0
                  ? 'border-primary/50 bg-primary/15 text-foreground'
                  : 'border-border/70 bg-background/70 text-muted-foreground hover:border-foreground/30 hover:text-foreground'
              }`}
            >
              全部
            </button>
          )}
          {orderedNodes.map((node) => {
            const nid = normalizeNodeId(node.id);
            const isRemote = isRemoteNodeId(nid);
            const badge = formatPlatformBadge(node.platform, isRemote);
            const isSelected = selectedNodeIds.includes(nid);
            const label = node.displayName?.trim() || (isRemote ? nid : '本机');
            return (
              <button
                key={nid}
                type="button"
                data-testid={`workbench-node-filter-${nid}`}
                aria-pressed={isSelected}
                title={label}
                onClick={() => handleToggleNodeFilter(nid)}
                className={`inline-flex h-6 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors ${
                  isSelected
                    ? 'border-primary/50 bg-primary/15 text-foreground'
                    : 'border-border/70 bg-background/70 text-muted-foreground hover:border-foreground/30 hover:text-foreground'
                }`}
              >
                <PixelPokeBallIcon className="h-3 w-3 shrink-0" />
                <span className="font-pixel text-[9px] uppercase leading-none">{badge}</span>
                {orderedNodes.length > 1 && label && label !== badge && (
                  <span className="max-w-[96px] truncate text-[11px] font-normal opacity-80">{label}</span>
                )}
              </button>
            );
          })}
        </div>

        <div className="relative w-56 max-w-full sm:w-64">
          <PixelSearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/70" />
          <input
            type="text"
            aria-label="搜索项目或人员"
            data-testid="workbench-search-input"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="搜索项目或人员…"
            className="h-7 w-full rounded-md border border-border/70 bg-background/85 pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground/65 focus:border-primary/50 focus:outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              aria-label="清空搜索"
              data-testid="workbench-search-clear"
              onClick={() => setSearchQuery('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <PixelCloseIcon className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* Single unified vertical scroll container: Projects wall (top) + pixel divider + Team wall (bottom) */}
      <div
        data-testid="workbench-dock-scroll"
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <section data-testid="workbench-projects-board-section">
          <WorkspaceErrorBoundary showDetails>
            <KanbanBoard
              embedded
              externalSearchQuery={searchQuery}
              externalSelectedNodeIds={selectedNodeIds}
            />
          </WorkspaceErrorBoundary>
        </section>

        <div aria-hidden="true" className="friday-pixel-divider mx-4 my-2 shrink-0" />

        <section data-testid="workbench-team-board-section">
          <WorkspaceErrorBoundary showDetails>
            <TeamBoard
              embedded
              externalSearchQuery={searchQuery}
              externalSelectedNodeIds={selectedNodeIds}
            />
          </WorkspaceErrorBoundary>
        </section>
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

type IconDockTabProps = {
  api: IDockviewPanelHeaderProps['api'];
  fallbackTitle: string;
  closeAriaLabel: string;
  icon: ReactNode;
};

/** Shared custom Dockview tab header matching `DockviewDefaultTab` close icon, spacing, and middle-click close behavior. */
function IconDockTab({ api, fallbackTitle, closeAriaLabel, icon }: IconDockTabProps) {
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
    <div
      className="dv-default-tab"
      onPointerDown={handleTabPointerDown}
      onPointerUp={handleTabPointerUp}
      onPointerLeave={handleTabPointerLeave}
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
  );
}

/** Custom Dockview tab header for the Quota Board panel showing the pixel quota icon. */
export function QuotaBoardDockTab({ api }: IDockviewPanelHeaderProps) {
  return (
    <IconDockTab
      api={api}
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
      className="h-full w-full overflow-hidden bg-background"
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
export function PokedexBoardDockTab({ api }: IDockviewPanelHeaderProps) {
  return (
    <IconDockTab
      api={api}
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
      className="h-full w-full overflow-hidden bg-background"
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
      className="h-full w-full overflow-hidden bg-background"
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

/** Dockview content renderer for interactive Agent CLI and plain shell terminals. */
export function TerminalDockPanel({ api, params }: IDockviewPanelProps<TerminalDockParams>) {
  const { tasks: activeTasks, localFridayTask, activeNodeId, getNodeSnapshot } = useTasks();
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

  const [boundSession, setBoundSession] = useState<{ id: string; provider?: LLMProvider } | null>(() =>
    params.session?.id
      ? { id: params.session.id, provider: params.session.provider ?? params.initialProvider }
      : null,
  );
  const activeSessionId = params.session?.id ?? boundSession?.id ?? null;
  const activeSessionProvider = params.session?.provider ?? boundSession?.provider ?? params.initialProvider ?? null;

  const panelNodeId = normalizeNodeId(params.nodeId);
  const resolvedTaskId = (() => {
    const explicit = params.taskId?.trim();
    if (explicit) return explicit;
    if (params.isPlainShell || !activeSessionId) return null;
    if (panelNodeId === LOCAL_NODE_ID && localFridayTask?.sessions.some((s) => s.id === activeSessionId)) {
      return '_friday';
    }
    const snapshot = getNodeSnapshot?.(panelNodeId);
    const nodeTasks = snapshot && (snapshot.tasks.length > 0 || snapshot.workbenchRoot)
      ? snapshot.tasks
      : (!getNodeSnapshot || panelNodeId === normalizeNodeId(activeNodeId) ? activeTasks : []);
    return nodeTasks.find((task) => task.sessions.some((s) => s.id === activeSessionId))?.id ?? null;
  })();

  const handleSessionIdentified = useCallback(
    (sessionId: string, provider: string) => {
      const normalizedProvider =
        provider === 'agy' || provider === 'codex' || provider === 'claude' || provider === 'cursor'
          ? provider
          : undefined;
      setBoundSession((prev) =>
        prev?.id === sessionId && prev.provider === normalizedProvider
          ? prev
          : { id: sessionId, provider: normalizedProvider },
      );
      params.onSessionBound?.(api.id, sessionId, provider);
    },
    [api.id, params],
  );

  const localKillRef = useRef<(() => void) | null>(null);

  const handleRegisterKill = useCallback(
    (kill: () => void) => {
      localKillRef.current = kill;
      const disposeParent = params.onRegisterKill?.(api.id, kill);
      return () => {
        if (localKillRef.current === kill) {
          localKillRef.current = null;
        }
        disposeParent?.();
      };
    },
    [api.id, params],
  );

  const handleStopBackgroundProcess = useCallback(() => {
    const kill = localKillRef.current;
    localKillRef.current = null;
    kill?.();
    api.close();
  }, [api]);

  const handleOpenFile = useCallback(
    (target: TerminalFileLinkTarget) => {
      params.onOpenFile?.(target, params.project, params.nodeId);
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
      {resolvedTaskId && (
        <WorkspaceTaskContextBar
          taskId={resolvedTaskId}
          nodeId={panelNodeId}
          sessionId={activeSessionId}
          sessionProvider={activeSessionProvider}
          onStopProcess={!params.isPlainShell ? handleStopBackgroundProcess : undefined}
        />
      )}
      <div className="min-h-0 flex-1 overflow-hidden">
        <WorkspaceErrorBoundary showDetails>
          <WorkspaceTerminal
            project={params.project}
            session={params.session}
            isActive={isActive}
            newSessionTrigger={params.newSessionTrigger}
            initialTerminalId={params.terminalId}
            nodeId={params.nodeId}
            initialProvider={params.initialProvider}
            isPlainShell={params.isPlainShell}
            onSessionIdentified={handleSessionIdentified}
            onRegisterKill={handleRegisterKill}
            onOpenFile={handleOpenFile}
          />
        </WorkspaceErrorBoundary>
      </div>
    </div>
  );
}

/** Dockview content renderer for text, Markdown, image and media previews. */
export function FileDockPanel({ api, params }: IDockviewPanelProps<FileDockParams>) {
  // Bumps when the owning repository switches Git branches so clean open previews reload from disk.
  const [reloadVersion, setReloadVersion] = useState(0);
  const baseTitleRef = useRef(params.baseTitle || params.file.name);
  const isDirtyRef = useRef(false);

  useEffect(() => {
    baseTitleRef.current = params.baseTitle || params.file.name;
  }, [params.baseTitle, params.file.name]);

  useEffect(() => {
    const normalizedFilePath = (params.file.path || '').replace(/\\/g, '/').toLowerCase();
    const handleBranchChanged = (event: Event) => {
      if (isDirtyRef.current) return;
      const detail = (event as CustomEvent<{ rootPath?: string }>).detail;
      const root = (detail?.rootPath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (!root || !normalizedFilePath) return;
      if (normalizedFilePath === root || normalizedFilePath.startsWith(`${root}/`)) {
        setReloadVersion((version) => version + 1);
      }
    };
    window.addEventListener('workbench:git-branch-changed', handleBranchChanged);
    return () => window.removeEventListener('workbench:git-branch-changed', handleBranchChanged);
  }, [params.file.path]);

  const handleDirtyChange = useCallback(
    (dirty: boolean) => {
      isDirtyRef.current = dirty;
      api.setTitle(dirty ? `${baseTitleRef.current} ●` : baseTitleRef.current);
    },
    [api],
  );

  const handleClose = useCallback(() => {
    api.close();
  }, [api]);

  return (
    <div
      className="h-full w-full overflow-hidden bg-background"
      onMouseDownCapture={() => {
        if (!api.isGroupActive) api.setActive();
        params.onPanelFocus?.(api.id);
      }}
    >
      <WorkspaceErrorBoundary showDetails>
        <CodeEditor
          key={reloadVersion}
          file={params.file}
          projectPath={params.projectPath}
          isSidebar
          onDirtyChange={handleDirtyChange}
          onClose={handleClose}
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
]);

const NON_SPLITTABLE_SINGLETON_COMPONENTS = new Set<string>([
  'groupChat',
  'kanban',
  'quota-board',
  'pokedex-board',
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

const HOME_ENTRY_BUTTON_CLASS =
  'inline-flex min-w-[92px] items-center justify-center gap-2 rounded-[4px] border border-border/80 bg-card/75 px-4 py-2 text-xs font-medium text-foreground/90 backdrop-blur-[2px] transition-colors hover:border-foreground/35 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';

type HomeSpriteLane = {
  id: string;
  top: string;
  direction: 'left' | 'right';
  duration: string;
  delay: string;
  spriteClassName: string;
  pokemonIds: number[];
};

const HOME_SPRITE_LANES: HomeSpriteLane[] = [
  {
    id: 'lane-1',
    top: '5%',
    direction: 'left',
    duration: '74s',
    delay: '-12s',
    spriteClassName: 'h-20 w-20 sm:h-24 sm:w-24',
    pokemonIds: [25, 133, 1, 94, 151, 39, 149, 448, 37],
  },
  {
    id: 'lane-2',
    top: '28%',
    direction: 'right',
    duration: '88s',
    delay: '-28s',
    spriteClassName: 'h-20 w-20',
    pokemonIds: [4, 7, 143, 54, 197, 384, 493, 131, 282],
  },
  {
    id: 'lane-3',
    top: '56%',
    direction: 'left',
    duration: '68s',
    delay: '-41s',
    spriteClassName: 'h-24 w-24',
    pokemonIds: [6, 9, 483, 484, 132, 249, 302, 258, 722],
  },
  {
    id: 'lane-4',
    top: '78%',
    direction: 'right',
    duration: '92s',
    delay: '-19s',
    spriteClassName: 'h-20 w-20 sm:h-24 sm:w-24',
    pokemonIds: [487, 250, 359, 150, 393, 25, 133, 94, 149],
  },
];

const HOME_SPRITE_MASK_STYLE: CSSProperties = {
  maskImage: 'linear-gradient(90deg, transparent 0%, black 14%, black 86%, transparent 100%)',
  WebkitMaskImage: 'linear-gradient(90deg, transparent 0%, black 14%, black 86%, transparent 100%)',
};

const PIXELATED_IMG_STYLE: CSSProperties = {
  imageRendering: 'pixelated',
};

/** Default FRIDAY dark-silver pixel-art home canvas shown on fresh boot and when all dock tabs are closed. */
export function DockWatermark(_props: IWatermarkPanelProps) {
  const { openKanban, openGroupChat } = useContext(DockActionsContext);
  const { nodes } = useNodes();
  const statusLabel = formatHomeOnlineStatus(nodes);

  return (
    <div
      data-testid="friday-home-watermark"
      className="relative flex h-full w-full select-none flex-col items-center justify-center overflow-hidden bg-background px-6 py-8 text-center"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 text-foreground/[0.04] dark:text-foreground/[0.055]"
        style={{
          backgroundImage: 'radial-gradient(circle, currentColor 1px, transparent 1px)',
          backgroundSize: '12px 12px',
        }}
      />

      <div
        aria-hidden="true"
        data-testid="friday-home-sprite-backdrop"
        className="pointer-events-none absolute inset-0 select-none overflow-hidden opacity-15 saturate-[0.75] dark:opacity-20"
        style={HOME_SPRITE_MASK_STYLE}
      >
        {HOME_SPRITE_LANES.map((lane) => {
          const trackClass =
            lane.direction === 'left' ? 'friday-sprite-track-left' : 'friday-sprite-track-right';
          const trackStyle = {
            '--friday-drift-duration': lane.duration,
            animationDelay: lane.delay,
          } as CSSProperties;

          return (
            <div
              key={lane.id}
              data-testid={`friday-home-sprite-${lane.id}`}
              className="absolute inset-x-0 flex overflow-hidden"
              style={{ top: lane.top }}
            >
              <div className={`inline-flex w-max items-center ${trackClass}`} style={trackStyle}>
                {[0, 1].map((dupIndex) => (
                  <div
                    key={dupIndex}
                    className="flex shrink-0 items-center gap-20 pr-20 sm:gap-24 sm:pr-24"
                  >
                    {lane.pokemonIds.map((pokemonId, idx) => (
                      <img
                        key={`${lane.id}-${dupIndex}-${pokemonId}-${idx}`}
                        src={`/avatars/pokemon/${pokemonId}.png`}
                        alt=""
                        draggable={false}
                        loading="lazy"
                        decoding="async"
                        style={PIXELATED_IMG_STYLE}
                        className={`${lane.spriteClassName} shrink-0 object-contain`}
                      />
                    ))}
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>

      <div
        aria-hidden="true"
        className="pointer-events-none absolute left-1/2 top-1/2 h-[460px] w-[min(900px,96vw)] -translate-x-1/2 -translate-y-1/2"
        style={{
          background:
            'radial-gradient(ellipse at center, hsl(var(--background) / 0.9) 0%, hsl(var(--background) / 0.58) 48%, transparent 78%)',
        }}
      />

      <div className="relative z-10 flex flex-col items-center">
        <div className="flex items-center justify-center gap-5 sm:gap-7">
          <PixelPokeBallBrandMark
            variant="color"
            className="h-[76px] w-[76px] shrink-0 drop-shadow-[0_4px_0_rgba(7,9,14,0.85)] sm:h-[84px] sm:w-[84px]"
          />
          <FridayPokemonLogo className="h-auto w-[min(520px,76vw)] select-none drop-shadow-[0_6px_18px_rgba(7,9,14,0.36)]" />
        </div>

        <div
          data-testid="friday-home-status"
          className="mt-7 flex items-center justify-center gap-2 text-muted-foreground/80"
        >
          <span
            aria-hidden="true"
            className="inline-block h-1.5 w-1.5 shrink-0 bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.55)]"
          />
          <span className="font-pixel text-[10px] uppercase leading-none tracking-[0.14em]">
            {statusLabel}
          </span>
        </div>

        <div className="mt-8 flex flex-wrap items-center justify-center gap-2.5">
          <button
            type="button"
            data-testid="home-entry-chat"
            className={HOME_ENTRY_BUTTON_CLASS}
            onClick={openGroupChat}
          >
            <PixelChatIcon className="h-3.5 w-3.5 shrink-0 opacity-85" />
            <span>聊天</span>
          </button>
          <button
            type="button"
            data-testid="home-entry-workbench"
            className={HOME_ENTRY_BUTTON_CLASS}
            onClick={openKanban}
          >
            <PixelKanbanIcon className="h-3.5 w-3.5 shrink-0 opacity-85" />
            <span>工作台</span>
          </button>
        </div>

        <div
          data-testid="friday-home-shortcuts"
          className="mt-6 flex items-center justify-center gap-2 text-[11px] text-muted-foreground/55"
        >
          <span>
            <kbd className="font-mono text-[10px] text-muted-foreground/75">Ctrl + `</kbd> 新建终端
          </span>
          <span aria-hidden="true">·</span>
          <span>
            <kbd className="font-mono text-[10px] text-muted-foreground/75">⌘K</kbd> 快速跳转
          </span>
        </div>
      </div>
    </div>
  );
}
