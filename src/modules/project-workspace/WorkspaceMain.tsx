import React, { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import {
  DockviewReact,
  themeDracula,
  themeLight,
  type DockviewApi,
  type DockviewReadyEvent,
  type IDockviewPanel,
  type IDockviewPanelHeaderProps,
} from 'dockview-react';

import CompanionTerminalDockHost, {
  type CompanionDockMode,
  FRIDAY_OPEN_COMPANION_TERMINAL_EVENT,
} from '@/modules/project-workspace/CompanionTerminalDockHost';
import { useDockviewPanelManager } from '@/modules/project-workspace/hooks/useDockviewPanelManager';
import { useWorkspaceTerminalLaunch } from '@/modules/project-workspace/hooks/useWorkspaceTerminalLaunch';
import {
  buildDockTabContextMenuItems,
  DockActionsProvider,
  DockHeaderActions,
  DockWatermark,
  FileDockPanel,
  GroupChatDockPanel,
  KanbanDockPanel,
  PokedexBoardDockPanel,
  PokedexBoardDockTab,
  QuotaBoardDockPanel,
  QuotaBoardDockTab,
  TerminalDockPanel,
  WorkspaceDefaultDockTab,
} from '@/modules/project-workspace/WorkspaceDockPanels';
import {
  bufferPendingWorkbenchDetail,
  consumeActiveWorkbenchReturnTo,
  FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT,
  FRIDAY_WORKBENCH_DETAIL_RETURN_EVENT,
  isWorkbenchHostMounted,
  parseWorkbenchDetailNavEvent,
  setActiveWorkbenchReturnTo,
  type WorkbenchDetailReturnTarget,
} from '@/modules/project-workspace/workbenchDetailNav';
import '@/modules/project-workspace/workspaceDock.css';
import { useTheme } from '@/shared/context/ThemeContext';
import { ACTIVE_DOCK_PANEL_EVENT, parseActiveDockPanelEvent } from '@/shared/hooks/useActiveDockPanel';
import type {
  Project,
  ProjectSession,
  SettingsMainTab,
} from '@/shared/types';
import { AppContextMenu, useContextMenu } from '@/shared/ui';

const PRIMARY_DOCK_VIEW_COMPONENTS = new Set([
  'groupChat',
  'kanban',
  'quota-board',
  'pokedex-board',
]);
const WORKSPACE_TERMINAL_COUNT_EVENT = 'workbench:terminal-count';
const WORKSPACE_FOCUS_TERMINAL_EVENT = 'workbench:focus-existing-terminal';

function readDockPanelComponent(panel: IDockviewPanel | null | undefined): string | null {
  if (!panel) return null;
  const fromApi = (panel as { api?: { component?: string } }).api?.component;
  if (typeof fromApi === 'string' && fromApi.trim()) return fromApi.trim();
  const direct = (panel as { component?: string }).component;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  return null;
}

function isTerminalDockPanel(panel: IDockviewPanel | null | undefined): boolean {
  if (!panel) return false;
  if (readDockPanelComponent(panel) === 'terminal') return true;
  if (typeof panel.id === 'string' && panel.id.startsWith('terminal:')) return true;
  const params = (panel as { params?: { kind?: string } }).params;
  return params?.kind === 'terminal';
}

function shouldHideDockTabBar(
  groupsCount: number,
  activeComponent: string | null | undefined,
): boolean {
  if (groupsCount !== 1) return false;
  if (!activeComponent) return false;
  return PRIMARY_DOCK_VIEW_COMPONENTS.has(activeComponent);
}

function dispatchTerminalCount(count: number): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<{ count: number }>(WORKSPACE_TERMINAL_COUNT_EVENT, {
      detail: { count },
    }),
  );
}

type WorkspaceMainProps = {
  projects?: Project[];
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  isMobile: boolean;
  onMenuClick: () => void;
  isLoading: boolean;
  onShowSettings: (tab?: SettingsMainTab) => void;
  newSessionTrigger: number;
  sessionSelectTrigger?: number;
  onProjectSelect: (project: Project) => void;
  onDockSessionFocus?: (project: Project, session: ProjectSession) => void;
  onProjectsRefresh: () => void;
  onRenameSession: (sessionId: string, summary: string) => Promise<boolean>;
};

const DOCK_COMPONENTS = {
  kanban: KanbanDockPanel,
  'quota-board': QuotaBoardDockPanel,
  'pokedex-board': PokedexBoardDockPanel,
  groupChat: GroupChatDockPanel,
  terminal: TerminalDockPanel,
  file: FileDockPanel,
};

const DOCK_TAB_COMPONENTS = {
  'quota-board': QuotaBoardDockTab,
  'pokedex-board': PokedexBoardDockTab,
};

const EMPTY_PROJECTS: Project[] = [];

/** Rendered by ProjectMainRegion to provide a freely splittable dockview canvas of Kanban, terminals and file previews. */
function WorkspaceMain({
  projects = EMPTY_PROJECTS,
  selectedProject,
  selectedSession,
  isMobile,
  onShowSettings,
  newSessionTrigger,
  sessionSelectTrigger = 0,
  onDockSessionFocus,
}: WorkspaceMainProps) {
  const { isDarkMode } = useTheme();

  const manager = useDockviewPanelManager({
    projects,
    selectedProject,
    selectedSession,
    newSessionTrigger,
    sessionSelectTrigger,
    onDockSessionFocus,
  });

  const { openNewTerminal, handleDockReady } = useWorkspaceTerminalLaunch({
    manager,
    selectedProject,
    selectedSession,
    newSessionTrigger,
    sessionSelectTrigger,
    onShowSettings,
  });

  const {
    openKanban,
    openQuotaBoard,
    openPokedexBoard,
    openGroupChat,
  } = manager;

  const [hideTabBar, setHideTabBar] = useState(false);
  const [companionOpen, setCompanionOpen] = useState(false);
  const [companionDockMode, setCompanionDockMode] = useState<CompanionDockMode>('bottom');
  const [companionBottomPct, setCompanionBottomPct] = useState(42);
  const [companionRightPx, setCompanionRightPx] = useState(540);
  const chromeContainerRef = useRef<HTMLDivElement | null>(null);
  const chromeDockApiRef = useRef<DockviewApi | null>(null);
  const chromeDisposablesRef = useRef<Array<{ dispose?: () => void }>>([]);
  const lastTerminalCountRef = useRef<number>(-1);
  const lastFocusedTerminalPanelIdRef = useRef<string | null>(null);

  const syncDockChromeState = useCallback((overrideActiveComponent?: string | null) => {
    const api = chromeDockApiRef.current;
    if (!api) return;
    const panels = Array.isArray(api.panels) ? api.panels : [];
    const groupsCount = Array.isArray(api.groups) && api.groups.length > 0
      ? api.groups.length
      : panels.length > 0
        ? 1
        : 0;
    const activePanel = api.activePanel ?? null;
    const activeComponent = overrideActiveComponent ?? readDockPanelComponent(activePanel);
    if (activePanel && isTerminalDockPanel(activePanel)) {
      lastFocusedTerminalPanelIdRef.current = activePanel.id;
    }

    const terminalPanels = panels.filter((panel) => isTerminalDockPanel(panel));
    if (
      lastFocusedTerminalPanelIdRef.current
      && !terminalPanels.some((panel) => panel.id === lastFocusedTerminalPanelIdRef.current)
    ) {
      lastFocusedTerminalPanelIdRef.current = terminalPanels[terminalPanels.length - 1]?.id ?? null;
    }

    const nextHide = shouldHideDockTabBar(groupsCount, activeComponent);
    setHideTabBar((prev) => (prev === nextHide ? prev : nextHide));

    const nextTerminalCount = terminalPanels.length;
    if (lastTerminalCountRef.current !== nextTerminalCount) {
      lastTerminalCountRef.current = nextTerminalCount;
      dispatchTerminalCount(nextTerminalCount);
    }
  }, []);

  const bindChromeListeners = useCallback(
    (rawApi: DockviewApi) => {
      for (const disposable of chromeDisposablesRef.current) {
        disposable?.dispose?.();
      }
      chromeDisposablesRef.current = [];

      const subscribe = (disposable?: { dispose?: () => void }) => {
        if (disposable) {
          chromeDisposablesRef.current.push(disposable);
        }
      };

      const api = rawApi as DockviewApi & {
        onDidAddPanel?: (cb: () => void) => { dispose?: () => void };
        onDidRemovePanel?: (cb: () => void) => { dispose?: () => void };
        onDidAddGroup?: (cb: () => void) => { dispose?: () => void };
        onDidRemoveGroup?: (cb: () => void) => { dispose?: () => void };
        onDidLayoutChange?: (cb: () => void) => { dispose?: () => void };
      };

      subscribe(
        api.onDidActivePanelChange?.((activeEvent) => {
          const panel = activeEvent?.panel ?? null;
          if (panel && isTerminalDockPanel(panel)) {
            lastFocusedTerminalPanelIdRef.current = panel.id;
          }
          syncDockChromeState(readDockPanelComponent(panel));
        }),
      );
      subscribe(api.onDidAddPanel?.(() => syncDockChromeState()));
      subscribe(api.onDidRemovePanel?.(() => syncDockChromeState()));
      subscribe(api.onDidAddGroup?.(() => syncDockChromeState()));
      subscribe(api.onDidRemoveGroup?.(() => syncDockChromeState()));
      subscribe(api.onDidLayoutChange?.(() => syncDockChromeState()));

      syncDockChromeState();
    },
    [syncDockChromeState],
  );

  const handleWrappedDockReady = useCallback(
    (event: DockviewReadyEvent) => {
      chromeDockApiRef.current = event.api;
      handleDockReady(event);
      bindChromeListeners(event.api);
    },
    [bindChromeListeners, handleDockReady],
  );

  useEffect(() => {
    const handleActiveDockPanelEvent = (event: Event) => {
      const parsed = parseActiveDockPanelEvent(event);
      syncDockChromeState(parsed?.component ?? null);
    };
    const handleFocusExistingTerminal = () => {
      const api = chromeDockApiRef.current;
      if (!api) {
        openNewTerminal();
        return;
      }
      const panels = Array.isArray(api.panels) ? api.panels : [];
      const terminalPanels = panels.filter((panel) => isTerminalDockPanel(panel));
      if (terminalPanels.length === 0) {
        openNewTerminal();
        return;
      }
      const preferred =
        (lastFocusedTerminalPanelIdRef.current
          ? terminalPanels.find((panel) => panel.id === lastFocusedTerminalPanelIdRef.current)
          : undefined)
        ?? terminalPanels[terminalPanels.length - 1];
      preferred?.api?.setActive?.();
      syncDockChromeState('terminal');
    };
    const handleOpenWorkbenchDetail = (event: Event) => {
      const parsed = parseWorkbenchDetailNavEvent((event as CustomEvent<unknown>).detail);
      if (parsed?.__replayed) return;
      if (parsed) {
        setActiveWorkbenchReturnTo(parsed.returnTo ?? null);
        if (!isWorkbenchHostMounted()) {
          bufferPendingWorkbenchDetail(parsed);
        }
      }
      openKanban();
    };
    const handleWorkbenchDetailReturn = (event: Event) => {
      const explicit = (event as CustomEvent<{ returnTo?: WorkbenchDetailReturnTarget | null }>).detail?.returnTo;
      const stored = consumeActiveWorkbenchReturnTo();
      const target = explicit ?? stored;
      if (!target) return;
      if (target.panel === 'chat') {
        openGroupChat();
      } else if (target.panel === 'pokedex-board') {
        openPokedexBoard();
      } else if (target.panel === 'quota-board') {
        openQuotaBoard();
      }
    };
    window.addEventListener(ACTIVE_DOCK_PANEL_EVENT, handleActiveDockPanelEvent);
    window.addEventListener(WORKSPACE_FOCUS_TERMINAL_EVENT, handleFocusExistingTerminal);
    window.addEventListener(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, handleOpenWorkbenchDetail);
    window.addEventListener(FRIDAY_WORKBENCH_DETAIL_RETURN_EVENT, handleWorkbenchDetailReturn);
    return () => {
      window.removeEventListener(ACTIVE_DOCK_PANEL_EVENT, handleActiveDockPanelEvent);
      window.removeEventListener(WORKSPACE_FOCUS_TERMINAL_EVENT, handleFocusExistingTerminal);
      window.removeEventListener(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, handleOpenWorkbenchDetail);
      window.removeEventListener(FRIDAY_WORKBENCH_DETAIL_RETURN_EVENT, handleWorkbenchDetailReturn);
    };
  }, [openGroupChat, openKanban, openNewTerminal, openPokedexBoard, openQuotaBoard, syncDockChromeState]);

  // StrictMode-safe subscription lifecycle: dockview-react preserves its instance across React 18's
  // simulated unmount/remount without re-firing `onReady`, so Mount 2 re-attaches listeners to the
  // preserved `chromeDockApiRef.current` instead of nulling it out on simulated unmount.
  useEffect(() => {
    const api = chromeDockApiRef.current as (DockviewApi & { isDisposed?: boolean }) | null;
    if (api && !api.isDisposed && chromeDisposablesRef.current.length === 0) {
      bindChromeListeners(api);
    }
    return () => {
      for (const disposable of chromeDisposablesRef.current) {
        disposable?.dispose?.();
      }
      chromeDisposablesRef.current = [];
      const currentApi = chromeDockApiRef.current as (DockviewApi & { isDisposed?: boolean }) | null;
      const isReallyUnmounted =
        Boolean(currentApi?.isDisposed)
        || (chromeContainerRef.current !== null && !chromeContainerRef.current.isConnected);
      if (isReallyUnmounted) {
        chromeDockApiRef.current = null;
        if (lastTerminalCountRef.current > 0) {
          lastTerminalCountRef.current = 0;
          dispatchTerminalCount(0);
        }
      }
    };
  }, [bindChromeListeners]);

  const tabContextMenu = useContextMenu<{
    api: IDockviewPanelHeaderProps['api'];
    containerApi: IDockviewPanelHeaderProps['containerApi'];
  }>();
  const openTabMenu = tabContextMenu.open;
  const openTabContextMenu = useCallback(
    (
      event: ReactMouseEvent<HTMLElement>,
      api: IDockviewPanelHeaderProps['api'],
      containerApi: IDockviewPanelHeaderProps['containerApi'],
    ) => {
      openTabMenu(event, { api, containerApi });
    },
    [openTabMenu],
  );

  const tabContextMenuItems = useMemo(
    () =>
      tabContextMenu.state
        ? buildDockTabContextMenuItems(tabContextMenu.state.data.api, tabContextMenu.state.data.containerApi)
        : [],
    [tabContextMenu.state],
  );

  const dockActions = useMemo(
    () => ({
      isMobile,
      openKanban,
      openQuotaBoard,
      openPokedexBoard,
      openGroupChat,
      openTabContextMenu,
      openNewTerminal,
    }),
    [isMobile, openGroupChat, openKanban, openNewTerminal, openPokedexBoard, openQuotaBoard, openTabContextMenu],
  );

  const isSideDocked = companionOpen && companionDockMode === 'right';
  const openCompanionPlainShell = useCallback(() => {
    window.dispatchEvent(
      new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
        detail: { isPlainShell: true, focus: true },
      }),
    );
  }, []);

  return (
    <div
      data-testid="workspace-main-layout"
      data-companion-dock={companionOpen ? companionDockMode : 'closed'}
      className={`relative flex h-full w-full overflow-hidden bg-[var(--surface-chat)] ${
        isSideDocked ? 'flex-row' : 'flex-col'
      }`}
    >
      <div
        ref={chromeContainerRef}
        data-testid="workspace-dockview-container"
        data-mobile={isMobile ? 'true' : 'false'}
        data-tabs-hidden={hideTabBar ? 'true' : 'false'}
        className={`workspace-dockview min-h-0 min-w-0 flex-1 overflow-hidden ${
          hideTabBar ? 'workspace-dockview--tabs-hidden' : ''
        }`}
      >
        <DockActionsProvider value={{ ...dockActions, openNewTerminal: openCompanionPlainShell }}>
          <DockviewReact
            theme={isDarkMode ? themeDracula : themeLight}
            components={DOCK_COMPONENTS}
            tabComponents={DOCK_TAB_COMPONENTS}
            defaultTabComponent={WorkspaceDefaultDockTab}
            rightHeaderActionsComponent={DockHeaderActions}
            watermarkComponent={DockWatermark}
            onReady={handleWrappedDockReady}
          />
        </DockActionsProvider>
        <AppContextMenu
          anchor={tabContextMenu.state?.anchor ?? null}
          items={tabContextMenuItems}
          onClose={tabContextMenu.close}
          ariaLabel="工作区标签菜单"
          testId="workspace-tab-context-menu"
        />
      </div>

      {!isMobile && (
        <CompanionTerminalDockHost
          projects={projects}
          selectedProject={selectedProject}
          open={companionOpen}
          dockMode={companionDockMode}
          bottomHeightPct={companionBottomPct}
          rightWidthPx={companionRightPx}
          onOpenChange={setCompanionOpen}
          onDockModeChange={setCompanionDockMode}
          onBottomHeightPctChange={setCompanionBottomPct}
          onRightWidthPxChange={setCompanionRightPx}
          onOpenFile={manager.handleOpenTerminalFile}
        />
      )}
    </div>
  );
}

export default React.memo(WorkspaceMain);
