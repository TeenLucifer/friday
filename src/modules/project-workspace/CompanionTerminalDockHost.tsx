import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import {
  ChevronDown,
  Maximize2,
  Minimize2,
  PanelBottom,
  PanelRight,
  Plus,
} from 'lucide-react';

import { useNodes } from '@/modules/nodes';
import WorkspaceTerminal from '@/modules/project-workspace/WorkspaceTerminal';
import type { TerminalFileLinkTarget } from '@/modules/standalone-shell';
import { normalizePeerId } from '@/shared/nodeRouting';
import type { LLMProvider, Project, ProjectSession } from '@/shared/types';
import { ConfirmDialog, PixelBusyMatrix, PixelCloseIcon } from '@/shared/ui';

export const FRIDAY_OPEN_COMPANION_TERMINAL_EVENT = 'friday:open-companion-terminal';
export const FRIDAY_TOGGLE_COMPANION_TERMINAL_EVENT = 'friday:toggle-companion-terminal';
export const FRIDAY_COMPANION_TERMINAL_STATE_EVENT = 'friday:companion-terminal-state';
const WORKSPACE_TERMINAL_COUNT_EVENT = 'workbench:terminal-count';

export type CompanionDockMode = 'bottom' | 'right' | 'fullscreen';

export type OpenCompanionTerminalDetail = {
  nodeId?: string;
  taskId?: string;
  agentId?: string;
  sessionId?: string;
  provider?: LLMProvider;
  cwd?: string;
  label?: string;
  avatarPokemonId?: number | null;
  isPlainShell?: boolean;
  /** Default `false` so peeking an agent never steals chat composer focus. */
  focus?: boolean;
  dockMode?: CompanionDockMode;
  project?: Project;
};

type CompanionTerminalTab = {
  id: string;
  terminalId: string;
  project: Project;
  session: ProjectSession | null;
  nodeId: string;
  isPlainShell: boolean;
  provider?: LLMProvider;
  taskId?: string;
  agentId?: string;
  avatarPokemonId?: number | null;
  label: string;
  autoFocus: boolean;
  busy?: boolean;
};

export type CompanionTerminalDockHostProps = {
  projects: Project[];
  selectedProject: Project | null;
  open: boolean;
  dockMode: CompanionDockMode;
  bottomHeightPct: number;
  rightWidthPx: number;
  onOpenChange: (open: boolean) => void;
  onDockModeChange: (mode: CompanionDockMode) => void;
  onBottomHeightPctChange: (pct: number) => void;
  onRightWidthPxChange: (px: number) => void;
  onOpenFile?: (target: TerminalFileLinkTarget, sourceProject: Project, sourceNodeId?: string) => void;
};

type CompanionTerminalPaneProps = {
  tab: CompanionTerminalTab;
  isVisible: boolean;
  onRegisterTabKill: (tabId: string, kill: () => void) => () => void;
  onOpenFile?: (target: TerminalFileLinkTarget, sourceProject: Project, sourceNodeId?: string) => void;
};

const CompanionTerminalPane = memo(function CompanionTerminalPane({
  tab,
  isVisible,
  onRegisterTabKill,
  onOpenFile,
}: CompanionTerminalPaneProps) {
  const handleRegisterKill = useCallback(
    (kill: () => void) => onRegisterTabKill(tab.id, kill),
    [onRegisterTabKill, tab.id],
  );

  const handleOpenFile = useCallback(
    (target: TerminalFileLinkTarget) => {
      onOpenFile?.(target, tab.project, tab.nodeId);
    },
    [onOpenFile, tab.nodeId, tab.project],
  );

  return (
    <div
      data-testid={`companion-pane-${tab.id}`}
      className={isVisible ? 'h-full w-full' : 'hidden'}
    >
      <WorkspaceTerminal
        project={tab.project}
        session={tab.session}
        isActive={isVisible}
        autoFocusOnActivate={tab.autoFocus}
        newSessionTrigger={1}
        initialTerminalId={tab.terminalId}
        nodeId={tab.nodeId}
        initialProvider={tab.provider}
        isPlainShell={tab.isPlainShell}
        onRegisterKill={handleRegisterKill}
        onOpenFile={onOpenFile ? handleOpenFile : undefined}
      />
    </div>
  );
});

function matchesExistingAgentTab(
  tab: CompanionTerminalTab,
  normalizedNode: string,
  detail: OpenCompanionTerminalDetail,
  selfPeerId: string,
): boolean {
  if (tab.isPlainShell) return false;
  if (normalizePeerId(tab.nodeId, selfPeerId) !== normalizedNode) return false;
  const requestedSessionId = detail.sessionId?.trim();
  if (requestedSessionId) {
    // When an explicit sessionId is requested, match ONLY on that exact sessionId so
    // resetting/switching an agent's session opens the new bound session instead of stale preview.
    return tab.session?.id === requestedSessionId;
  }
  return Boolean(detail.agentId && tab.agentId === detail.agentId);
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function buildFallbackProject(
  nodeId: string,
  cwd: string | undefined,
  label: string | undefined,
  selectedProject: Project | null,
  projects: Project[],
): Project {
  const trimmedCwd = cwd?.trim();
  if (trimmedCwd) {
    const leaf = trimmedCwd.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean).pop() || 'Shell';
    return {
      projectId: `companion:${nodeId}:${trimmedCwd}`,
      name: label?.trim() || leaf,
      displayName: label?.trim() || leaf,
      path: trimmedCwd,
      fullPath: trimmedCwd,
    };
  }
  if (selectedProject) {
    return selectedProject;
  }
  if (projects.length > 0) {
    return projects[0];
  }
  return {
    projectId: `workbench:${nodeId}`,
    name: label?.trim() || 'Shell',
    displayName: label?.trim() || 'Shell',
    path: '.',
    fullPath: '.',
  };
}

/**
 * Scheme A Companion Terminal Dock Host:
 * - Mounted at a single stable React tree position alongside WorkspaceMain so collapsing,
 *   switching bottom ↔ right ↔ fullscreen never unmounts any xterm/WS PTY session.
 * - 32px pixel header bar: `+ Shell ▾` (upward L2 node picker when multi-node, direct launch when single-node),
 *   horizontal session capsules (plain Shell `×` confirms kill; agent `×` detaches preview only; `⌄` keeps all alive),
 *   and right dock-mode / fullscreen / collapse controls.
 */
function CompanionTerminalDockHost({
  projects,
  selectedProject,
  open,
  dockMode,
  bottomHeightPct,
  rightWidthPx,
  onOpenChange,
  onDockModeChange,
  onBottomHeightPctChange,
  onRightWidthPxChange,
  onOpenFile,
}: CompanionTerminalDockHostProps) {
  const { nodes, activeNodeId, selfPeerId } = useNodes();
  const [tabs, setTabs] = useState<CompanionTerminalTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [shellMenuOpen, setShellMenuOpen] = useState(false);
  const [pendingKillTab, setPendingKillTab] = useState<CompanionTerminalTab | null>(null);

  const tabsRef = useRef(tabs);
  const openRef = useRef(open);
  const dockModeRef = useRef(dockMode);
  const killRegistryRef = useRef<Map<string, () => void>>(new Map());
  const seqRef = useRef(0);
  const addMenuContainerRef = useRef<HTMLDivElement | null>(null);
  const resizeStateRef = useRef<{
    axis: 'y' | 'x';
    startPos: number;
    startValue: number;
    containerHeight: number;
  } | null>(null);
  const prevNonFullscreenModeRef = useRef<'bottom' | 'right'>('bottom');

  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  useEffect(() => {
    openRef.current = open;
  }, [open]);

  useEffect(() => {
    dockModeRef.current = dockMode;
    if (dockMode === 'bottom' || dockMode === 'right') {
      prevNonFullscreenModeRef.current = dockMode;
    }
  }, [dockMode]);

  const onlineNodes = useMemo(
    () =>
      [...nodes]
        .filter((n) => n.isLocal || n.status === 'online')
        .sort((a, b) => (a.isLocal === b.isLocal ? a.displayName.localeCompare(b.displayName, 'zh-CN') : a.isLocal ? -1 : 1)),
    [nodes],
  );

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[tabs.length - 1] ?? null,
    [activeTabId, tabs],
  );

  // Publish live terminal count for the left Activity Rail emerald badge.
  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent<{ count: number }>(WORKSPACE_TERMINAL_COUNT_EVENT, {
        detail: { count: tabs.length },
      }),
    );
  }, [tabs.length]);

  // Publish companion terminal visibility + active agent so composer nameplate highlights the peeked sprite.
  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent(FRIDAY_COMPANION_TERMINAL_STATE_EVENT, {
        detail: {
          open,
          dockMode,
          activeTabId: open ? (activeTab?.id ?? null) : null,
          activeAgentId: open && activeTab && !activeTab.isPlainShell ? (activeTab.agentId ?? null) : null,
        },
      }),
    );
  }, [activeTab, dockMode, open]);

  // Dismiss `+ Shell` menu on outside click or Escape.
  useEffect(() => {
    if (!shellMenuOpen) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      if (addMenuContainerRef.current && !addMenuContainerRef.current.contains(event.target as Node)) {
        setShellMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setShellMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [shellMenuOpen]);

  const registerTabKill = useCallback((tabId: string, kill: () => void) => {
    killRegistryRef.current.set(tabId, kill);
    return () => {
      if (killRegistryRef.current.get(tabId) === kill) {
        killRegistryRef.current.delete(tabId);
      }
    };
  }, []);

  const openOrFocusTab = useCallback(
    (detail: OpenCompanionTerminalDetail) => {
      const normalizedNode = normalizePeerId(detail.nodeId ?? activeNodeId, selfPeerId);
      const isPlainShell = detail.isPlainShell ?? (!detail.agentId && !detail.sessionId && !detail.provider);
      const trimmedSessionId = detail.sessionId?.trim() || undefined;

      // Re-use existing tab when targeting the same node + explicit sessionId (or same agentId when sessionId omitted).
      if (!isPlainShell) {
        const existing = tabsRef.current.find((tab) =>
          matchesExistingAgentTab(tab, normalizedNode, detail, selfPeerId),
        );
        if (existing) {
          setActiveTabId(existing.id);
          if (detail.dockMode) onDockModeChange(detail.dockMode);
          onOpenChange(true);
          return;
        }
      }

      seqRef.current += 1;
      const terminalId = `companion-${Date.now()}-${seqRef.current}`;
      const id = isPlainShell
        ? `shell:${normalizedNode}:${terminalId}`
        : `agent:${normalizedNode}:${detail.agentId || 'session'}:${trimmedSessionId || terminalId}`;
      const project =
        detail.project
        ?? buildFallbackProject(normalizedNode, detail.cwd, detail.label, selectedProject, projects);
      const nodeInfo = nodes.find((n) => normalizePeerId(n.id, selfPeerId) === normalizedNode);
      const defaultShellLabel = nodeInfo && !nodeInfo.isLocal
        ? `Shell · ${nodeInfo.displayName}`
        : `Shell ${tabsRef.current.filter((t) => t.isPlainShell).length + 1}`;
      const label = detail.label?.trim() || (isPlainShell ? defaultShellLabel : detail.agentId || '终端');
      const session: ProjectSession | null = trimmedSessionId
        ? {
            id: trimmedSessionId,
            title: label,
            summary: label,
            provider: detail.provider,
          }
        : null;

      const nextTab: CompanionTerminalTab = {
        id,
        terminalId,
        project,
        session,
        nodeId: normalizedNode,
        isPlainShell,
        provider: detail.provider,
        taskId: detail.taskId,
        agentId: detail.agentId,
        avatarPokemonId: detail.avatarPokemonId ?? null,
        label,
        autoFocus: Boolean(detail.focus),
      };

      // Update tabsRef synchronously so rapid same-batch opens deduplicate immediately
      // without waiting for post-render useEffect, and guard inside setTabs updater as well.
      tabsRef.current = [...tabsRef.current, nextTab];
      setTabs((prev) => {
        if (!isPlainShell && prev.some((tab) => matchesExistingAgentTab(tab, normalizedNode, detail, selfPeerId))) {
          return prev;
        }
        return [...prev, nextTab];
      });
      setActiveTabId(id);
      if (detail.dockMode) {
        onDockModeChange(detail.dockMode);
      }
      onOpenChange(true);
    },
    [activeNodeId, nodes, onDockModeChange, onOpenChange, projects, selectedProject, selfPeerId],
  );

  // Listen for cross-module `friday:open-companion-terminal` and `friday:toggle-companion-terminal`.
  useEffect(() => {
    const handleOpen = (event: Event) => {
      const detail = (event as CustomEvent<OpenCompanionTerminalDetail | undefined>).detail ?? {};
      openOrFocusTab(detail);
    };
    const handleToggle = () => {
      if (openRef.current) {
        onOpenChange(false);
        return;
      }
      if (tabsRef.current.length > 0) {
        onOpenChange(true);
        return;
      }
      openOrFocusTab({ isPlainShell: true, focus: true });
    };
    window.addEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, handleOpen);
    window.addEventListener(FRIDAY_TOGGLE_COMPANION_TERMINAL_EVENT, handleToggle);
    return () => {
      window.removeEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, handleOpen);
      window.removeEventListener(FRIDAY_TOGGLE_COMPANION_TERMINAL_EVENT, handleToggle);
    };
  }, [onOpenChange, openOrFocusTab]);

  // Global Ctrl+` shortcut toggles the companion terminal drawer cleanly.
  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (
        event.ctrlKey
        && !event.metaKey
        && !event.altKey
        && (event.code === 'Backquote' || event.key === '`' || event.key === '~')
      ) {
        event.preventDefault();
        event.stopPropagation();
        window.dispatchEvent(new CustomEvent(FRIDAY_TOGGLE_COMPANION_TERMINAL_EVENT));
      }
    };
    window.addEventListener('keydown', handleShortcut, true);
    return () => window.removeEventListener('keydown', handleShortcut, true);
  }, []);

  const removeTab = useCallback(
    (tabId: string, shouldKillBackendPty: boolean) => {
      if (shouldKillBackendPty) {
        const kill = killRegistryRef.current.get(tabId);
        kill?.();
      }
      killRegistryRef.current.delete(tabId);
      const next = tabsRef.current.filter((t) => t.id !== tabId);
      tabsRef.current = next;
      setTabs(next);
      if (next.length === 0) {
        onOpenChange(false);
        setActiveTabId(null);
      } else if (activeTabId === tabId) {
        setActiveTabId(next[next.length - 1].id);
      }
    },
    [activeTabId, onOpenChange],
  );

  const handleCloseTabClick = useCallback(
    (tab: CompanionTerminalTab) => {
      if (tab.isPlainShell) {
        // Plain Shell close requires confirmation before terminating the PTY process.
        setPendingKillTab(tab);
      } else {
        // Staff/Agent close only detaches preview; backend agent process stays alive.
        removeTab(tab.id, false);
      }
    },
    [removeTab],
  );

  const handleAddShellClick = () => {
    if (onlineNodes.length <= 1) {
      openOrFocusTab({
        nodeId: onlineNodes[0]?.id ?? activeNodeId,
        isPlainShell: true,
        focus: true,
      });
      return;
    }
    setShellMenuOpen((prev) => !prev);
  };

  const handleResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dockMode === 'fullscreen') return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const parentRect = event.currentTarget.parentElement?.parentElement?.getBoundingClientRect();
    resizeStateRef.current = {
      axis: dockMode === 'bottom' ? 'y' : 'x',
      startPos: dockMode === 'bottom' ? event.clientY : event.clientX,
      startValue: dockMode === 'bottom' ? bottomHeightPct : rightWidthPx,
      containerHeight: parentRect?.height || window.innerHeight || 800,
    };
    document.body.style.userSelect = 'none';
  };

  const handleResizeMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = resizeStateRef.current;
    if (!state) return;
    if (state.axis === 'y') {
      const deltaPx = state.startPos - event.clientY;
      const deltaPct = (deltaPx / Math.max(240, state.containerHeight)) * 100;
      onBottomHeightPctChange(clamp(Math.round(state.startValue + deltaPct), 22, 78));
    } else {
      const deltaPx = state.startPos - event.clientX;
      onRightWidthPxChange(clamp(Math.round(state.startValue + deltaPx), 320, 820));
    }
  };

  const handleResizeEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!resizeStateRef.current) return;
    resizeStateRef.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    document.body.style.userSelect = '';
  };

  const containerClassName = !open
    ? 'hidden'
    : dockMode === 'fullscreen'
      ? 'absolute inset-0 z-30 flex flex-col bg-[var(--surface-rail)]'
      : dockMode === 'right'
        ? 'friday-gba-drawer-right relative z-20 flex h-full shrink-0 flex-col border-l border-[var(--surface-hairline)] bg-[var(--surface-rail)]'
        : 'friday-gba-drawer-bottom relative z-20 flex w-full shrink-0 flex-col border-t-2 border-[var(--gba-brand)] bg-[var(--surface-rail)]';

  const containerStyle = !open
    ? undefined
    : dockMode === 'fullscreen'
      ? undefined
      : dockMode === 'right'
        ? { width: `${rightWidthPx}px` }
        : { height: `${bottomHeightPct}%` };

  return (
    <section
      data-testid="companion-terminal-dock"
      data-open={open ? 'true' : 'false'}
      data-dock-mode={dockMode}
      aria-label="伴随终端抽屉"
      className={containerClassName}
      style={containerStyle}
    >
      {/* Drag resize handle */}
      {open && dockMode !== 'fullscreen' && (
        <div
          role="separator"
          aria-orientation={dockMode === 'bottom' ? 'horizontal' : 'vertical'}
          aria-label="调整终端尺寸"
          onPointerDown={handleResizeStart}
          onPointerMove={handleResizeMove}
          onPointerUp={handleResizeEnd}
          onPointerCancel={handleResizeEnd}
          className={
            dockMode === 'bottom'
              ? 'absolute inset-x-0 -top-1 z-30 h-2 cursor-ns-resize hover:bg-[var(--gba-cta)]'
              : 'absolute inset-y-0 -left-1 z-30 w-2 cursor-ew-resize hover:bg-[var(--gba-cta)]'
          }
        />
      )}

      {/* 32px GBA pixel header bar */}
      <div
        data-testid="companion-terminal-header"
        className="flex h-8 shrink-0 items-center gap-2 border-b border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-2.5 select-none"
      >
        {/* Left: + Shell ▾ (opens upward L2 node menu if multi-node) */}
        <div ref={addMenuContainerRef} className="relative shrink-0">
          <button
            type="button"
            data-testid="companion-add-shell-btn"
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleAddShellClick}
            className="friday-gba-btn-secondary inline-flex h-[24px] items-center gap-1 px-2 text-xs font-medium text-foreground"
            title="新建终端"
          >
            <Plus className="h-3 w-3 shrink-0" />
            <span>Shell</span>
            {onlineNodes.length > 1 && <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />}
          </button>

          {shellMenuOpen && onlineNodes.length > 1 && (
            <div
              role="menu"
              data-testid="companion-shell-node-menu"
              aria-label="选择终端节点"
              className="friday-gba-menu friday-gba-step-enter absolute bottom-[calc(100%+6px)] left-0 z-50 min-w-[210px] p-2"
            >
              {onlineNodes.map((node) => (
                <button
                  key={node.id}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setShellMenuOpen(false);
                    openOrFocusTab({ nodeId: node.id, isPlainShell: true, focus: true });
                  }}
                  className="group relative flex w-full items-center gap-2 py-1.5 pl-5 pr-2 text-left text-xs text-foreground transition-colors hover:bg-[var(--gba-cta)]"
                  style={{ clipPath: 'var(--gba-cut-sm)' }}
                >
                  <span
                    aria-hidden="true"
                    className="friday-gba-cursor pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100"
                  />
                  <span className="min-w-0 flex-1 truncate">{node.displayName}</span>
                  {node.isLocal && (
                    <span className="text-[10px] text-muted-foreground">本机</span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Center: Horizontal session capsules */}
        <div
          data-testid="companion-terminal-tabs"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]"
        >
          {tabs.map((tab) => {
            const isTabActive = activeTab?.id === tab.id;
            return (
              <div
                key={tab.id}
                data-testid={`companion-tab-${tab.id}`}
                data-active={isTabActive ? 'true' : 'false'}
                className={`flex h-[26px] shrink-0 items-center overflow-hidden transition-colors ${
                  isTabActive
                    ? 'bg-[var(--gba-cta)] text-foreground shadow-[inset_0_-2px_0_var(--gba-brand)]'
                    : 'bg-[var(--surface-bubble)] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                }`}
                style={{ clipPath: 'var(--gba-cut-sm)' }}
              >
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setActiveTabId(tab.id)}
                  className="flex h-full max-w-[168px] items-center gap-1.5 px-2 text-xs font-medium"
                  title={tab.label}
                >
                  {!tab.isPlainShell && tab.avatarPokemonId && (
                    <img
                      src={`/avatars/pokemon/${tab.avatarPokemonId}.png`}
                      alt=""
                      className="h-4 w-4 shrink-0 object-contain [image-rendering:pixelated]"
                    />
                  )}
                  <span className="truncate">{tab.label}</span>
                  {tab.busy && <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />}
                </button>
                <button
                  type="button"
                  aria-label={tab.isPlainShell ? `关闭 ${tab.label}` : `断开预览 ${tab.label}`}
                  title={tab.isPlainShell ? '结束进程并关闭' : '关闭预览（后台继续运行）'}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleCloseTabClick(tab)}
                  className={`flex h-full w-6 shrink-0 items-center justify-center transition-colors ${
                    tab.isPlainShell
                      ? 'text-muted-foreground hover:bg-destructive/15 hover:text-destructive'
                      : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                  }`}
                >
                  <PixelCloseIcon className="h-2.5 w-2.5" />
                </button>
              </div>
            );
          })}
        </div>

        {/* Right: Dock side toggle + Fullscreen toggle + Collapse (keeps all PTYs alive) */}
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            data-testid="companion-dock-toggle"
            aria-label={dockMode === 'right' ? '停靠底部' : '停靠右侧'}
            title={dockMode === 'right' ? '停靠底部' : '停靠右侧'}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onDockModeChange(dockMode === 'right' ? 'bottom' : 'right')}
            className="flex h-6 w-6 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground active:translate-y-px"
            style={{ clipPath: 'var(--gba-cut-sm)' }}
          >
            {dockMode === 'right' ? (
              <PanelBottom className="h-3.5 w-3.5" />
            ) : (
              <PanelRight className="h-3.5 w-3.5" />
            )}
          </button>

          <button
            type="button"
            data-testid="companion-fullscreen-toggle"
            aria-label={dockMode === 'fullscreen' ? '退出全屏' : '全屏终端'}
            title={dockMode === 'fullscreen' ? '退出全屏' : '全屏终端'}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() =>
              onDockModeChange(dockMode === 'fullscreen' ? prevNonFullscreenModeRef.current : 'fullscreen')
            }
            className="flex h-6 w-6 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground active:translate-y-px"
            style={{ clipPath: 'var(--gba-cut-sm)' }}
          >
            {dockMode === 'fullscreen' ? (
              <Minimize2 className="h-3.5 w-3.5" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" />
            )}
          </button>

          <button
            type="button"
            data-testid="companion-collapse-btn"
            aria-label="收起终端（保持运行）"
            title="收起终端（所有会话继续运行 · Ctrl+`）"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onOpenChange(false)}
            className="flex h-6 w-6 items-center justify-center text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground active:translate-y-px"
            style={{ clipPath: 'var(--gba-cut-sm)' }}
          >
            <ChevronDown className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Persistent terminal body: every tab stays mounted for 100% PTY keep-alive */}
      <div className="relative min-h-0 flex-1 overflow-hidden bg-[var(--surface-rail)]">
        {tabs.map((tab) => (
          <CompanionTerminalPane
            key={tab.id}
            tab={tab}
            isVisible={open && activeTab?.id === tab.id}
            onRegisterTabKill={registerTabKill}
            onOpenFile={onOpenFile}
          />
        ))}
      </div>

      {/* Confirmation dialog before killing a plain Shell process */}
      <ConfirmDialog
        open={Boolean(pendingKillTab)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setPendingKillTab(null);
        }}
        title="结束终端进程"
        description={
          pendingKillTab
            ? `确认关闭并终止「${pendingKillTab.label}」中的 Shell 进程？`
            : undefined
        }
        confirmLabel="结束进程"
        cancelLabel="取消"
        danger
        onConfirm={() => {
          if (pendingKillTab) {
            removeTab(pendingKillTab.id, true);
            setPendingKillTab(null);
          }
        }}
        testId="companion-shell-kill-confirm"
      />
    </section>
  );
}

export default memo(CompanionTerminalDockHost);
