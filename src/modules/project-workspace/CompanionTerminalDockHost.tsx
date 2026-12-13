import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import {
  ChevronDown,
  FileCode2,
  Maximize2,
  Minimize2,
  PanelBottom,
  PanelRight,
  Plus,
} from 'lucide-react';

import {
  lookupAuthoritativeAgentMeta,
  lookupAuthoritativeAvatarPokemonId,
  useGroupChatOptional,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import WorkspaceTerminal from '@/modules/project-workspace/WorkspaceTerminal';
import type { TerminalFileLinkTarget } from '@/modules/standalone-shell';
import { api as cloudcliApi } from '@/shared/api';
import { isLocalNode, isRemoteNode, normalizePeerId, toSupportedProvider } from '@/shared/nodeRouting';
import type { LLMProvider, Project, ProjectSession } from '@/shared/types';
import { ConfirmDialog, PixelBusyMatrix, PixelCloseIcon } from '@/shared/ui';

export const FRIDAY_OPEN_COMPANION_TERMINAL_EVENT = 'friday:open-companion-terminal';
export const FRIDAY_TOGGLE_COMPANION_TERMINAL_EVENT = 'friday:toggle-companion-terminal';
export const FRIDAY_FOCUS_COMPANION_TERMINAL_EVENT = 'friday:focus-companion-terminal';
export const FRIDAY_RENAME_COMPANION_TERMINAL_EVENT = 'friday:rename-companion-terminal';
export const FRIDAY_RENAME_COMPANION_EDITOR_EVENT = 'friday:rename-companion-editor';
export const FRIDAY_COMPANION_EDITOR_CLOSED_EVENT = 'friday:companion-editor-closed';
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
  /** Optional pre-resolved ProjectSession metadata (preserves `lastActivity`, `title`, etc.). */
  session?: ProjectSession | null;
  project?: Project;
  /** Optional Neovim/Vim editor sync session metadata when launching/focusing an editor capsule. */
  editorSyncSessionId?: string;
  editorKind?: 'nvim' | 'vim';
  command?: string;
};

type CompanionTerminalTab = {
  id: string;
  terminalId: string;
  project: Project;
  session: ProjectSession | null;
  /** Session ID discovered after cold-start bind, kept separate from `session` so live StandaloneShell never remounts. */
  boundSessionId?: string;
  nodeId: string;
  isPlainShell: boolean;
  provider?: LLMProvider;
  taskId?: string;
  agentId?: string;
  cwd?: string;
  avatarPokemonId?: number | null;
  label: string;
  autoFocus: boolean;
  busy?: boolean;
  editorSyncSessionId?: string;
  editorKind?: 'nvim' | 'vim';
  command?: string;
};

export type CompanionTerminalDockHostProps = {
  projects: Project[];
  selectedProject: Project | null;
  /** Optional node-scoped workbench project resolver so remote nodes use their own `workbenchRoot`. */
  resolveNodeProject?: (nodeId: string) => Project | null;
  open: boolean;
  dockMode: CompanionDockMode;
  bottomHeightPct: number;
  rightWidthPx: number;
  onOpenChange: (open: boolean) => void;
  onDockModeChange: (mode: CompanionDockMode) => void;
  onBottomHeightPctChange: (pct: number) => void;
  onRightWidthPxChange: (px: number) => void;
  onOpenFile?: (target: TerminalFileLinkTarget, sourceProject: Project, sourceNodeId?: string) => void;
  onTabFocus?: (taskId: string, nodeId: string) => void;
};

type CompanionTerminalPaneProps = {
  tab: CompanionTerminalTab;
  isVisible: boolean;
  onRegisterTabKill: (tabId: string, kill: () => void) => () => void;
  onSessionBound: (tabId: string, sessionId: string, provider: string) => void;
  onEditorExit?: (tab: CompanionTerminalTab, exitCode: number) => void;
  onOpenFile?: (target: TerminalFileLinkTarget, sourceProject: Project, sourceNodeId?: string) => void;
  onTabFocus?: (taskId: string, nodeId: string) => void;
};

const CompanionTerminalPane = memo(function CompanionTerminalPane({
  tab,
  isVisible,
  onRegisterTabKill,
  onSessionBound,
  onEditorExit,
  onOpenFile,
  onTabFocus,
}: CompanionTerminalPaneProps) {
  const handleRegisterKill = useCallback(
    (kill: () => void) => onRegisterTabKill(tab.id, kill),
    [onRegisterTabKill, tab.id],
  );

  const handleSessionBound = useCallback(
    (sessionId: string, provider: string) => onSessionBound(tab.id, sessionId, provider),
    [onSessionBound, tab.id],
  );

  const handleComplete = useCallback(
    (exitCode: number) => {
      if (tab.editorSyncSessionId) {
        onEditorExit?.(tab, exitCode);
      }
    },
    [onEditorExit, tab],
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
      onMouseDownCapture={() => {
        if (tab.taskId) {
          onTabFocus?.(tab.taskId, tab.nodeId);
        }
      }}
    >
      <WorkspaceTerminal
        project={tab.project}
        session={tab.session}
        isActive={isVisible}
        autoFocusOnActivate={tab.autoFocus}
        newSessionTrigger={tab.session ? 0 : 1}
        initialTerminalId={tab.terminalId}
        nodeId={tab.nodeId}
        initialProvider={tab.provider}
        isPlainShell={tab.isPlainShell}
        command={tab.command ?? null}
        onComplete={tab.editorSyncSessionId ? handleComplete : null}
        onSessionIdentified={handleSessionBound}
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
    // When an explicit sessionId is requested, match ONLY on that exact sessionId (initial or cold-bound) so
    // resetting/switching an agent's session opens the new bound session instead of stale preview.
    return tab.session?.id === requestedSessionId || tab.boundSessionId === requestedSessionId;
  }
  return Boolean(detail.agentId && tab.agentId === detail.agentId);
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function readProjectNodeId(project: Project | null | undefined): string | undefined {
  const raw = project?.nodeId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/**
 * Resolves a node-safe Project target for a companion terminal tab.
 * Remote nodes MUST NEVER inherit the local Mac `selectedProject` path (which causes `Invalid project path` on Linux/Win);
 * instead they resolve their own `workbenchRoot` or fall back to `.` for the remote server to resolve safely.
 */
export function buildFallbackProject(
  nodeId: string,
  cwd: string | undefined,
  label: string | undefined,
  selectedProject: Project | null,
  projects: Project[],
  selfPeerId?: string | null,
  resolvedNodeProject?: Project | null,
): Project {
  const normalizedNode = normalizePeerId(nodeId, selfPeerId);
  const trimmedCwd = cwd?.trim();
  if (trimmedCwd) {
    const leaf = trimmedCwd.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean).pop() || 'Shell';
    return {
      projectId: `companion:${normalizedNode}:${trimmedCwd}`,
      name: label?.trim() || leaf,
      displayName: label?.trim() || leaf,
      path: trimmedCwd,
      fullPath: trimmedCwd,
      nodeId: normalizedNode,
    };
  }
  if (resolvedNodeProject) {
    return resolvedNodeProject;
  }
  const nodeMatchedProject = projects.find((candidate) => {
    const candidateNode = readProjectNodeId(candidate);
    return Boolean(candidateNode && normalizePeerId(candidateNode, selfPeerId) === normalizedNode);
  });
  if (nodeMatchedProject) {
    return nodeMatchedProject;
  }
  if (isLocalNode(normalizedNode, selfPeerId)) {
    const selectedNode = readProjectNodeId(selectedProject);
    if (selectedProject && (!selectedNode || isLocalNode(selectedNode, selfPeerId))) {
      return selectedProject;
    }
    const localFallback = projects.find((candidate) => {
      const candidateNode = readProjectNodeId(candidate);
      return !candidateNode || isLocalNode(candidateNode, selfPeerId);
    });
    if (localFallback) {
      return localFallback;
    }
  }
  return {
    projectId: `workbench:${normalizedNode}`,
    name: label?.trim() || 'Shell',
    displayName: label?.trim() || 'Shell',
    path: '.',
    fullPath: '.',
    nodeId: normalizedNode,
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
  resolveNodeProject,
  open,
  dockMode,
  bottomHeightPct,
  rightWidthPx,
  onOpenChange,
  onDockModeChange,
  onBottomHeightPctChange,
  onRightWidthPxChange,
  onOpenFile,
  onTabFocus,
}: CompanionTerminalDockHostProps) {
  const { nodes, activeNodeId, selfPeerId } = useNodes();
  const groupChat = useGroupChatOptional();
  const agentAvatarIndex = groupChat?.agentAvatarIndex ?? null;
  const groupMembers = groupChat?.members;
  const [tabs, setTabs] = useState<CompanionTerminalTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [shellMenuOpen, setShellMenuOpen] = useState(false);
  const [pendingKillTab, setPendingKillTab] = useState<CompanionTerminalTab | null>(null);

  const sectionRef = useRef<HTMLElement | null>(null);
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

  // Publish live companion dock insets as root CSS variables so full-page drawers (`AgentDetailDrawer` / `TaskDetailDrawer`)
  // yield the docked bottom/right area cleanly without overlapping or hiding controls.
  useLayoutEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const rootStyle = document.documentElement.style;
    const resetInsets = () => {
      rootStyle.setProperty('--friday-companion-inset-bottom', '0px');
      rootStyle.setProperty('--friday-companion-inset-right', '0px');
    };
    if (!open || dockMode === 'fullscreen') {
      resetInsets();
      return undefined;
    }

    const syncInsets = (observedWidth?: number, observedHeight?: number) => {
      const el = sectionRef.current;
      if (dockMode === 'bottom') {
        const rectHeight = el ? el.getBoundingClientRect().height || el.offsetHeight : 0;
        const height = Math.max(0, Math.round(rectHeight > 0 ? rectHeight : (observedHeight ?? 0)));
        rootStyle.setProperty('--friday-companion-inset-bottom', `${height}px`);
        rootStyle.setProperty('--friday-companion-inset-right', '0px');
      } else {
        const rectWidth = el ? el.getBoundingClientRect().width || el.offsetWidth : 0;
        const width = Math.max(
          0,
          Math.round(
            rectWidth > 0
              ? rectWidth
              : observedWidth && observedWidth > 0
                ? observedWidth
                : rightWidthPx,
          ),
        );
        rootStyle.setProperty('--friday-companion-inset-bottom', '0px');
        rootStyle.setProperty('--friday-companion-inset-right', `${width}px`);
      }
    };

    syncInsets();
    const el = sectionRef.current;
    if (!el || typeof ResizeObserver === 'undefined') {
      return undefined;
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      const rect = entry?.contentRect;
      syncInsets(rect?.width, rect?.height);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [bottomHeightPct, dockMode, open, rightWidthPx]);

  useEffect(() => {
    return () => {
      if (typeof document === 'undefined') return;
      document.documentElement.style.setProperty('--friday-companion-inset-bottom', '0px');
      document.documentElement.style.setProperty('--friday-companion-inset-right', '0px');
    };
  }, []);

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

  // Bind cold-started agent terminal sessions back to the tab & `api.agents.update` so re-opening reuses the session
  // without mutating `tab.session` (which would change `<StandaloneShell key>` and remount the live PTY).
  const handleTabSessionBound = useCallback(
    (tabId: string, sessionId: string, provider: string) => {
      const targetTab = tabsRef.current.find((t) => t.id === tabId);
      if (!targetTab) return;
      const previousSessionId = targetTab.boundSessionId ?? targetTab.session?.id ?? null;
      const supportedProvider = toSupportedProvider(provider, targetTab.provider ?? 'claude');
      tabsRef.current = tabsRef.current.map((t) =>
        t.id === tabId
          ? { ...t, boundSessionId: sessionId, provider: supportedProvider }
          : t,
      );
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? { ...t, boundSessionId: sessionId, provider: supportedProvider }
            : t,
        ),
      );

      if (targetTab.agentId && previousSessionId !== sessionId) {
        const boundAgentId = targetTab.agentId;
        const boundCwd = targetTab.cwd;
        const targetNodeId = normalizePeerId(targetTab.nodeId, selfPeerId);
        void cloudcliApi.agents
          .update(
            boundAgentId,
            {
              sessionId,
              provider: supportedProvider,
              ...(boundCwd ? { launchCwd: boundCwd } : {}),
            },
            isRemoteNode(targetNodeId, selfPeerId) ? targetNodeId : undefined,
          )
          .then(() => {
            if (typeof window !== 'undefined') {
              window.dispatchEvent(
                new CustomEvent('friday:agents-changed', { detail: { agentId: boundAgentId } }),
              );
            }
          })
          .catch((err: unknown) => {
            console.error('[CompanionTerminalDockHost] Failed to bind terminal session to agent:', err);
          });
      }
    },
    [selfPeerId],
  );

  const openOrFocusTab = useCallback(
    (detail: OpenCompanionTerminalDetail) => {
      const normalizedNode = normalizePeerId(detail.nodeId ?? activeNodeId, selfPeerId);
      const editorSyncSessionId = detail.editorSyncSessionId?.trim() || undefined;
      const isPlainShell = editorSyncSessionId
        ? true
        : (detail.isPlainShell ?? (!detail.agentId && !detail.sessionId && !detail.provider));
      const trimmedSessionId = detail.sessionId?.trim() || undefined;

      // Re-use existing companion editor capsule when targeting the same editorSyncSessionId.
      if (editorSyncSessionId) {
        const existingEditor = tabsRef.current.find(
          (tab) => tab.editorSyncSessionId === editorSyncSessionId,
        );
        if (existingEditor) {
          const nextLabel = detail.label?.trim();
          if (nextLabel && nextLabel !== existingEditor.label) {
            const renameList = (list: CompanionTerminalTab[]) =>
              list.map((t) => (t.id === existingEditor.id ? { ...t, label: nextLabel } : t));
            tabsRef.current = renameList(tabsRef.current);
            setTabs(renameList);
          }
          setActiveTabId(existingEditor.id);
          if (detail.dockMode) onDockModeChange(detail.dockMode);
          onOpenChange(true);
          return;
        }
      }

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
      const id = editorSyncSessionId
        ? `editor:${normalizedNode}:${editorSyncSessionId}`
        : isPlainShell
          ? `shell:${normalizedNode}:${terminalId}`
          : `agent:${normalizedNode}:${detail.agentId || 'session'}:${trimmedSessionId || terminalId}`;
      const resolvedNodeProj = !detail.project && !detail.cwd?.trim()
        ? resolveNodeProject?.(normalizedNode) ?? null
        : null;
      const project =
        detail.project
        ?? buildFallbackProject(
          normalizedNode,
          detail.cwd,
          detail.label,
          selectedProject,
          projects,
          selfPeerId,
          resolvedNodeProj,
        );
      const nodeInfo = nodes.find((n) => normalizePeerId(n.id, selfPeerId) === normalizedNode);
      const defaultShellLabel = nodeInfo && !nodeInfo.isLocal
        ? `Shell · ${nodeInfo.displayName}`
        : `Shell ${tabsRef.current.filter((t) => t.isPlainShell).length + 1}`;
      const authMeta = !isPlainShell
        ? lookupAuthoritativeAgentMeta(
            {
              nodeId: normalizedNode,
              agentId: detail.agentId,
              taskId: detail.taskId,
              sessionId: trimmedSessionId,
            },
            agentAvatarIndex,
          )
        : null;
      const resolvedAvatarId =
        detail.avatarPokemonId
        ?? (!isPlainShell
          ? lookupAuthoritativeAvatarPokemonId(
              {
                nodeId: normalizedNode,
                agentId: detail.agentId,
                taskId: detail.taskId,
                sessionId: trimmedSessionId,
              },
              agentAvatarIndex,
            )
          : null);
      const label =
        detail.label?.trim()
        || authMeta?.name?.trim()
        || (isPlainShell ? defaultShellLabel : detail.agentId || '终端');
      const session: ProjectSession | null = detail.session
        ? {
            ...detail.session,
            id: trimmedSessionId ?? detail.session.id,
            title: detail.session.title || label,
            summary: detail.session.summary || label,
            provider: detail.provider ?? detail.session.provider,
            __provider: detail.provider ?? detail.session.__provider ?? detail.session.provider,
          }
        : trimmedSessionId
          ? {
              id: trimmedSessionId,
              title: label,
              summary: label,
              provider: detail.provider,
              __provider: detail.provider,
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
        cwd: detail.cwd?.trim() || undefined,
        avatarPokemonId: resolvedAvatarId ?? null,
        label,
        autoFocus: Boolean(detail.focus),
        ...(editorSyncSessionId ? { editorSyncSessionId } : {}),
        ...(detail.editorKind ? { editorKind: detail.editorKind } : {}),
        ...(detail.command ? { command: detail.command } : {}),
      };

      // Update tabsRef synchronously so rapid same-batch opens deduplicate immediately
      // without waiting for post-render useEffect, and guard inside setTabs updater as well.
      tabsRef.current = [...tabsRef.current, nextTab];
      setTabs((prev) => {
        if (editorSyncSessionId && prev.some((tab) => tab.editorSyncSessionId === editorSyncSessionId)) {
          return prev;
        }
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
    [
      activeNodeId,
      agentAvatarIndex,
      nodes,
      onDockModeChange,
      onOpenChange,
      projects,
      resolveNodeProject,
      selectedProject,
      selfPeerId,
    ],
  );

  // Listen for cross-module `friday:open-companion-terminal`, `toggle`, `focus`, and `rename`.
  // Use `useLayoutEffect` so the listeners are attached BEFORE sibling `DockviewReact` / `useWorkspaceTerminalLaunch`
  // mount `useEffect`s can synchronously dispatch an initial open event.
  useLayoutEffect(() => {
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
    const handleFocusExisting = () => {
      if (tabsRef.current.length > 0) {
        onOpenChange(true);
        return;
      }
      openOrFocusTab({ isPlainShell: true, focus: true });
    };
    const handleRename = (event: Event) => {
      const detail = (
        event as CustomEvent<{ sessionId?: string; title?: string; nodeId?: string } | undefined>
      ).detail;
      const targetSessionId = detail?.sessionId?.trim();
      const nextTitle = detail?.title?.trim();
      if (!targetSessionId || !nextTitle) return;
      const targetNode = detail?.nodeId ? normalizePeerId(detail.nodeId, selfPeerId) : null;
      const updateList = (list: CompanionTerminalTab[]) =>
        list.map((tab) => {
          if (tab.session?.id !== targetSessionId && tab.boundSessionId !== targetSessionId) return tab;
          if (targetNode && normalizePeerId(tab.nodeId, selfPeerId) !== targetNode) return tab;
          return {
            ...tab,
            label: nextTitle,
            session: tab.session ? { ...tab.session, title: nextTitle, summary: nextTitle } : tab.session,
          };
        });
      tabsRef.current = updateList(tabsRef.current);
      setTabs(updateList);
    };
    const handleRenameEditor = (event: Event) => {
      const detail = (
        event as CustomEvent<{ editorSyncSessionId?: string; label?: string } | undefined>
      ).detail;
      const targetId = detail?.editorSyncSessionId?.trim();
      const nextLabel = detail?.label?.trim();
      if (!targetId || !nextLabel) return;
      const updateList = (list: CompanionTerminalTab[]) =>
        list.map((tab) => (tab.editorSyncSessionId === targetId ? { ...tab, label: nextLabel } : tab));
      tabsRef.current = updateList(tabsRef.current);
      setTabs(updateList);
    };
    window.addEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, handleOpen);
    window.addEventListener(FRIDAY_TOGGLE_COMPANION_TERMINAL_EVENT, handleToggle);
    window.addEventListener(FRIDAY_FOCUS_COMPANION_TERMINAL_EVENT, handleFocusExisting);
    window.addEventListener(FRIDAY_RENAME_COMPANION_TERMINAL_EVENT, handleRename);
    window.addEventListener(FRIDAY_RENAME_COMPANION_EDITOR_EVENT, handleRenameEditor);
    return () => {
      window.removeEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, handleOpen);
      window.removeEventListener(FRIDAY_TOGGLE_COMPANION_TERMINAL_EVENT, handleToggle);
      window.removeEventListener(FRIDAY_FOCUS_COMPANION_TERMINAL_EVENT, handleFocusExisting);
      window.removeEventListener(FRIDAY_RENAME_COMPANION_TERMINAL_EVENT, handleRename);
      window.removeEventListener(FRIDAY_RENAME_COMPANION_EDITOR_EVENT, handleRenameEditor);
    };
  }, [onOpenChange, openOrFocusTab, selfPeerId]);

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
      const closingTab = tabsRef.current.find((t) => t.id === tabId) ?? null;
      if (shouldKillBackendPty) {
        const kill = killRegistryRef.current.get(tabId);
        kill?.();
      }
      killRegistryRef.current.delete(tabId);
      const next = tabsRef.current.filter((t) => t.id !== tabId);
      tabsRef.current = next;
      setTabs(next);
      if (closingTab?.editorSyncSessionId && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_COMPANION_EDITOR_CLOSED_EVENT, {
            detail: {
              editorSyncSessionId: closingTab.editorSyncSessionId,
              nodeId: closingTab.nodeId,
            },
          }),
        );
      }
      if (next.length === 0) {
        onOpenChange(false);
        setActiveTabId(null);
      } else if (activeTabId === tabId) {
        setActiveTabId(next[next.length - 1].id);
      }
    },
    [activeTabId, onOpenChange],
  );

  const handleEditorExit = useCallback(
    (tab: CompanionTerminalTab, exitCode: number) => {
      if (tab.editorSyncSessionId && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_COMPANION_EDITOR_CLOSED_EVENT, {
            detail: {
              editorSyncSessionId: tab.editorSyncSessionId,
              nodeId: tab.nodeId,
              exitCode,
            },
          }),
        );
      }
      if (exitCode === 0) {
        removeTab(tab.id, false);
      }
    },
    [removeTab],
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
      ? 'fixed inset-y-0 left-0 right-0 md:left-[44px] z-[9450] flex flex-col bg-[var(--surface-rail)]'
      : dockMode === 'right'
        ? 'friday-gba-drawer-right relative z-[9450] flex h-full shrink-0 flex-col border-l border-[var(--surface-hairline)] bg-[var(--surface-rail)]'
        : 'friday-gba-drawer-bottom relative z-[9450] flex w-full shrink-0 flex-col border-t-2 border-[var(--gba-brand)] bg-[var(--surface-rail)]';

  const containerStyle = !open
    ? undefined
    : dockMode === 'fullscreen'
      ? undefined
      : dockMode === 'right'
        ? { width: `${rightWidthPx}px` }
        : { height: `${bottomHeightPct}%` };

  return (
    <section
      ref={sectionRef}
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
              className={`friday-gba-menu friday-gba-step-enter absolute left-0 z-50 min-w-[210px] p-2 ${
                dockMode === 'bottom' ? 'bottom-[calc(100%+6px)]' : 'top-[calc(100%+6px)]'
              }`}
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
            const effectiveSessionId = tab.boundSessionId ?? tab.session?.id;
            const liveBusy =
              !tab.isPlainShell
              && Boolean(
                tab.busy
                  || groupMembers?.some(
                    (m) =>
                      m.alive
                      && m.busy
                      && normalizePeerId(m.nodeId, selfPeerId) === normalizePeerId(tab.nodeId, selfPeerId)
                      && ((effectiveSessionId && m.sessionId === effectiveSessionId)
                        || (tab.agentId && (m as { agentId?: string | null }).agentId === tab.agentId)),
                  ),
              );
            const liveAvatarId =
              tab.avatarPokemonId
              ?? (!tab.isPlainShell
                ? lookupAuthoritativeAvatarPokemonId(
                    {
                      nodeId: tab.nodeId,
                      agentId: tab.agentId,
                      taskId: tab.taskId,
                      sessionId: effectiveSessionId,
                    },
                    agentAvatarIndex,
                  )
                : null);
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
                  onClick={() => {
                    setActiveTabId(tab.id);
                    if (tab.taskId) {
                      onTabFocus?.(tab.taskId, tab.nodeId);
                    }
                  }}
                  className="flex h-full max-w-[168px] items-center gap-1.5 px-2 text-xs font-medium"
                  title={tab.label}
                >
                  {tab.editorSyncSessionId && (
                    <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--gba-blue)]" aria-hidden />
                  )}
                  {!tab.isPlainShell && liveAvatarId && (
                    <img
                      src={`/avatars/pokemon/${liveAvatarId}.png`}
                      alt=""
                      className="h-4 w-4 shrink-0 object-contain [image-rendering:pixelated]"
                    />
                  )}
                  <span className="truncate">{tab.label}</span>
                  {liveBusy && <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />}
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
            onSessionBound={handleTabSessionBound}
            onEditorExit={handleEditorExit}
            onOpenFile={onOpenFile}
            onTabFocus={onTabFocus}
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
