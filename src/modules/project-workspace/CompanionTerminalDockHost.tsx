import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import {
  ChevronDown,
  Maximize2,
  Minimize2,
  PanelBottom,
  PanelRight,
  Plus,
} from 'lucide-react';

import {
  getPokemonAvatarById,
  lookupAuthoritativeAgentMeta,
  lookupAuthoritativeAvatarPokemonId,
  useGroupChatOptional,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import WorkspaceTerminal from '@/modules/project-workspace/WorkspaceTerminal';
import type { TerminalFileLinkTarget } from '@/modules/standalone-shell';
import {
  api as cloudcliApi,
  getFreshAgentsSnapshot,
  subscribeAgentsSnapshot,
} from '@/shared/api';
import { isLocalNode, isRemoteNode, normalizePeerId, toSupportedProvider } from '@/shared/nodeRouting';
import type { LLMProvider, Project, ProjectSession, WorkbenchNodeInfo } from '@/shared/types';
import { ConfirmDialog, PixelBusyMatrix, PixelCloseIcon } from '@/shared/ui';

export const FRIDAY_OPEN_COMPANION_TERMINAL_EVENT = 'friday:open-companion-terminal';
export const FRIDAY_TOGGLE_COMPANION_TERMINAL_EVENT = 'friday:toggle-companion-terminal';
export const FRIDAY_FOCUS_COMPANION_TERMINAL_EVENT = 'friday:focus-companion-terminal';
export const FRIDAY_RENAME_COMPANION_TERMINAL_EVENT = 'friday:rename-companion-terminal';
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
  onOpenFile?: (target: TerminalFileLinkTarget, sourceProject: Project, sourceNodeId?: string) => void;
  onTabFocus?: (taskId: string, nodeId: string) => void;
};

const CompanionTerminalPane = memo(function CompanionTerminalPane({
  tab,
  isVisible,
  onRegisterTabKill,
  onSessionBound,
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
        agentId={tab.isPlainShell ? undefined : tab.agentId}
        initialProvider={tab.provider}
        isPlainShell={tab.isPlainShell}
        command={tab.command ?? null}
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
  resolvedAgentId?: string,
  supersededSessionIds?: ReadonlySet<string>,
): boolean {
  if (tab.isPlainShell) return false;
  if (normalizePeerId(tab.nodeId, selfPeerId) !== normalizedNode) return false;
  const requestedSessionId = detail.sessionId?.trim();
  const requestedProvider = detail.provider ? toSupportedProvider(detail.provider) : null;
  const tabProvider = tab.provider ? toSupportedProvider(tab.provider) : null;
  const targetAgentId = detail.agentId?.trim() || resolvedAgentId?.trim();
  if (requestedSessionId) {
    // Never cross-match tabs belonging to two different known agents.
    if (targetAgentId && tab.agentId && tab.agentId !== targetAgentId) {
      return false;
    }
    // Explicit sessionId uniquely identifies the session: re-selecting the same session under a
    // resolved provider focuses without duplicating, while switching to a new sessionId opens fresh.
    if (tab.session?.id === requestedSessionId || tab.boundSessionId === requestedSessionId) {
      return true;
    }
    // A cold-start tab for the exact same agent & compatible provider adopts its first bound
    // session in place instead of evicting & reopening the live PTY.
    const tabHasSession = Boolean(tab.session?.id || tab.boundSessionId);
    if (
      !tabHasSession
      && targetAgentId
      && tab.agentId === targetAgentId
      && (!requestedProvider || !tabProvider || requestedProvider === tabProvider)
      && !supersededSessionIds?.has(requestedSessionId)
    ) {
      return true;
    }
    return false;
  }
  if (requestedProvider && tabProvider && requestedProvider !== tabProvider) {
    return false;
  }
  return Boolean(targetAgentId && tab.agentId === targetAgentId);
}

type AgentIdentitySnapshot = {
  id: string;
  nodeId?: string | null;
  provider?: string | null;
  sessionId?: string | null;
  name?: string | null;
  workspaceDir?: string | null;
  previousSessionId?: string | null;
};

type ConfirmedAgentState = {
  provider: LLMProvider | null;
  sessionId: string | null;
  supersededSessionIds: Set<string>;
  supersededProvider: LLMProvider | null;
  awaitingSnapshotCatchup: boolean;
};

function makeConfirmedAgentKey(nodeId: string, agentId: string): string {
  return `${nodeId}:${agentId}`;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function resolveShortCompanionNodeBadge(
  nodeId: string,
  nodes: readonly WorkbenchNodeInfo[],
  selfPeerId?: string | null,
): string {
  const normalized = normalizePeerId(nodeId, selfPeerId);
  const matched = nodes.find((n) => normalizePeerId(n.id, selfPeerId) === normalized);
  const platform = (matched?.platform ?? '').trim().toLowerCase();
  if (platform === 'darwin' || platform.includes('mac')) return 'MAC';
  if (platform === 'win32' || platform.startsWith('win')) return 'WIN';
  if (platform === 'linux' || platform.includes('linux')) return 'LNX';

  const hint = `${normalized} ${matched?.displayName ?? ''} ${matched?.name ?? ''}`.toLowerCase();
  if (/\bwin\b|win32|windows|win-/.test(hint)) return 'WIN';
  if (/\blinux\b|\blnx\b|小新|ubuntu|debian/.test(hint)) return 'LNX';
  if (/\bmac\b|macbook|darwin/.test(hint) || isLocalNode(normalized, selfPeerId)) return 'MAC';
  const ascii = (matched?.displayName || normalized).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return ascii.slice(0, 3) || 'REM';
}

function resolveFullCompanionNodeName(
  nodeId: string,
  nodes: readonly WorkbenchNodeInfo[],
  selfPeerId?: string | null,
): string {
  const normalized = normalizePeerId(nodeId, selfPeerId);
  const matched = nodes.find((n) => normalizePeerId(n.id, selfPeerId) === normalized);
  return (
    matched?.displayName?.trim()
    || matched?.name?.trim()
    || (isLocalNode(normalized, selfPeerId) ? '本机' : normalized)
  );
}

function readProjectNodeId(project: Project | null | undefined): string | undefined {
  const raw = project?.nodeId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function isPlaceholderCwd(cwd: string | null | undefined): boolean {
  const trimmed = cwd?.trim() ?? '';
  return !trimmed || trimmed === '.' || trimmed === './';
}

/**
 * Resolves a node-safe Project target for a companion terminal tab.
 * Remote nodes MUST NEVER inherit the local Mac `selectedProject` path (which causes `Invalid project path` on Linux/Win);
 * instead they resolve their own `workbenchRoot` or fall back to `.` for the remote server to resolve safely.
 * Any synthesized/fallback target (i.e. when no explicit real `cwd` was supplied) is flagged with
 * `isFallbackProject: true` so agent WS `init` sends `projectPath: ''` rather than a guessed root.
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
  if (trimmedCwd && !isPlaceholderCwd(trimmedCwd)) {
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
    return { ...resolvedNodeProject, isFallbackProject: true };
  }
  const nodeMatchedProject = projects.find((candidate) => {
    const candidateNode = readProjectNodeId(candidate);
    return Boolean(candidateNode && normalizePeerId(candidateNode, selfPeerId) === normalizedNode);
  });
  if (nodeMatchedProject) {
    return { ...nodeMatchedProject, isFallbackProject: true };
  }
  if (isLocalNode(normalizedNode, selfPeerId)) {
    const selectedNode = readProjectNodeId(selectedProject);
    if (selectedProject && (!selectedNode || isLocalNode(selectedNode, selfPeerId))) {
      return { ...selectedProject, isFallbackProject: true };
    }
    const localFallback = projects.find((candidate) => {
      const candidateNode = readProjectNodeId(candidate);
      return !candidateNode || isLocalNode(candidateNode, selfPeerId);
    });
    if (localFallback) {
      return { ...localFallback, isFallbackProject: true };
    }
  }
  return {
    projectId: `workbench:${normalizedNode}`,
    name: label?.trim() || 'Shell',
    displayName: label?.trim() || 'Shell',
    path: '.',
    fullPath: '.',
    nodeId: normalizedNode,
    isFallbackProject: true,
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
  const [isResizing, setIsResizing] = useState(false);

  const sectionRef = useRef<HTMLElement | null>(null);
  const tabsRef = useRef(tabs);
  const activeTabIdRef = useRef(activeTabId);
  const mruTabOrderRef = useRef<string[]>([]);
  const openRef = useRef(open);
  const dockModeRef = useRef(dockMode);
  const liveAgentsRef = useRef<AgentIdentitySnapshot[]>([]);
  const confirmedAgentStateRef = useRef<Map<string, ConfirmedAgentState>>(new Map());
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
    activeTabIdRef.current = activeTabId;
  }, [activeTabId]);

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

  const touchTabMru = useCallback((tabId: string | null) => {
    if (!tabId) return;
    mruTabOrderRef.current = [tabId, ...mruTabOrderRef.current.filter((id) => id !== tabId)];
  }, []);

  const activateTab = useCallback(
    (tabId: string | null) => {
      activeTabIdRef.current = tabId;
      if (tabId) {
        touchTabMru(tabId);
      }
      setActiveTabId(tabId);
    },
    [touchTabMru],
  );

  const duplicateLabelSet = useMemo(() => {
    const counts = new Map<string, number>();
    for (const tab of tabs) {
      const key = tab.label.trim().toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [key, count] of counts.entries()) {
      if (count > 1) dups.add(key);
    }
    return dups;
  }, [tabs]);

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
          activeNodeId: open && activeTab ? normalizePeerId(activeTab.nodeId, selfPeerId) : null,
          activeAgentId: open && activeTab && !activeTab.isPlainShell ? (activeTab.agentId ?? null) : null,
          activeSessionId:
            open && activeTab && !activeTab.isPlainShell
              ? (activeTab.boundSessionId ?? activeTab.session?.id ?? null)
              : null,
        },
      }),
    );
  }, [activeTab, dockMode, open, selfPeerId]);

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

  const recordConfirmedAgentTransition = useCallback(
    (params: {
      nodeId: string;
      agentId: string;
      provider: LLMProvider | null;
      sessionId: string | null;
      previousSessionId?: string | null;
      previousProvider?: LLMProvider | null;
    }) => {
      const normalizedNode = normalizePeerId(params.nodeId, selfPeerId);
      const cleanAgentId = params.agentId.trim();
      if (!cleanAgentId) return;
      const key = makeConfirmedAgentKey(normalizedNode, cleanAgentId);
      const existing = confirmedAgentStateRef.current.get(key);
      const cachedLive = liveAgentsRef.current.find(
        (candidate) =>
          candidate.id === cleanAgentId
          && normalizePeerId(candidate.nodeId, selfPeerId) === normalizedNode,
      );
      const supersededSessionIds = new Set<string>(existing?.supersededSessionIds ?? []);
      const cleanNewSession = params.sessionId?.trim() || null;

      const addSuperseded = (raw?: string | null) => {
        const clean = raw?.trim();
        if (clean && clean !== cleanNewSession) {
          supersededSessionIds.add(clean);
        }
      };
      addSuperseded(params.previousSessionId);
      addSuperseded(existing?.sessionId);
      addSuperseded(cachedLive?.sessionId);
      if (cleanNewSession) {
        supersededSessionIds.delete(cleanNewSession);
      }

      const priorProvider =
        params.previousProvider
        ?? existing?.provider
        ?? (cachedLive?.provider ? toSupportedProvider(cachedLive.provider) : null);
      const supersededProvider =
        priorProvider && params.provider && priorProvider !== params.provider
          ? priorProvider
          : null;

      confirmedAgentStateRef.current.set(key, {
        provider: params.provider,
        sessionId: cleanNewSession,
        supersededSessionIds,
        supersededProvider,
        awaitingSnapshotCatchup: true,
      });

      // Keep local liveAgentsRef synchronized so subsequent openOrFocusTab lookups see the new state immediately.
      if (cachedLive) {
        liveAgentsRef.current = liveAgentsRef.current.map((candidate) =>
          candidate.id === cleanAgentId
          && normalizePeerId(candidate.nodeId, selfPeerId) === normalizedNode
            ? {
                ...candidate,
                provider: params.provider ?? candidate.provider,
                sessionId: cleanNewSession,
              }
            : candidate,
        );
      }
    },
    [selfPeerId],
  );

  // Bind cold-started agent terminal sessions back to the tab & `api.agents.update` so re-opening reuses the session
  // without mutating `tab.session` (which would change `<StandaloneShell key>` and remount the live PTY).
  // Once first-bound (either on this tab or in authoritative agent state for the same provider), late/competing
  // session IDs are ignored so a stray process can never overwrite the agent's bound session.
  const handleTabSessionBound = useCallback(
    (tabId: string, sessionId: string, provider: string) => {
      const cleanSessionId = sessionId.trim();
      if (!cleanSessionId) return;
      const targetTab = tabsRef.current.find((t) => t.id === tabId);
      if (!targetTab) return;
      const previousSessionId = targetTab.boundSessionId?.trim() || targetTab.session?.id?.trim() || null;
      const supportedProvider = toSupportedProvider(provider, targetTab.provider ?? 'claude');

      if (previousSessionId && previousSessionId !== cleanSessionId) {
        return;
      }

      if (targetTab.agentId) {
        const boundAgentId = targetTab.agentId;
        const targetNodeId = normalizePeerId(targetTab.nodeId, selfPeerId);
        const confirmed = confirmedAgentStateRef.current.get(makeConfirmedAgentKey(targetNodeId, boundAgentId));
        if (confirmed?.supersededSessionIds.has(cleanSessionId)) {
          return;
        }
        const confirmedBoundSession =
          confirmed?.sessionId?.trim()
          && (!confirmed.provider || confirmed.provider === supportedProvider)
            ? confirmed.sessionId.trim()
            : null;
        if (confirmedBoundSession && confirmedBoundSession !== cleanSessionId) {
          return;
        }
        const liveMatch = liveAgentsRef.current.find(
          (candidate) =>
            candidate.id === boundAgentId
            && normalizePeerId(candidate.nodeId, selfPeerId) === targetNodeId,
        );
        const liveProvider = liveMatch?.provider ? toSupportedProvider(liveMatch.provider) : null;
        const liveBoundSession =
          liveMatch?.sessionId?.trim()
          && liveProvider === supportedProvider
            ? liveMatch.sessionId.trim()
            : null;
        if (liveBoundSession && liveBoundSession !== cleanSessionId) {
          return;
        }
      }

      tabsRef.current = tabsRef.current.map((t) =>
        t.id === tabId
          ? { ...t, boundSessionId: cleanSessionId, provider: supportedProvider }
          : t,
      );
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? { ...t, boundSessionId: cleanSessionId, provider: supportedProvider }
            : t,
        ),
      );

      if (targetTab.agentId && previousSessionId !== cleanSessionId) {
        const boundAgentId = targetTab.agentId;
        const targetNodeId = normalizePeerId(targetTab.nodeId, selfPeerId);
        recordConfirmedAgentTransition({
          nodeId: targetNodeId,
          agentId: boundAgentId,
          provider: supportedProvider,
          sessionId: cleanSessionId,
          previousSessionId,
          previousProvider: targetTab.provider ?? null,
        });
        void cloudcliApi.agents
          .update(
            boundAgentId,
            {
              sessionId: cleanSessionId,
              provider: supportedProvider,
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
    [recordConfirmedAgentTransition, selfPeerId],
  );

  const openOrFocusTab = useCallback(
    (detail: OpenCompanionTerminalDetail) => {
      const normalizedNode = normalizePeerId(detail.nodeId ?? activeNodeId, selfPeerId);
      const isPlainShell = detail.isPlainShell ?? (!detail.agentId && !detail.sessionId && !detail.provider);
      const trimmedSessionId = detail.sessionId?.trim() || undefined;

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
      const matchedLiveAgent = !isPlainShell
        ? liveAgentsRef.current.find((candidate) => {
            if (normalizePeerId(candidate.nodeId, selfPeerId) !== normalizedNode) return false;
            const reqAgentId = detail.agentId?.trim();
            if (reqAgentId && candidate.id === reqAgentId) return true;
            if (trimmedSessionId && candidate.sessionId?.trim() === trimmedSessionId) return true;
            if (!reqAgentId && detail.taskId?.trim() && candidate.id === detail.taskId.trim()) return true;
            return false;
          }) ?? null
        : null;
      const resolvedAgentId = !isPlainShell
        ? (detail.agentId?.trim() || authMeta?.id?.trim() || matchedLiveAgent?.id?.trim() || undefined)
        : undefined;

      const confirmedForTarget = resolvedAgentId
        ? confirmedAgentStateRef.current.get(makeConfirmedAgentKey(normalizedNode, resolvedAgentId))
        : undefined;

      // Re-use existing tab when targeting the same node + compatible provider + explicit sessionId (or same agentId).
      if (!isPlainShell) {
        const existing = tabsRef.current.find((tab) =>
          matchesExistingAgentTab(
            tab,
            normalizedNode,
            detail,
            selfPeerId,
            resolvedAgentId,
            confirmedForTarget?.supersededSessionIds,
          ),
        );
        if (existing) {
          const shouldBackfillBoundSession = Boolean(
            trimmedSessionId && !existing.session?.id && !existing.boundSessionId,
          );
          const shouldBackfillAgentId = Boolean(resolvedAgentId && !existing.agentId);
          if (shouldBackfillBoundSession || shouldBackfillAgentId) {
            const patchExisting = (list: CompanionTerminalTab[]) =>
              list.map((tab) =>
                tab.id === existing.id
                  ? {
                      ...tab,
                      ...(shouldBackfillBoundSession ? { boundSessionId: trimmedSessionId } : {}),
                      ...(shouldBackfillAgentId ? { agentId: resolvedAgentId } : {}),
                    }
                  : tab,
              );
            tabsRef.current = patchExisting(tabsRef.current);
            setTabs(patchExisting);
          }
          activateTab(existing.id);
          if (detail.dockMode) onDockModeChange(detail.dockMode);
          onOpenChange(true);
          return;
        }
      }

      seqRef.current += 1;
      const terminalId = `companion-${Date.now()}-${seqRef.current}`;
      const id = isPlainShell
        ? `shell:${normalizedNode}:${terminalId}`
        : `agent:${normalizedNode}:${resolvedAgentId || 'session'}:${trimmedSessionId || terminalId}`;
      const explicitDetailCwd = !isPlaceholderCwd(detail.cwd) ? detail.cwd!.trim() : undefined;
      const liveAgentCwd = !isPlainShell && !explicitDetailCwd && !isPlaceholderCwd(matchedLiveAgent?.workspaceDir)
        ? matchedLiveAgent!.workspaceDir!.trim()
        : undefined;
      const effectiveCwd = explicitDetailCwd ?? liveAgentCwd;
      const useDetailProject = Boolean(detail.project && (!detail.project.isFallbackProject || !effectiveCwd));
      const resolvedNodeProj = !useDetailProject && !effectiveCwd
        ? resolveNodeProject?.(normalizedNode) ?? null
        : null;
      const project =
        useDetailProject && detail.project
          ? detail.project
          : buildFallbackProject(
              normalizedNode,
              effectiveCwd,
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
      const resolvedAvatarId =
        detail.avatarPokemonId
        ?? (!isPlainShell
          ? lookupAuthoritativeAvatarPokemonId(
              {
                nodeId: normalizedNode,
                agentId: resolvedAgentId,
                taskId: detail.taskId,
                sessionId: trimmedSessionId,
              },
              agentAvatarIndex,
            )
          : null);
      const label =
        detail.label?.trim()
        || authMeta?.name?.trim()
        || matchedLiveAgent?.name?.trim()
        || (isPlainShell ? defaultShellLabel : resolvedAgentId || '终端');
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
        agentId: resolvedAgentId,
        cwd: effectiveCwd,
        avatarPokemonId: resolvedAvatarId ?? null,
        label,
        autoFocus: Boolean(detail.focus),
        ...(detail.command ? { command: detail.command } : {}),
      };

      const isStaleDuplicateForSameAgent = (tab: CompanionTerminalTab): boolean =>
        Boolean(
          !isPlainShell
          && resolvedAgentId
          && !tab.isPlainShell
          && tab.agentId === resolvedAgentId
          && normalizePeerId(tab.nodeId, selfPeerId) === normalizedNode,
        );

      for (const tab of tabsRef.current) {
        if (isStaleDuplicateForSameAgent(tab)) {
          killRegistryRef.current.delete(tab.id);
        }
      }

      // Update tabsRef synchronously so rapid same-batch opens deduplicate immediately
      // without waiting for post-render useEffect, and evict any stale tab for the same agent.
      const nextList = [...tabsRef.current.filter((tab) => !isStaleDuplicateForSameAgent(tab)), nextTab];
      tabsRef.current = nextList;
      setTabs((prev) => {
        if (
          !isPlainShell
          && prev.some((tab) =>
            matchesExistingAgentTab(
              tab,
              normalizedNode,
              detail,
              selfPeerId,
              resolvedAgentId,
              confirmedForTarget?.supersededSessionIds,
            ),
          )
        ) {
          return prev;
        }
        return [...prev.filter((tab) => !isStaleDuplicateForSameAgent(tab)), nextTab];
      });
      activateTab(id);
      if (detail.dockMode) {
        onDockModeChange(detail.dockMode);
      }
      onOpenChange(true);
    },
    [
      activateTab,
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

  // Reconcile open companion agent tabs whenever an agent's authoritative provider or sessionId changes
  // (e.g. engine switch via `AgentSwitchProviderModal` or cross-node sync), replacing in-place when a
  // new session is ready or auto-closing when uninitialized so archived CLI tabs never resurrect.
  // Protects confirmed switches and cold-start bindings against late stale snapshots while allowing
  // subsequent legitimate engine switches (including switching back to a prior provider) seamlessly.
  const reconcileTabsWithUpdates = useCallback(
    (updates: readonly AgentIdentitySnapshot[], source: 'explicit-event' | 'snapshot') => {
      if (updates.length === 0) return;

      // Record confirmed transitions for explicit events even if no tab is currently open,
      // and advance/guard snapshot catch-up state per `(nodeId, agentId)`.
      const effectiveUpdates: AgentIdentitySnapshot[] = [];
      for (const u of updates) {
        const cleanId = u.id?.trim();
        const updateNode = normalizePeerId(u.nodeId, selfPeerId);
        const nextProvider = u.provider ? toSupportedProvider(u.provider) : null;
        const hasSessionField = u.sessionId !== undefined;
        const nextSessionId = hasSessionField ? (u.sessionId?.trim() || null) : undefined;

        if (source === 'explicit-event') {
          if (cleanId) {
            const matchingOpenTab = tabsRef.current.find(
              (t) =>
                !t.isPlainShell
                && normalizePeerId(t.nodeId, selfPeerId) === updateNode
                && (t.agentId === cleanId
                  || (!t.agentId && t.taskId === cleanId)
                  || Boolean(
                    u.previousSessionId?.trim()
                    && (t.boundSessionId?.trim() || t.session?.id?.trim()) === u.previousSessionId.trim(),
                  )),
            );
            recordConfirmedAgentTransition({
              nodeId: updateNode,
              agentId: cleanId,
              provider: nextProvider ?? matchingOpenTab?.provider ?? null,
              sessionId: nextSessionId !== undefined
                ? nextSessionId
                : (matchingOpenTab?.boundSessionId?.trim() || matchingOpenTab?.session?.id?.trim() || null),
              previousSessionId:
                u.previousSessionId?.trim()
                || matchingOpenTab?.boundSessionId?.trim()
                || matchingOpenTab?.session?.id?.trim()
                || null,
              previousProvider: matchingOpenTab?.provider ?? null,
            });
          }
          effectiveUpdates.push(u);
          continue;
        }

        // Snapshot path: drop stale snapshots that still carry a superseded sessionId or pre-switch provider.
        if (cleanId) {
          const key = makeConfirmedAgentKey(updateNode, cleanId);
          const confirmed = confirmedAgentStateRef.current.get(key);
          if (confirmed) {
            if (nextSessionId && confirmed.supersededSessionIds.has(nextSessionId)) {
              // Late snapshot still pointing to an explicitly archived/superseded session -> ignore!
              continue;
            }
            const providerMatchesConfirmed = !confirmed.provider || !nextProvider || nextProvider === confirmed.provider;
            const sessionMatchesConfirmed =
              confirmed.sessionId === null
                ? nextSessionId === null
                : nextSessionId === confirmed.sessionId;
            if (providerMatchesConfirmed && sessionMatchesConfirmed) {
              // Snapshot caught up to our confirmed state; lift catch-up hold so future switches apply freely.
              confirmed.awaitingSnapshotCatchup = false;
              confirmed.supersededProvider = null;
            } else if (
              confirmed.awaitingSnapshotCatchup
              && !nextSessionId
              && confirmed.supersededProvider
              && nextProvider === confirmed.supersededProvider
            ) {
              // Late pre-switch sessionless snapshot for the old provider before catch-up -> ignore!
              continue;
            } else if (
              nextSessionId
              && !confirmed.supersededSessionIds.has(nextSessionId)
            ) {
              // Legitimate newer state from another client/node (brand-new non-superseded sessionId) -> accept and advance!
              confirmed.provider = nextProvider ?? confirmed.provider;
              confirmed.sessionId = nextSessionId;
              confirmed.awaitingSnapshotCatchup = false;
              confirmed.supersededProvider = null;
            } else if (!confirmed.awaitingSnapshotCatchup) {
              // Post-catchup legitimate switch (e.g. switched back to prior provider with sessionId=null) -> accept!
              if (confirmed.sessionId && confirmed.sessionId !== nextSessionId) {
                confirmed.supersededSessionIds.add(confirmed.sessionId);
              }
              confirmed.provider = nextProvider ?? confirmed.provider;
              confirmed.sessionId = nextSessionId ?? null;
              confirmed.supersededProvider = null;
            }
          }
        }
        effectiveUpdates.push(u);
      }

      if (effectiveUpdates.length === 0 || tabsRef.current.length === 0) return;

      const currentTabs = tabsRef.current;
      let mutated = false;
      let nextActiveId = activeTabIdRef.current;
      const nextTabs: CompanionTerminalTab[] = [];

      for (let tabIndex = 0; tabIndex < currentTabs.length; tabIndex += 1) {
        const tab = currentTabs[tabIndex];
        if (tab.isPlainShell) {
          nextTabs.push(tab);
          continue;
        }
        const tabNode = normalizePeerId(tab.nodeId, selfPeerId);
        const tabSessionId = tab.boundSessionId?.trim() || tab.session?.id?.trim() || null;
        const tabProvider = tab.provider ? toSupportedProvider(tab.provider) : null;
        const matched = effectiveUpdates.find((u) => {
          const updateNode = u.nodeId ? normalizePeerId(u.nodeId, selfPeerId) : null;
          if (updateNode && updateNode !== tabNode) return false;
          const cleanId = u.id?.trim();
          if (cleanId && tab.agentId && tab.agentId !== cleanId) return false;
          if (cleanId && tab.agentId && tab.agentId === cleanId) return true;
          if (cleanId && !tab.agentId && tab.taskId && tab.taskId === cleanId) return true;
          if (!tab.agentId && tabSessionId && u.sessionId?.trim() === tabSessionId) return true;
          const prevSess = u.previousSessionId?.trim();
          if (prevSess && tabSessionId && prevSess === tabSessionId) return true;
          return false;
        });

        if (!matched) {
          nextTabs.push(tab);
          continue;
        }

        const nextProvider = matched.provider ? toSupportedProvider(matched.provider) : null;
        const hasAuthoritativeSessionField = matched.sessionId !== undefined;
        const nextSessionId = hasAuthoritativeSessionField
          ? (matched.sessionId?.trim() || null)
          : tabSessionId;
        const providerChanged = Boolean(nextProvider && tabProvider && nextProvider !== tabProvider);
        const sessionChanged = Boolean(nextSessionId && tabSessionId && nextSessionId !== tabSessionId);
        const previousSessionInvalidated = Boolean(
          matched.previousSessionId?.trim()
          && tabSessionId
          && matched.previousSessionId.trim() === tabSessionId
          && nextSessionId !== tabSessionId,
        );
        const isStale = providerChanged || sessionChanged || previousSessionInvalidated;

        if (!isStale) {
          // Backfill resolved `agentId` (if opened via sessionId only) and first-bound `boundSessionId`
          // (if a cold-start tab just received its authoritative sessionId) without mutating `tab.session`
          // so the live `<StandaloneShell>` never remounts.
          const nextBackfillAgentId = !tab.agentId && matched.id?.trim() ? matched.id.trim() : null;
          const nextBackfillBoundSession = !tabSessionId && nextSessionId ? nextSessionId : null;
          if (nextBackfillAgentId || nextBackfillBoundSession) {
            mutated = true;
            nextTabs.push({
              ...tab,
              ...(nextBackfillAgentId ? { agentId: nextBackfillAgentId } : {}),
              ...(nextBackfillBoundSession ? { boundSessionId: nextBackfillBoundSession } : {}),
            });
          } else {
            nextTabs.push(tab);
          }
          continue;
        }

        mutated = true;
        killRegistryRef.current.delete(tab.id);

        if (nextSessionId) {
          seqRef.current += 1;
          const resolvedAgentId = tab.agentId || matched.id?.trim() || undefined;
          const nextEffectiveProvider = nextProvider ?? tab.provider;
          const nextLabel = matched.name?.trim() || tab.label;
          const replacementId = `agent:${tabNode}:${resolvedAgentId || 'session'}:${nextSessionId}`;
          if (
            nextTabs.some((existing) => existing.id === replacementId)
            || currentTabs.some((existing, idx) => idx > tabIndex && existing.id === replacementId)
          ) {
            if (nextActiveId === tab.id) {
              nextActiveId = replacementId;
            }
            continue;
          }
          const replacementTerminalId = `companion-${Date.now()}-${seqRef.current}`;
          const replacementTab: CompanionTerminalTab = {
            ...tab,
            id: replacementId,
            terminalId: replacementTerminalId,
            agentId: resolvedAgentId,
            provider: nextEffectiveProvider,
            label: nextLabel,
            boundSessionId: undefined,
            session: {
              ...(tab.session ?? {
                id: nextSessionId,
                title: nextLabel,
                summary: nextLabel,
              }),
              id: nextSessionId,
              title: nextLabel,
              summary: nextLabel,
              provider: nextEffectiveProvider,
              __provider: nextEffectiveProvider,
            },
          };
          nextTabs.push(replacementTab);
          mruTabOrderRef.current = mruTabOrderRef.current.map((id) =>
            id === tab.id ? replacementId : id,
          );
          if (nextActiveId === tab.id) {
            nextActiveId = replacementId;
          }
        } else if (nextActiveId === tab.id) {
          nextActiveId = null;
        }
      }

      if (!mutated) return;

      tabsRef.current = nextTabs;
      mruTabOrderRef.current = mruTabOrderRef.current.filter((id) =>
        nextTabs.some((t) => t.id === id),
      );
      setTabs(nextTabs);
      if (nextTabs.length === 0) {
        activateTab(null);
        onOpenChange(false);
      } else if (!nextActiveId || !nextTabs.some((t) => t.id === nextActiveId)) {
        const mruFallback = mruTabOrderRef.current.find((id) => nextTabs.some((t) => t.id === id));
        const fallbackId = mruFallback ?? nextTabs[nextTabs.length - 1].id;
        activateTab(fallbackId);
      } else if (nextActiveId !== activeTabIdRef.current) {
        activateTab(nextActiveId);
      }
    },
    [activateTab, onOpenChange, recordConfirmedAgentTransition, selfPeerId],
  );

  useEffect(() => {
    const normalizeSnapshotList = (agents: unknown): AgentIdentitySnapshot[] => {
      if (!Array.isArray(agents)) return [];
      const list: AgentIdentitySnapshot[] = [];
      for (const raw of agents) {
        if (!raw || typeof raw !== 'object') continue;
        const rec = raw as Record<string, unknown>;
        if (typeof rec.id !== 'string' || !rec.id.trim()) continue;
        list.push({
          id: rec.id.trim(),
          nodeId: typeof rec.nodeId === 'string' ? rec.nodeId : null,
          provider: typeof rec.provider === 'string' ? rec.provider : null,
          sessionId: rec.sessionId === null ? null : typeof rec.sessionId === 'string' ? rec.sessionId : undefined,
          name: typeof rec.name === 'string' ? rec.name : null,
          workspaceDir: typeof rec.workspaceDir === 'string' && rec.workspaceDir.trim() ? rec.workspaceDir.trim() : null,
        });
      }
      return list;
    };

    if (typeof getFreshAgentsSnapshot === 'function') {
      const initial = normalizeSnapshotList(getFreshAgentsSnapshot());
      if (initial.length > 0) {
        liveAgentsRef.current = initial;
      }
    }

    const unsubscribe = typeof subscribeAgentsSnapshot === 'function'
      ? subscribeAgentsSnapshot((agents) => {
          const normalized = normalizeSnapshotList(agents);
          const guardedLive = normalized.map((entry) => {
            const normNode = normalizePeerId(entry.nodeId, selfPeerId);
            const confirmed = confirmedAgentStateRef.current.get(makeConfirmedAgentKey(normNode, entry.id));
            if (!confirmed) return entry;
            const entrySession = entry.sessionId?.trim() || null;
            const entryProvider = entry.provider ? toSupportedProvider(entry.provider) : null;
            const isSupersededSession = Boolean(entrySession && confirmed.supersededSessionIds.has(entrySession));
            const isStalePreSwitchSessionless = Boolean(
              confirmed.awaitingSnapshotCatchup
              && !entrySession
              && confirmed.supersededProvider
              && entryProvider === confirmed.supersededProvider,
            );
            if (isSupersededSession || isStalePreSwitchSessionless) {
              return {
                ...entry,
                provider: confirmed.provider ?? entry.provider,
                sessionId: confirmed.sessionId,
              };
            }
            return entry;
          });
          liveAgentsRef.current = guardedLive;
          reconcileTabsWithUpdates(normalized, 'snapshot');
        })
      : undefined;

    const handleAgentsChanged = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          agentId?: string | null;
          nodeId?: string | null;
          provider?: string | null;
          sessionId?: string | null;
          previousSessionId?: string | null;
          name?: string | null;
        } | undefined>
      ).detail;
      // Only reconcile open tabs when the event carries explicit provider/session identity changes.
      // Invalidation-only notifications (e.g. `{ agentId: 'other-person' }` or post-bind pings)
      // must NEVER replay potentially stale cached snapshots onto live terminal tabs.
      if (
        detail
        && typeof detail.agentId === 'string'
        && detail.agentId.trim()
        && (detail.provider !== undefined || detail.sessionId !== undefined || detail.previousSessionId !== undefined)
      ) {
        reconcileTabsWithUpdates(
          [
            {
              id: detail.agentId.trim(),
              nodeId: typeof detail.nodeId === 'string' ? detail.nodeId : null,
              provider: typeof detail.provider === 'string' ? detail.provider : null,
              sessionId: detail.sessionId === null ? null : typeof detail.sessionId === 'string' ? detail.sessionId : undefined,
              previousSessionId: typeof detail.previousSessionId === 'string' ? detail.previousSessionId : null,
              name: typeof detail.name === 'string' ? detail.name : null,
            },
          ],
          'explicit-event',
        );
      }
    };

    window.addEventListener('friday:agents-changed', handleAgentsChanged);
    window.addEventListener('friday:agents-updated', handleAgentsChanged);
    return () => {
      unsubscribe?.();
      window.removeEventListener('friday:agents-changed', handleAgentsChanged);
      window.removeEventListener('friday:agents-updated', handleAgentsChanged);
    };
  }, [reconcileTabsWithUpdates]);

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
    window.addEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, handleOpen);
    window.addEventListener(FRIDAY_TOGGLE_COMPANION_TERMINAL_EVENT, handleToggle);
    window.addEventListener(FRIDAY_FOCUS_COMPANION_TERMINAL_EVENT, handleFocusExisting);
    window.addEventListener(FRIDAY_RENAME_COMPANION_TERMINAL_EVENT, handleRename);
    return () => {
      window.removeEventListener(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, handleOpen);
      window.removeEventListener(FRIDAY_TOGGLE_COMPANION_TERMINAL_EVENT, handleToggle);
      window.removeEventListener(FRIDAY_FOCUS_COMPANION_TERMINAL_EVENT, handleFocusExisting);
      window.removeEventListener(FRIDAY_RENAME_COMPANION_TERMINAL_EVENT, handleRename);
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
      if (shouldKillBackendPty) {
        const kill = killRegistryRef.current.get(tabId);
        kill?.();
      }
      killRegistryRef.current.delete(tabId);
      const closedIndex = tabsRef.current.findIndex((t) => t.id === tabId);
      const next = tabsRef.current.filter((t) => t.id !== tabId);
      tabsRef.current = next;
      mruTabOrderRef.current = mruTabOrderRef.current.filter(
        (id) => id !== tabId && next.some((t) => t.id === id),
      );
      setTabs(next);
      if (next.length === 0) {
        onOpenChange(false);
        activateTab(null);
      } else if (activeTabIdRef.current === tabId) {
        // UX-07: Prefer returning to the most recently used surviving tab; fall back to adjacent neighbor.
        const mruCandidate = mruTabOrderRef.current.find((id) => next.some((t) => t.id === id));
        const neighborIndex = closedIndex >= 0 ? Math.min(closedIndex, next.length - 1) : next.length - 1;
        const fallbackId = mruCandidate ?? next[neighborIndex]?.id ?? next[next.length - 1].id;
        activateTab(fallbackId);
      }
    },
    [activateTab, onOpenChange],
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
    setIsResizing(true);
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
    setIsResizing(false);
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
        : 'friday-gba-drawer-bottom relative z-[9450] flex w-full shrink-0 flex-col border-t border-[var(--surface-hairline)] bg-[var(--surface-rail)]';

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
      {/* Drag resize handle: neutral hairline at rest, brand-blue highlight only on hover or drag */}
      {open && dockMode !== 'fullscreen' && (
        <div
          role="separator"
          aria-orientation={dockMode === 'bottom' ? 'horizontal' : 'vertical'}
          aria-label="调整终端尺寸"
          data-testid="companion-resize-handle"
          data-resizing={isResizing ? 'true' : 'false'}
          onPointerDown={handleResizeStart}
          onPointerMove={handleResizeMove}
          onPointerUp={handleResizeEnd}
          onPointerCancel={handleResizeEnd}
          className={
            dockMode === 'bottom'
              ? 'group/resize absolute inset-x-0 -top-1 z-30 flex h-2 cursor-ns-resize items-center'
              : 'group/resize absolute inset-y-0 -left-1 z-30 flex w-2 cursor-ew-resize justify-center'
          }
        >
          <div
            className={
              dockMode === 'bottom'
                ? `h-[2px] w-full transition-colors ${
                    isResizing
                      ? 'bg-[var(--gba-brand)]'
                      : 'bg-transparent group-hover/resize:bg-[var(--gba-brand)]'
                  }`
                : `h-full w-[2px] transition-colors ${
                    isResizing
                      ? 'bg-[var(--gba-brand)]'
                      : 'bg-transparent group-hover/resize:bg-[var(--gba-brand)]'
                  }`
            }
          />
        </div>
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
              (!tab.isPlainShell
                ? lookupAuthoritativeAvatarPokemonId(
                    {
                      nodeId: tab.nodeId,
                      agentId: tab.agentId,
                      taskId: tab.taskId,
                      sessionId: effectiveSessionId,
                    },
                    agentAvatarIndex,
                  )
                : null)
              ?? tab.avatarPokemonId;
            const liveAvatarSrc = liveAvatarId ? (getPokemonAvatarById(liveAvatarId)?.src ?? null) : null;
            const isDuplicateLabel = duplicateLabelSet.has(tab.label.trim().toLowerCase());
            const shortNodeBadge = isDuplicateLabel
              ? resolveShortCompanionNodeBadge(tab.nodeId, nodes, selfPeerId)
              : null;
            const fullNodeName = resolveFullCompanionNodeName(tab.nodeId, nodes, selfPeerId);
            const tabTooltip = isDuplicateLabel || onlineNodes.length > 1
              ? `${tab.label} · ${fullNodeName}`
              : tab.label;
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
                    activateTab(tab.id);
                    if (tab.taskId) {
                      onTabFocus?.(tab.taskId, tab.nodeId);
                    }
                  }}
                  className={`flex h-full items-center gap-1.5 px-2 text-xs font-medium ${
                    isDuplicateLabel ? 'max-w-[208px]' : 'max-w-[168px]'
                  }`}
                  title={tabTooltip}
                >
                  {!tab.isPlainShell && liveAvatarSrc && (
                    <img
                      src={liveAvatarSrc}
                      alt=""
                      className="h-4 w-4 shrink-0 object-contain [image-rendering:pixelated]"
                    />
                  )}
                  <span className="truncate">{tab.label}</span>
                  {shortNodeBadge && (
                    <span
                      data-testid={`companion-tab-node-badge-${tab.id}`}
                      className="font-pixel shrink-0 bg-[var(--surface-active)] px-1 py-0.5 text-[9px] font-medium uppercase leading-none text-muted-foreground [clip-path:var(--gba-cut-sm)]"
                    >
                      {shortNodeBadge}
                    </span>
                  )}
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
