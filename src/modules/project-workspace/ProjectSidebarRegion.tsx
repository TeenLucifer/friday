import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  TouchEvent as ReactTouchEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { useGroupChatOptional } from '@/modules/group-chat';
import { useProjectSidebarState } from '@/modules/project-workspace/context/ProjectsStateContext';
import {
  normalizeSidebarMode,
  resolveSidebarSyncForDockPanel,
  Sidebar,
  SidebarActivityRail,
  type SidebarMode,
} from '@/modules/sidebar';
import { useTasks } from '@/modules/tasks';
import { useThemeOptional } from '@/shared/context/ThemeContext';
import { useSetUiPreference, useUiPreferences } from '@/shared/context/UiPreferencesContext';
import {
  readUserPreference,
  subscribeToUserPreferences,
  writeUserPreference,
} from '@/shared/userSettings';
import {
  ACTIVE_DOCK_PANEL_EVENT,
  getLastKnownActiveDockPanel,
  parseActiveDockPanelEvent,
  type ActiveDockPanelState,
} from '@/shared/hooks/useActiveDockPanel';
import {
  SIDEBAR_WIDTH_KEYBOARD_STEP,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  useSidebarWidth,
} from '@/shared/hooks/useSidebarWidth';
import type { ProjectWorkspaceShellProps } from '@/shared/types';

const DESKTOP_DRAWER_DEFAULT_WIDTH = 236;

function isHomeDockPanel(component: string | null | undefined): boolean {
  return !component || component === 'home';
}

function hasHomeDeepLinkOpenParam(): boolean {
  if (typeof window === 'undefined') return false;
  const params = new URLSearchParams(window.location.search);
  return params.get('openGroup') === '1' || Boolean(params.get('channelId')?.trim());
}

function resolveCurrentDarkMode(): boolean {
  const saved = readUserPreference<string | null>('theme', null);
  if (saved === 'dark') return true;
  if (saved === 'light') return false;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  return false;
}

function useSidebarThemeState() {
  const themeContext = useThemeOptional();
  const [fallbackDarkMode, setFallbackDarkMode] = useState<boolean>(resolveCurrentDarkMode);
  const fallbackDarkModeRef = useRef(fallbackDarkMode);

  useEffect(() => {
    fallbackDarkModeRef.current = fallbackDarkMode;
  }, [fallbackDarkMode]);

  useEffect(() => {
    if (themeContext) return undefined;
    return subscribeToUserPreferences(() => {
      const next = resolveCurrentDarkMode();
      fallbackDarkModeRef.current = next;
      setFallbackDarkMode(next);
    });
  }, [themeContext]);

  const toggleFallbackDarkMode = useCallback(() => {
    const next = !fallbackDarkModeRef.current;
    fallbackDarkModeRef.current = next;
    setFallbackDarkMode(next);
    writeUserPreference('theme', next ? 'dark' : 'light');
  }, []);

  if (themeContext) {
    return {
      isDarkMode: themeContext.isDarkMode,
      toggleDarkMode: themeContext.toggleDarkMode,
    };
  }

  return {
    isDarkMode: fallbackDarkMode,
    toggleDarkMode: toggleFallbackDarkMode,
  };
}

/** Rendered by ProjectWorkspaceShell to host the permanent 44px Activity Rail + collapsible drawer on desktop, and a slide-over drawer on mobile. */
function ProjectSidebarRegion({
  isMobile,
}: Pick<ProjectWorkspaceShellProps, 'isMobile'>) {
  const { t } = useTranslation('common');
  const { sidebarOpen, setSidebarOpen, sidebarSharedProps, openSettings } = useProjectSidebarState();
  const { activeRepoDrawer, openRepoDrawer, workspaceActions } = useTasks();
  const { isDarkMode, toggleDarkMode } = useSidebarThemeState();
  const groupChat = useGroupChatOptional();
  const {
    width: sidebarWidth,
    setWidth: setSidebarWidth,
    resetWidth: resetSidebarWidth,
  } = useSidebarWidth('sidebar-drawer-width', DESKTOP_DRAWER_DEFAULT_WIDTH);
  const { width: sessionPanelWidth, setWidth: setSessionPanelWidth } = useSidebarWidth('session-panel-width');
  // Desktop combines a permanent 44px Activity Rail with a collapsible drawer (0px when collapsed).
  const { sidebarVisible } = useUiPreferences();
  const setPreference = useSetUiPreference();
  const isSidebarResizable = !isMobile && sidebarVisible;

  // Shared desktop Activity Rail + drawer state.
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>('tasks');
  const [searchExpanded, setSearchExpanded] = useState(false);
  const [activeDockPanelState, setActiveDockPanelState] = useState<ActiveDockPanelState | null>(
    () => getLastKnownActiveDockPanel(),
  );
  const activeDockPanel = activeDockPanelState?.component ?? null;
  const prevActiveDockPanelRef = useRef<string | null>(activeDockPanel);
  const prevGroupChatOpenRef = useRef(Boolean(groupChat?.isOpen));
  const hasUserInteractedWithSidebarRef = useRef(false);

  // Drag origin; null while no resize is in progress.
  const resizeOriginRef = useRef<{ pointerX: number; width: number } | null>(null);
  const resizeFrameRef = useRef<number | null>(null);
  const pendingWidthRef = useRef<number>(sidebarWidth);

  const effectiveMode: SidebarMode = !groupChat && sidebarMode === 'chat' ? 'tasks' : sidebarMode;

  // On pure Home entry (no active Dockview panel or `'home'`, not a `?openGroup=1`/`?channelId=` deep link,
  // and no explicit user toggle yet), keep the desktop drawer collapsed even if historical preferences stored `true`.
  useEffect(() => {
    if (isMobile) return;
    if (hasUserInteractedWithSidebarRef.current) return;
    if (!isHomeDockPanel(activeDockPanel) || groupChat?.isOpen || hasHomeDeepLinkOpenParam()) return;
    if (sidebarVisible) {
      setPreference('sidebarVisible', false);
    }
  }, [activeDockPanel, groupChat?.isOpen, isMobile, setPreference, sidebarVisible]);

  // Sync active Dockview panel state (desktop + mobile) and desktop Activity Rail / drawer mode with Dockview tab switches.
  useEffect(() => {
    const handleActiveDockPanel = (event: Event) => {
      const parsed = parseActiveDockPanelEvent(event);
      if (!parsed) return;
      const previousComponent = prevActiveDockPanelRef.current;
      prevActiveDockPanelRef.current = parsed.component;
      setActiveDockPanelState(parsed);
      if (isMobile) return;

      // Returning from any business panel back to pure Home (all tabs closed):
      // auto-collapse the left drawer on this edge transition and reset the interaction latch
      // so the next Home entry button click expands the drawer cleanly, while never force-closing
      // a drawer the user manually opened while already on Home.
      if (parsed.component === 'home') {
        if (!isHomeDockPanel(previousComponent)) {
          openRepoDrawer(null);
          hasUserInteractedWithSidebarRef.current = false;
          setPreference('sidebarVisible', false);
        }
        return;
      }

      const sync = resolveSidebarSyncForDockPanel(parsed.component, Boolean(groupChat));
      if (!sync) return;
      if (sync.closeRepoDrawer) {
        openRepoDrawer(null);
      }
      setSidebarMode(sync.mode);
      if (!hasUserInteractedWithSidebarRef.current) {
        hasUserInteractedWithSidebarRef.current = true;
        setPreference('sidebarVisible', true);
      }
    };
    window.addEventListener(ACTIVE_DOCK_PANEL_EVENT, handleActiveDockPanel);
    return () => window.removeEventListener(ACTIVE_DOCK_PANEL_EVENT, handleActiveDockPanel);
  }, [groupChat, isMobile, openRepoDrawer, setPreference]);

  // Switch desktop drawer mode to Chat when GroupChat opens programmatically (e.g. Toast, Home button, or deep link).
  useEffect(() => {
    if (isMobile) return;
    const isNowOpen = Boolean(groupChat?.isOpen);
    if (isNowOpen && !prevGroupChatOpenRef.current) {
      openRepoDrawer(null);
      setSidebarMode('chat');
      if (!hasUserInteractedWithSidebarRef.current) {
        hasUserInteractedWithSidebarRef.current = true;
        setPreference('sidebarVisible', true);
      }
    }
    prevGroupChatOpenRef.current = isNowOpen;
  }, [groupChat?.isOpen, isMobile, openRepoDrawer, setPreference]);

  const handleBackdropClick = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setSidebarOpen(false);
  }, [setSidebarOpen]);

  const handleBackdropTouch = useCallback((event: ReactTouchEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setSidebarOpen(false);
  }, [setSidebarOpen]);

  // Sidebar resizing (desktop only). Pointer capture keeps the drag alive when
  // the cursor leaves the 4px handle, and the width is only written to storage
  // once the pointer is released.
  const handleResizeStart = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    resizeOriginRef.current = { pointerX: event.clientX, width: sidebarWidth };
    pendingWidthRef.current = sidebarWidth;
    document.body.style.userSelect = 'none';
  }, [sidebarWidth]);

  const handleResizeMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = resizeOriginRef.current;
    if (!origin) return;

    pendingWidthRef.current = origin.width + (event.clientX - origin.pointerX);
    if (resizeFrameRef.current !== null) return;
    resizeFrameRef.current = window.requestAnimationFrame(() => {
      resizeFrameRef.current = null;
      setSidebarWidth(pendingWidthRef.current, false);
    });
  }, [setSidebarWidth]);

  const handleResizeEnd = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!resizeOriginRef.current) return;
    resizeOriginRef.current = null;

    if (resizeFrameRef.current !== null) {
      window.cancelAnimationFrame(resizeFrameRef.current);
      resizeFrameRef.current = null;
    }
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    document.body.style.userSelect = '';
    setSidebarWidth(pendingWidthRef.current);
  }, [setSidebarWidth]);

  const handleResizeKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setSidebarWidth(sidebarWidth - SIDEBAR_WIDTH_KEYBOARD_STEP);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setSidebarWidth(sidebarWidth + SIDEBAR_WIDTH_KEYBOARD_STEP);
    } else if (event.key === 'Home') {
      event.preventDefault();
      resetSidebarWidth();
    }
  }, [resetSidebarWidth, setSidebarWidth, sidebarWidth]);

  // Going mobile or collapsing mid-drag unmounts the separator, so the pointerup
  // that would have ended the drag never arrives: the body stays unselectable, and
  // the live origin would make a plain hover resize the sidebar once it is back.
  useEffect(() => {
    if (isSidebarResizable) return;
    resizeOriginRef.current = null;
    if (resizeFrameRef.current !== null) {
      window.cancelAnimationFrame(resizeFrameRef.current);
      resizeFrameRef.current = null;
    }
    document.body.style.userSelect = '';
  }, [isSidebarResizable]);

  // A drag interrupted by an unmount must not leave the page unselectable.
  useEffect(() => () => {
    if (resizeFrameRef.current !== null) window.cancelAnimationFrame(resizeFrameRef.current);
    document.body.style.userSelect = '';
  }, []);

  // Desktop Cmd+B (macOS) / Ctrl+B (non-Mac, outside xterm & inputs) toggles the left sidebar cleanly.
  useEffect(() => {
    if (isMobile) return undefined;
    const isMac =
      typeof navigator !== 'undefined'
      && /mac|iphone|ipad|ipod/i.test(`${navigator.platform || ''} ${navigator.userAgent || ''}`);
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== 'b') return;
      const target = event.target as HTMLElement | null;
      const insideXterm = Boolean(typeof target?.closest === 'function' && target.closest('.xterm'));
      const isEditableInput =
        !insideXterm
        && Boolean(
          target
          && (target.tagName === 'INPUT'
            || target.tagName === 'TEXTAREA'
            || target.tagName === 'SELECT'
            || target.isContentEditable),
        );

      if (isMac) {
        // On macOS, strictly require Cmd+B (never intercept Ctrl+B so tmux inside xterm keeps working).
        if (!event.metaKey || event.ctrlKey) return;
        if (isEditableInput) return;
      } else {
        if (!event.ctrlKey || event.metaKey) return;
        if (insideXterm || isEditableInput) return;
      }

      event.preventDefault();
      hasUserInteractedWithSidebarRef.current = true;
      setPreference('sidebarVisible', !sidebarVisible);
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isMobile, setPreference, sidebarVisible]);

  // Desktop global "/" shortcut auto-expands the drawer when collapsed and focuses search.
  useEffect(() => {
    if (isMobile) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target
        && (target.tagName === 'INPUT'
          || target.tagName === 'TEXTAREA'
          || target.tagName === 'SELECT'
          || target.isContentEditable
          || Boolean(typeof target.closest === 'function' && target.closest('.xterm')))
      ) {
        return;
      }
      event.preventDefault();
      hasUserInteractedWithSidebarRef.current = true;
      if (!sidebarVisible) {
        setPreference('sidebarVisible', true);
      }
      setSearchExpanded(true);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isMobile, setPreference, sidebarVisible]);

  // VS Code Activity Rail interaction: re-clicking the active expanded mode collapses the drawer,
  // unless the right Dockview pane is currently showing another panel — in which case re-focus it first.
  const handleRailSelectMode = useCallback((nextMode: SidebarMode) => {
    hasUserInteractedWithSidebarRef.current = true;
    const normalized = normalizeSidebarMode(nextMode);
    const isWorkbenchDockActive = activeDockPanel === 'kanban';
    if (sidebarVisible && effectiveMode === normalized) {
      if (normalized === 'chat' && activeDockPanel !== 'groupChat' && groupChat) {
        openRepoDrawer(null);
        groupChat.openGroupChat();
        return;
      }
      if (normalized === 'tasks' && activeDockPanel !== null && !isWorkbenchDockActive) {
        workspaceActions?.openKanban?.();
        return;
      }
      setPreference('sidebarVisible', false);
      return;
    }
    if (!sidebarVisible) {
      setPreference('sidebarVisible', true);
    }
    setSidebarMode(normalized);
    if (normalized === 'chat' && groupChat) {
      openRepoDrawer(null);
      groupChat.openGroupChat();
    } else if (normalized === 'tasks' && !isWorkbenchDockActive) {
      workspaceActions?.openKanban?.();
    }
  }, [activeDockPanel, effectiveMode, groupChat, openRepoDrawer, setPreference, sidebarVisible, workspaceActions]);

  const handleRailOpenQuotaBoard = useCallback(() => {
    workspaceActions?.openQuotaBoard?.();
  }, [workspaceActions]);

  const handleRailOpenPokedexBoard = useCallback(() => {
    workspaceActions?.openPokedexBoard?.();
  }, [workspaceActions]);

  const handleRailNewTerminal = useCallback(() => {
    workspaceActions?.openNewTerminal?.();
  }, [workspaceActions]);

  const handleRailToggleSidebar = useCallback(() => {
    hasUserInteractedWithSidebarRef.current = true;
    setPreference('sidebarVisible', !sidebarVisible);
  }, [setPreference, sidebarVisible]);

  const handleRailToggleTheme = useCallback(() => {
    toggleDarkMode();
  }, [toggleDarkMode]);

  const handleRailOpenSettings = useCallback(() => {
    if (typeof openSettings === 'function') {
      openSettings('appearance');
    } else {
      workspaceActions?.openSettings?.('appearance');
    }
  }, [openSettings, workspaceActions]);

  if (!isMobile) {
    return (
      <div
        data-testid="project-sidebar-region"
        data-collapsed={sidebarVisible ? 'false' : 'true'}
        className="relative flex h-full flex-shrink-0"
        style={{ marginRight: sidebarVisible && activeRepoDrawer && effectiveMode !== 'chat' ? sessionPanelWidth : 0 }}
      >
        <SidebarActivityRail
          activeMode={effectiveMode}
          sidebarVisible={sidebarVisible}
          activeDockPanel={activeDockPanel}
          isDarkMode={isDarkMode}
          onSelectMode={handleRailSelectMode}
          onOpenQuotaBoard={handleRailOpenQuotaBoard}
          onOpenPokedexBoard={handleRailOpenPokedexBoard}
          onNewTerminal={handleRailNewTerminal}
          onToggleSidebar={handleRailToggleSidebar}
          onToggleTheme={handleRailToggleTheme}
          onOpenSettings={handleRailOpenSettings}
        />

        <div
          data-testid="sidebar-drawer"
          data-collapsed={sidebarVisible ? 'false' : 'true'}
          className={`relative h-full flex-shrink-0 ${sidebarVisible ? 'border-r border-border/50' : 'overflow-hidden'}`}
          style={{ width: sidebarVisible ? sidebarWidth : 0 }}
        >
          <Sidebar
            {...sidebarSharedProps}
            sessionPanelWidth={sessionPanelWidth}
            onSessionPanelWidthChange={setSessionPanelWidth}
            sidebarMode={effectiveMode}
            onSidebarModeChange={setSidebarMode}
            activeDockPanel={activeDockPanelState}
            searchExpanded={searchExpanded}
            onSearchExpandedChange={setSearchExpanded}
          />
          {isSidebarResizable && (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t('versionUpdate.ariaLabels.resizeSidebar')}
              aria-valuenow={sidebarWidth}
              aria-valuemin={SIDEBAR_WIDTH_MIN}
              aria-valuemax={SIDEBAR_WIDTH_MAX}
              tabIndex={0}
              className="absolute inset-y-0 -right-0.5 z-10 w-1 cursor-col-resize hover:bg-primary/40 focus-visible:bg-primary/60 focus-visible:outline-none"
              onPointerDown={handleResizeStart}
              onPointerMove={handleResizeMove}
              onPointerUp={handleResizeEnd}
              onPointerCancel={handleResizeEnd}
              onDoubleClick={resetSidebarWidth}
              onKeyDown={handleResizeKeyDown}
            />
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`fixed inset-0 z-50 flex transition-all duration-150 ease-out ${
        sidebarOpen ? 'visible opacity-100' : 'invisible opacity-0'
      }`}
    >
      <button
        className="fixed inset-0 bg-background/60 backdrop-blur-sm transition-opacity duration-150 ease-out"
        onClick={handleBackdropClick}
        onTouchStart={handleBackdropTouch}
        aria-label={t('versionUpdate.ariaLabels.closeSidebar')}
      />
      <div
        className={`relative h-full w-[85vw] max-w-sm transform border-r border-border/40 bg-card transition-transform duration-150 ease-out sm:w-80 ${
          sidebarOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
        onClick={(event) => event.stopPropagation()}
        onTouchStart={(event) => event.stopPropagation()}
      >
        <Sidebar
          {...sidebarSharedProps}
          activeDockPanel={activeDockPanelState}
          sessionPanelWidth={sessionPanelWidth}
          onSessionPanelWidthChange={setSessionPanelWidth}
        />
      </div>
    </div>
  );
}

export default memo(ProjectSidebarRegion);
