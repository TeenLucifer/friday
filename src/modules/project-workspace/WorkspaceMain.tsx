import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  DockviewReact,
  themeDracula,
  themeLight,
  type DockviewApi,
  type DockviewReadyEvent,
  type IDockviewPanel,
  type IDockviewPanelHeaderProps,
  type IWatermarkPanelProps,
} from 'dockview-react';

import { useGroupChatOptional } from '@/modules/group-chat';
import CompanionTerminalDockHost, {
  type CompanionDockMode,
  FRIDAY_FOCUS_COMPANION_TERMINAL_EVENT,
  FRIDAY_OPEN_COMPANION_TERMINAL_EVENT,
} from '@/modules/project-workspace/CompanionTerminalDockHost';
import {
  FRIDAY_OPEN_FILE_IN_WORKSPACE_EVENT,
  FRIDAY_OPEN_FILES_WORKSPACE_EVENT,
} from '@/modules/project-workspace/filesWorkspaceNav';
import { useDockviewPanelManager } from '@/modules/project-workspace/hooks/useDockviewPanelManager';
import { useWorkspaceTerminalLaunch } from '@/modules/project-workspace/hooks/useWorkspaceTerminalLaunch';
import {
  buildDockTabContextMenuItems,
  DockActionsProvider,
  DockHeaderActions,
  FileDockPanel,
  FilesWorkspaceDockPanel,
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
  FRIDAY_RETURN_HOME_EVENT,
  LakesideHomeActionsProvider,
  LakesideHomeStage,
} from '@/modules/project-workspace/home';
import {
  bufferPendingWorkbenchDetail,
  consumeActiveWorkbenchReturnTo,
  FRIDAY_CHAT_RESTORE_COMPOSER_FOCUS_EVENT,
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
  'files',
  'quota-board',
  'pokedex-board',
]);
const WORKSPACE_FOCUS_TERMINAL_EVENT = 'workbench:focus-existing-terminal';
const FRIDAY_QUOTE_TO_CHAT_EVENT = 'friday:quote-to-chat';

function readDockPanelComponent(panel: IDockviewPanel | null | undefined): string | null {
  if (!panel) return null;
  const fromApi = (panel as { api?: { component?: string } }).api?.component;
  if (typeof fromApi === 'string' && fromApi.trim()) return fromApi.trim();
  const direct = (panel as { component?: string }).component;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  return null;
}

function shouldHideDockTabBar(
  groupsCount: number,
  activeComponent: string | null | undefined,
): boolean {
  if (groupsCount !== 1) return false;
  if (!activeComponent) return false;
  return PRIMARY_DOCK_VIEW_COMPONENTS.has(activeComponent);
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
  files: FilesWorkspaceDockPanel,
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
  const groupChat = useGroupChatOptional();
  const groupChatRef = useRef(groupChat);
  groupChatRef.current = groupChat;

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
    openFilesWorkspace,
  } = manager;

  const [hideTabBar, setHideTabBar] = useState(false);
  const [isHomeOverlayOpen, setIsHomeOverlayOpen] = useState(false);
  const isHomeOverlayOpenRef = useRef(false);
  isHomeOverlayOpenRef.current = isHomeOverlayOpen;
  const [companionOpen, setCompanionOpen] = useState(false);
  const [companionDockMode, setCompanionDockMode] = useState<CompanionDockMode>('bottom');
  const [companionBottomPct, setCompanionBottomPct] = useState(42);
  const [companionRightPx, setCompanionRightPx] = useState(540);
  const chromeContainerRef = useRef<HTMLDivElement | null>(null);
  const dockSubtreeRef = useRef<HTMLDivElement | null>(null);
  const homeOverlayRef = useRef<HTMLDivElement | null>(null);
  const restoreFocusTargetRef = useRef<HTMLElement | null>(null);
  const shouldRestoreFocusOnCloseRef = useRef(false);
  const chromeDockApiRef = useRef<DockviewApi | null>(null);
  const lastSyncedDockSizeRef = useRef<{ width: number; height: number } | null>(null);
  const chromeDisposablesRef = useRef<Array<{ dispose?: () => void }>>([]);
  const activeComponentRef = useRef<string | null>(null);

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
    activeComponentRef.current = activeComponent;

    const nextHide = shouldHideDockTabBar(groupsCount, activeComponent);
    setHideTabBar((prev) => (prev === nextHide ? prev : nextHide));
  }, []);

  /**
   * FRIDAY v3.4.5 (#5): Synchronously layout Dockview inside ResizeObserver (with `disableAutoResizing`
   * on `<DockviewReact>`) so sidebar toggle / ⌘B / drag-resize / companion dock transitions NEVER lag
   * a frame behind flex layout (0 misaligned frames, zero stale rAF writebacks).
   */
  const syncDockLayoutNow = useCallback((explicitWidth?: number, explicitHeight?: number) => {
    const api = chromeDockApiRef.current as (DockviewApi & { isDisposed?: boolean }) | null;
    const container = dockSubtreeRef.current;
    if (!api || api.isDisposed || !container || typeof api.layout !== 'function') return;
    const width = Math.round(explicitWidth ?? container.clientWidth);
    const height = Math.round(explicitHeight ?? container.clientHeight);
    if (width <= 0 || height <= 0) return;
    const prev = lastSyncedDockSizeRef.current;
    if (prev && prev.width === width && prev.height === height) return;
    lastSyncedDockSizeRef.current = { width, height };
    api.layout(width, height);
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
          if (panel) {
            setIsHomeOverlayOpen(false);
          }
          syncDockChromeState(readDockPanelComponent(panel));
        }),
      );
      subscribe(
        api.onDidAddPanel?.(() => {
          setIsHomeOverlayOpen(false);
          syncDockChromeState();
        }),
      );
      subscribe(
        api.onDidRemovePanel?.(() => {
          const remaining = Array.isArray(api.panels) ? api.panels.length : 0;
          if (remaining === 0) {
            setIsHomeOverlayOpen(false);
          }
          syncDockChromeState();
        }),
      );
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
      lastSyncedDockSizeRef.current = null;
      handleDockReady(event);
      bindChromeListeners(event.api);
      syncDockLayoutNow();
    },
    [bindChromeListeners, handleDockReady, syncDockLayoutNow],
  );

  // Observe the Dockview outer wrapper and synchronously invoke `api.layout(w, h)` on non-zero size changes.
  useEffect(() => {
    const container = dockSubtreeRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      const rect = entry?.contentRect;
      const width = rect && rect.width > 0 ? rect.width : container.clientWidth;
      const height = rect && rect.height > 0 ? rect.height : container.clientHeight;
      syncDockLayoutNow(width, height);
    });
    observer.observe(container);
    syncDockLayoutNow();
    return () => {
      observer.disconnect();
    };
  }, [syncDockLayoutNow]);

  // Keep Dockview synchronously sized whenever the companion drawer opens, closes, changes side, or resizes.
  useLayoutEffect(() => {
    syncDockLayoutNow();
  }, [companionBottomPct, companionDockMode, companionOpen, companionRightPx, syncDockLayoutNow]);

  const dismissHomeOverlay = useCallback((restoreFocus = false) => {
    shouldRestoreFocusOnCloseRef.current = restoreFocus;
    setIsHomeOverlayOpen(false);
    const api = chromeDockApiRef.current;
    const activePanel = api?.activePanel ?? api?.panels?.[0] ?? null;
    const component = readDockPanelComponent(activePanel);
    if (activePanel && component) {
      const params = (activePanel.params ?? {}) as {
        nodeId?: string;
        session?: { id?: string | null } | null;
      };
      window.dispatchEvent(
        new CustomEvent(ACTIVE_DOCK_PANEL_EVENT, {
          detail: {
            component,
            panelId: activePanel.id ?? null,
            sessionId: params.session?.id ?? null,
            nodeId: params.nodeId ?? null,
          },
        }),
      );
      syncDockChromeState(component);
    }
  }, [syncDockChromeState]);

  // Track the last focused element inside the Dockview subtree so returning from Home via Esc
  // restores focus cleanly back to the user's live editor/terminal.
  useEffect(() => {
    const dockEl = dockSubtreeRef.current;
    if (!dockEl) return undefined;
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (isHomeOverlayOpenRef.current) {
        // Guard against delayed focus return (e.g. CommandPalette Dialog unmount restoring focus to underlying chat editor).
        target.blur();
        const primaryHomeBtn = homeOverlayRef.current?.querySelector<HTMLElement>(
          '[data-home-menu-row="primary"]',
        );
        primaryHomeBtn?.focus();
        return;
      }
      restoreFocusTargetRef.current = target;
    };
    dockEl.addEventListener('focusin', onFocusIn, true);
    return () => dockEl.removeEventListener('focusin', onFocusIn, true);
  }, []);

  // Synchronously toggle `inert` on the underlying Dockview subtree before any sibling Dialog
  // unmount useEffect can return focus to a covered editor or terminal.
  useLayoutEffect(() => {
    const dockEl = dockSubtreeRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (!dockEl) return;
    if (isHomeOverlayOpen) {
      if (
        document.activeElement instanceof HTMLElement
        && dockEl.contains(document.activeElement)
      ) {
        restoreFocusTargetRef.current = document.activeElement;
        document.activeElement.blur();
      }
      dockEl.inert = true;
      dockEl.setAttribute('inert', '');
      const focusHome = () => {
        const active = document.activeElement;
        if (active instanceof HTMLElement && dockEl.contains(active)) {
          active.blur();
        }
        const primaryHomeBtn = homeOverlayRef.current?.querySelector<HTMLElement>(
          '[data-home-menu-row="primary"]',
        );
        primaryHomeBtn?.focus();
      };
      focusHome();
      const rafId = window.requestAnimationFrame(focusHome);
      return () => window.cancelAnimationFrame(rafId);
    }

    dockEl.inert = false;
    dockEl.removeAttribute('inert');
    if (shouldRestoreFocusOnCloseRef.current) {
      shouldRestoreFocusOnCloseRef.current = false;
      const target = restoreFocusTargetRef.current;
      if (target && target.isConnected && dockEl.contains(target)) {
        target.focus();
      }
    }
    return undefined;
  }, [isHomeOverlayOpen]);

  useEffect(() => {
    const handleActiveDockPanelEvent = (event: Event) => {
      const parsed = parseActiveDockPanelEvent(event);
      if (parsed?.component && parsed.component !== 'home') {
        setIsHomeOverlayOpen(false);
      }
      syncDockChromeState(parsed?.component ?? null);
    };
    const handleQuoteToChat = () => {
      // Bring Group Chat forward when quoting from a non-chat view unless chat is already visible in a split pane.
      const api = chromeDockApiRef.current;
      const panels = Array.isArray(api?.panels) ? api.panels : [];
      const chatPanel = panels.find((panel) => readDockPanelComponent(panel) === 'groupChat');
      const chatPanelVisible = Boolean(
        chatPanel
        && !isHomeOverlayOpenRef.current
        && ((chatPanel.api as { isVisible?: boolean })?.isVisible === true
          || activeComponentRef.current === 'groupChat'),
      );
      if (!chatPanelVisible) {
        setIsHomeOverlayOpen(false);
        openGroupChat();
      }
    };
    const handleFocusExistingTerminal = () => {
      setIsHomeOverlayOpen(false);
      window.dispatchEvent(new CustomEvent(FRIDAY_FOCUS_COMPANION_TERMINAL_EVENT));
    };
    const handleOpenWorkbenchDetail = (event: Event) => {
      setIsHomeOverlayOpen(false);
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
      setIsHomeOverlayOpen(false);
      const explicit = (event as CustomEvent<{ returnTo?: WorkbenchDetailReturnTarget | null }>).detail?.returnTo;
      const stored = consumeActiveWorkbenchReturnTo();
      const target = explicit ?? stored;
      if (!target) return;
      if (target.panel === 'chat') {
        const restoreComposerFocus =
          target.restoreComposerFocus
          ?? (stored
            && stored.panel === 'chat'
            && (!target.channelId || !stored.channelId || stored.channelId === target.channelId)
            ? stored.restoreComposerFocus ?? null
            : null);
        if (target.channelId) {
          groupChatRef.current?.selectChannel?.(target.channelId);
        }
        openGroupChat();
        if (target.channelId && target.msgUid) {
          void groupChatRef.current?.jumpToMessageAround?.(target.channelId, target.msgUid);
        } else if (restoreComposerFocus) {
          window.dispatchEvent(
            new CustomEvent(FRIDAY_CHAT_RESTORE_COMPOSER_FOCUS_EVENT, {
              detail: restoreComposerFocus,
            }),
          );
        }
      } else if (target.panel === 'pokedex-board') {
        openPokedexBoard();
      } else if (target.panel === 'quota-board') {
        openQuotaBoard();
      }
    };
    const handleOpenCompanionTerminal = () => {
      setIsHomeOverlayOpen(false);
    };
    const handleOpenFilesWorkspace = () => {
      setIsHomeOverlayOpen(false);
      openFilesWorkspace?.();
    };
    const handleOpenFileInWorkspace = () => {
      setIsHomeOverlayOpen(false);
    };
    const handleReturnHome = () => {
      // Non-destructive return home: NEVER close live Dockview panels (preserves active terminals & unsaved code editor drafts).
      const api = chromeDockApiRef.current;
      const hasOpenPanels = Boolean(api && Array.isArray(api.panels) && api.panels.length > 0);
      if (hasOpenPanels) {
        setIsHomeOverlayOpen(true);
      }
      window.dispatchEvent(
        new CustomEvent(ACTIVE_DOCK_PANEL_EVENT, {
          detail: { component: 'home', panelId: null, sessionId: null, nodeId: null },
        }),
      );
      syncDockChromeState('home');
    };
    window.addEventListener(ACTIVE_DOCK_PANEL_EVENT, handleActiveDockPanelEvent);
    window.addEventListener(FRIDAY_QUOTE_TO_CHAT_EVENT, handleQuoteToChat);
    window.addEventListener(WORKSPACE_FOCUS_TERMINAL_EVENT, handleFocusExistingTerminal);
    window.addEventListener(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, handleOpenWorkbenchDetail);
    window.addEventListener(FRIDAY_WORKBENCH_DETAIL_RETURN_EVENT, handleWorkbenchDetailReturn);
    window.addEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, handleOpenCompanionTerminal);
    window.addEventListener(FRIDAY_OPEN_FILES_WORKSPACE_EVENT, handleOpenFilesWorkspace);
    window.addEventListener(FRIDAY_OPEN_FILE_IN_WORKSPACE_EVENT, handleOpenFileInWorkspace);
    window.addEventListener(FRIDAY_RETURN_HOME_EVENT, handleReturnHome);
    return () => {
      window.removeEventListener(ACTIVE_DOCK_PANEL_EVENT, handleActiveDockPanelEvent);
      window.removeEventListener(FRIDAY_QUOTE_TO_CHAT_EVENT, handleQuoteToChat);
      window.removeEventListener(WORKSPACE_FOCUS_TERMINAL_EVENT, handleFocusExistingTerminal);
      window.removeEventListener(FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT, handleOpenWorkbenchDetail);
      window.removeEventListener(FRIDAY_WORKBENCH_DETAIL_RETURN_EVENT, handleWorkbenchDetailReturn);
      window.removeEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, handleOpenCompanionTerminal);
      window.removeEventListener(FRIDAY_OPEN_FILES_WORKSPACE_EVENT, handleOpenFilesWorkspace);
      window.removeEventListener(FRIDAY_OPEN_FILE_IN_WORKSPACE_EVENT, handleOpenFileInWorkspace);
      window.removeEventListener(FRIDAY_RETURN_HOME_EVENT, handleReturnHome);
    };
  }, [
    openFilesWorkspace,
    openGroupChat,
    openKanban,
    openPokedexBoard,
    openQuotaBoard,
    syncDockChromeState,
  ]);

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
        lastSyncedDockSizeRef.current = null;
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

  const lakesideHomeActions = useMemo(
    () => ({
      openKanban: () => {
        setIsHomeOverlayOpen(false);
        openKanban();
      },
      openGroupChat: () => {
        setIsHomeOverlayOpen(false);
        openGroupChat();
      },
      hasBackgroundPanels: isHomeOverlayOpen,
      onDismissHomeOverlay: () => dismissHomeOverlay(true),
    }),
    [dismissHomeOverlay, isHomeOverlayOpen, openGroupChat, openKanban],
  );

  const isSideDocked = companionOpen && companionDockMode === 'right';
  const openCompanionPlainShell = useCallback(() => {
    window.dispatchEvent(
      new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
        detail: { isPlainShell: true, focus: true },
      }),
    );
  }, []);

  const handleCompanionTabFocus = useCallback(
    (taskId: string, nodeId: string) => {
      if (manager.setFocusedTask) {
        manager.setFocusedTask(taskId, nodeId);
      } else {
        manager.setSelectedTaskId(taskId);
      }
    },
    [manager],
  );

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
        data-home-overlay={isHomeOverlayOpen ? 'true' : 'false'}
        className={`workspace-dockview relative min-h-0 min-w-0 flex-1 overflow-hidden ${
          hideTabBar ? 'workspace-dockview--tabs-hidden' : ''
        }`}
      >
        <DockActionsProvider value={{ ...dockActions, openNewTerminal: openCompanionPlainShell }}>
          <LakesideHomeActionsProvider value={lakesideHomeActions}>
            <div
              ref={dockSubtreeRef}
              data-testid="workspace-dockview-subtree"
              aria-hidden={isHomeOverlayOpen || undefined}
              className="h-full w-full"
            >
              <DockviewReact
                disableAutoResizing
                theme={isDarkMode ? themeDracula : themeLight}
                components={DOCK_COMPONENTS}
                tabComponents={DOCK_TAB_COMPONENTS}
                defaultTabComponent={WorkspaceDefaultDockTab}
                rightHeaderActionsComponent={DockHeaderActions}
                watermarkComponent={LakesideHomeStage}
                onReady={handleWrappedDockReady}
              />
            </div>
            {isHomeOverlayOpen && (
              <div
                ref={homeOverlayRef}
                data-testid="workspace-home-overlay"
                className="absolute inset-0 z-30 bg-[var(--surface-chat)]"
              >
                <LakesideHomeStage
                  containerApi={(chromeDockApiRef.current ?? {}) as IWatermarkPanelProps['containerApi']}
                />
              </div>
            )}
          </LakesideHomeActionsProvider>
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
          resolveNodeProject={manager.resolveWorkbenchProject}
          open={companionOpen}
          dockMode={companionDockMode}
          bottomHeightPct={companionBottomPct}
          rightWidthPx={companionRightPx}
          onOpenChange={setCompanionOpen}
          onDockModeChange={setCompanionDockMode}
          onBottomHeightPctChange={setCompanionBottomPct}
          onRightWidthPxChange={setCompanionRightPx}
          onOpenFile={manager.handleOpenTerminalFile}
          onTabFocus={handleCompanionTabFocus}
        />
      )}
    </div>
  );
}

export default React.memo(WorkspaceMain);
