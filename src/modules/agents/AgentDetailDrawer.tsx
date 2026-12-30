import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  RotateCcw,
} from 'lucide-react';

import { getPokemonDexMeta } from '@shared/pokemonDexData';
import { hasDualMegaForms, hasPokemonShinyForm } from '@shared/pokemonMega';
import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import { AgentHeroCard, MAX_HERO_CARD_HEIGHT } from '@/modules/agents/components/AgentHeroCard';
import { AgentRuntimeControlCard } from '@/modules/agents/components/AgentRuntimeControlCard';
import PokemonEvolutionModal from '@/modules/agents/PokemonEvolutionModal';
import {
  formatCompactTokens,
  normalizeSessionHistoryList,
  resolveAgentLiveStatus,
  resolveAgentPokemonSpec,
  resolveAgentProgression,
  type AgentProjectStatus,
  type AgentRecord,
  type AgentSessionHistoryEntry,
  type PokemonEvolutionEdge,
  type ProjectMemberRole,
} from '@/modules/agents/types';
import {
  asFullAgentProfile,
  fetchAgentProfile,
  normalizeRemoteAgentRecord,
  type AgentDocumentFilename,
  type AgentFullProfileRecord,
} from '@/modules/agents/utils/agentTemplatesApi';
import {
  getPokemonChineseName,
  PokemonAvatarPickerModal,
  type ParticipantLiveStatus,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import * as sharedApi from '@/shared/api';
import { api } from '@/shared/api';
import { useBusySessionIdSetOptional } from '@/shared/context/SessionProtectionContext';
import {
  ACTIVE_DOCK_PANEL_EVENT,
  parseActiveDockPanelEvent,
} from '@/shared/hooks/useActiveDockPanel';
import {
  getMegaVariantKey,
  resolveActiveAgentMegaForm,
  setPreferredMegaVariant,
  setPreferredShinyVariant,
  useMegaVariantMap,
  useShinyVariantMap,
} from '@/shared/megaVariantStore';
import {
  formatPlatformBadge,
  FRIDAY_SYNC_DELTA_EVENT,
  isLocalNode,
  isRemoteNode,
  normalizePeerId,
  toSupportedProvider,
  withNodeApiPrefix,
  type PlatformBadge,
} from '@/shared/nodeRouting';
import {
  fetchAndCacheNodeProviderProbes,
  getNodeProviderProbes,
  useProviderProbesVersion,
} from '@/shared/providerProbesStore';
import type { SyncDeltaEvent } from '@shared/sync-contract';
import {
  getProviderDisplayLabel,
  LLMProviderLogo,
  PixelBusyMatrix,
} from '@/shared/ui';

export type AgentDetailDrawerProps = {
  agent: AgentRecord | null;
  open: boolean;
  onClose: () => void;
  onOpenTerminal: (agent: AgentRecord) => void;
  onOpenDm?: (agent: AgentRecord) => void;
  onOpenWorkspace: (agent: AgentRecord) => void;
  onOpenFile?: (agent: AgentRecord, filename: AgentDocumentFilename) => void;
  onSelectProject?: (projectId: string, projectNodeId: string) => void;
  onEditAgent?: (agent: AgentRecord) => void;
  /** When true (host Workbench tab inactive), hides the portaled full-page drawer without closing or clearing state. */
  hidden?: boolean;
};

const DOC_TABS: ReadonlyArray<{ filename: AgentDocumentFilename; label: string }> = [
  { filename: 'AGENTS.md', label: 'AGENTS.md' },
  { filename: 'memory.md', label: 'memory.md' },
];

function extractResponsibilityFromAgentsMd(markdown: string): string {
  const extractByHeading = (headingPattern: RegExp): string => {
    const lines = markdown.split(/\r?\n/);
    let capturing = false;
    const collected: string[] = [];
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (/^#{1,3}\s+/.test(trimmed)) {
        if (capturing) break;
        if (headingPattern.test(trimmed)) {
          capturing = true;
        }
        continue;
      }
      if (!capturing) continue;
      if (!trimmed || trimmed.startsWith('<!--') || trimmed.endsWith('-->') || trimmed === '---') {
        continue;
      }
      const cleaned = trimmed
        .replace(/^[-*+]\s+/, '')
        .replace(/^\d+\.\s+/, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .trim();
      if (cleaned) collected.push(cleaned);
      if (collected.join(' ').length >= 260) break;
    }
    return collected.join('\n').trim();
  };

  return extractByHeading(/^#{1,3}\s+(?:(?:个人)?补充说明|个人说明|个人简介)/);
}

const STATUS_BADGE_META: Record<
  AgentProjectStatus,
  { label: string; className: string }
> = {
  todo: {
    label: '待办',
    className: 'bg-[var(--surface-active)] text-muted-foreground',
  },
  in_progress: {
    label: '进行中',
    className: 'bg-[color-mix(in_srgb,var(--gba-blue)_15%,transparent)] text-primary dark:text-[var(--gba-blue)]',
  },
  in_review: {
    label: '待验收',
    className: 'bg-[var(--gba-warm)] text-[var(--gba-gold-text)]',
  },
  done: {
    label: '已完成',
    className: 'bg-emerald-500/15 text-[var(--gba-green)]',
  },
  archived: {
    label: '已归档',
    className: 'bg-[var(--surface-active)] text-muted-foreground',
  },
};

function getMemberRoleLabel(role: ProjectMemberRole): string {
  const normalized = String(role || '').toLowerCase();
  if (normalized === 'pm') return 'PM';
  if (normalized === 'dev') return '开发';
  if (normalized === 'qa') return '验收';
  if (normalized === 'ops') return '运维';
  if (normalized === 'member' || !normalized) return '成员';
  return role;
}

function getPlatformTag(agent: AgentRecord, nodePlatform?: string | null, selfPeerId?: string): PlatformBadge {
  return formatPlatformBadge(nodePlatform, isRemoteNode(agent.nodeId, selfPeerId));
}

function formatHistoryTimestamp(iso?: string | null): string {
  if (!iso) return '—';
  const trimmed = iso.trim();
  if (!trimmed) return '—';
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return trimmed.slice(0, 16);
  const year = parsed.getFullYear();
  const month = String(parsed.getMonth() + 1).padStart(2, '0');
  const day = String(parsed.getDate()).padStart(2, '0');
  const hours = String(parsed.getHours()).padStart(2, '0');
  const minutes = String(parsed.getMinutes()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

function getSwitchReasonLabel(reason: string): string {
  const normalized = reason.trim().toLowerCase();
  if (normalized === 'manual_reset') return '重置会话';
  if (normalized === 'engine_switch') return '切换引擎';
  return normalized || '会话归档';
}

function formatShortDate(iso?: string | null): string {
  if (!iso) return '';
  const trimmed = iso.trim();
  if (!trimmed) return '';
  const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return trimmed;
  return parsed.toISOString().slice(0, 10);
}

function mergeRemoteProjectLists<T extends { projectId: string; projectNodeId: string }>(
  fetchedList: T[] | undefined,
  baseList: T[] | undefined,
  agentNodeId: string,
  selfPeerId?: string,
): T[] | undefined {
  if (!fetchedList) return baseList;
  if (!isRemoteNode(agentNodeId, selfPeerId) || !baseList || baseList.length === 0) {
    return fetchedList;
  }
  const merged = [...fetchedList];
  const seen = new Set(
    merged.map((item) => `${normalizePeerId(item.projectNodeId, selfPeerId)}:${item.projectId}`),
  );
  for (const item of baseList) {
    // Keep cross-node project memberships mirrored locally by `GET /api/agents?scope=all`
    // that the remote node's single-agent detail endpoint may not enumerate.
    if (!isRemoteNode(item.projectNodeId, selfPeerId)) {
      const key = `${normalizePeerId(item.projectNodeId, selfPeerId)}:${item.projectId}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(item);
      }
    }
  }
  return merged;
}

type AgentDetailDrawerContentProps = Omit<AgentDetailDrawerProps, 'agent' | 'open'> & {
  agent: AgentRecord;
  hidden?: boolean;
};

function AgentDetailDrawerContent({
  agent,
  hidden = false,
  onClose,
  onOpenTerminal,
  onOpenDm,
  onOpenWorkspace,
  onOpenFile,
  onSelectProject,
  onEditAgent,
}: AgentDetailDrawerContentProps) {
  const agentsCtx = useAgentsOptional();
  const busySessionIds = useBusySessionIdSetOptional();
  const { nodes, selfPeerId, isNodeOffline: contextIsNodeOffline } = useNodes();
  const isNodeOffline = useCallback(
    (targetId?: string | null): boolean => {
      if (typeof contextIsNodeOffline === 'function') return contextIsNodeOffline(targetId);
      const norm = normalizePeerId(targetId, selfPeerId);
      const matched = nodes.find((n) => normalizePeerId(n.id, selfPeerId) === norm);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
    [contextIsNodeOffline, nodes, selfPeerId],
  );

  const [activeTab, setActiveTab] = useState<'profile' | 'projects' | 'history'>('profile');
  const [fetchedProfile, setFetchedProfile] = useState<AgentFullProfileRecord | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(true);
  const [archivedOpen, setArchivedOpen] = useState(true);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [resettingSession, setResettingSession] = useState(false);
  const [updatingRuntime, setUpdatingRuntime] = useState(false);
  const [pokemonPickerOpen, setPokemonPickerOpen] = useState(false);
  const [sessionHistory, setSessionHistory] = useState<AgentSessionHistoryEntry[]>([]);
  const [loadingSessionHistory, setLoadingSessionHistory] = useState(false);
  const [sessionHistoryError, setSessionHistoryError] = useState<string | null>(null);
  const [sessionHistoryVersion, setSessionHistoryVersion] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [agentsMdResponsibility, setAgentsMdResponsibility] = useState<string | null>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const runtimeCardWrapRef = useRef<HTMLDivElement | null>(null);
  const lastOpenedDocRef = useRef<AgentDocumentFilename | null>(null);
  const wasHiddenRef = useRef<boolean>(hidden);
  const [heroMaxCardHeight, setHeroMaxCardHeight] = useState<number>(MAX_HERO_CARD_HEIGHT);
  const [isCompactScrollViewport, setIsCompactScrollViewport] = useState(false);

  useLayoutEffect(() => {
    if (hidden) return undefined;
    const el = scrollViewportRef.current;
    if (!el) return undefined;
    const syncMaxHeight = () => {
      const viewportH = el.clientHeight;
      if (viewportH <= 0) return;
      const compact = viewportH < 640;
      const verticalPad = compact ? 24 : 56; // py-3 on short windows; py-7 on standard desktop
      const measuredRuntimeH = runtimeCardWrapRef.current?.offsetHeight ?? 0;
      const fallbackRuntimeH = 82 + (runtimeError ? 36 : 0);
      const runtimeCardReserve = (measuredRuntimeH > 0 ? measuredRuntimeH : fallbackRuntimeH) + 10;
      const minHeroCardH = compact ? 420 : 490;
      const nextCap = Math.min(
        MAX_HERO_CARD_HEIGHT,
        Math.max(minHeroCardH, Math.floor(viewportH - verticalPad - runtimeCardReserve)),
      );
      setIsCompactScrollViewport((prev) => (prev === compact ? prev : compact));
      setHeroMaxCardHeight((prev) => (prev === nextCap ? prev : nextCap));
    };
    syncMaxHeight();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(syncMaxHeight);
    observer.observe(el);
    const runtimeCardEl = runtimeCardWrapRef.current;
    if (runtimeCardEl) {
      observer.observe(runtimeCardEl);
    }
    return () => observer.disconnect();
  }, [hidden, runtimeError]);

  const [evolutionModal, setEvolutionModal] = useState<{
    evolutions: readonly PokemonEvolutionEdge[];
    previewOnly: boolean;
  } | null>(null);

  const nodeId = normalizePeerId(agent.nodeId, selfPeerId);
  const agentNodeOffline = isNodeOffline(nodeId);
  const providerProbesVersion = useProviderProbesVersion();
  const megaVariantMap = useMegaVariantMap();
  const shinyVariantMap = useShinyVariantMap();
  const nodeProviderProbes = useMemo(
    () => (agentNodeOffline ? [] : getNodeProviderProbes(nodeId)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agentNodeOffline, nodeId, providerProbesVersion],
  );

  useEffect(() => {
    setRuntimeError(null);
  }, [agent.id, nodeId]);

  const effectiveAgentProvider = fetchedProfile?.provider ?? agent.provider;
  useEffect(() => {
    if (hidden || agentNodeOffline) return;
    void fetchAndCacheNodeProviderProbes(nodeId, selfPeerId, {
      retryEmptyProvider: effectiveAgentProvider,
    });
  }, [agentNodeOffline, effectiveAgentProvider, hidden, nodeId, selfPeerId]);
  const liveAgentFromContext = useMemo(() => {
    if (!agentsCtx?.agents || agentsCtx.agents.length === 0) return null;
    return (
      agentsCtx.agents.find(
        (candidate) => candidate.id === agent.id && normalizePeerId(candidate.nodeId, selfPeerId) === nodeId,
      ) ?? null
    );
  }, [agent.id, agentsCtx?.agents, nodeId, selfPeerId]);

  // If the viewed agent was permanently deleted elsewhere (e.g. from another node), close the stale drawer immediately.
  useEffect(() => {
    if (!agentsCtx || agentsCtx.isLoading || agentsCtx.agents.length === 0) return;
    if (!liveAgentFromContext) {
      onClose();
    }
  }, [agentsCtx, liveAgentFromContext, onClose]);

  // Restore focus to the original personal document button only when returning from a document view
  // (skip if the user intentionally focused the left rail or companion terminal).
  useLayoutEffect(() => {
    const wasHidden = wasHiddenRef.current;
    wasHiddenRef.current = hidden;
    if (!wasHidden || hidden) return undefined;

    const docToRestore = lastOpenedDocRef.current;
    lastOpenedDocRef.current = null;
    if (!docToRestore) return undefined;

    const focusDocButton = (onlyIfBodyFocus: boolean) => {
      const drawerEl = drawerRef.current;
      if (!drawerEl) return;
      const active = document.activeElement as HTMLElement | null;
      if (active) {
        if (drawerEl.contains(active)) return;
        if (active.closest('[data-testid^="rail-"], [data-testid="companion-terminal-dock"], .xterm')) {
          return;
        }
        if (onlyIfBodyFocus && active !== document.body && active !== document.documentElement) {
          return;
        }
      }
      const target = drawerEl.querySelector<HTMLElement>(
        `[data-testid="agent-drawer-doc-open-${docToRestore}"]`,
      );
      if (target && !target.hasAttribute('disabled')) {
        target.focus();
      }
    };

    focusDocButton(false);
    const rafId = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame(() => focusDocButton(true))
      : null;
    return () => {
      if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [hidden]);

  // Close on Escape key & keep Tab cycling inside the modal dialog (leaving Left Rail & Companion Terminal unaffected).
  useEffect(() => {
    if (hidden) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Tab' && !event.defaultPrevented && !evolutionModal && !pokemonPickerOpen) {
        const drawerEl = drawerRef.current;
        const active = document.activeElement as HTMLElement | null;
        if (drawerEl && active && drawerEl.contains(active)) {
          const focusables = Array.from(
            drawerEl.querySelectorAll<HTMLElement>(
              'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])',
            ),
          ).filter((el) => !el.closest('[hidden], .hidden'));
          if (focusables.length > 0) {
            const first = focusables[0]!;
            const last = focusables[focusables.length - 1]!;
            if (!event.shiftKey && active === last) {
              event.preventDefault();
              first.focus();
              return;
            }
            if (event.shiftKey && active === first) {
              event.preventDefault();
              last.focus();
              return;
            }
          }
        }
        return;
      }
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('[data-escape-layer="friday-select"]')) return;
      if (moreMenuOpen) {
        event.preventDefault();
        event.stopPropagation();
        setMoreMenuOpen(false);
        return;
      }
      if (!evolutionModal && !pokemonPickerOpen) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [evolutionModal, hidden, moreMenuOpen, onClose, pokemonPickerOpen]);

  useEffect(() => {
    if (!moreMenuOpen) return undefined;
    const handleMouseDown = (event: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(event.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    return () => document.removeEventListener('mousedown', handleMouseDown);
  }, [moreMenuOpen]);

  // Read the employee’s own introduction from their workspace document.
  useEffect(() => {
    let fetchFn: ((url: string) => Promise<Response>) | undefined;
    try {
      fetchFn = (sharedApi as { authenticatedFetch?: (url: string) => Promise<Response> }).authenticatedFetch;
    } catch {
      fetchFn = undefined;
    }
    if (agentNodeOffline || typeof fetchFn !== 'function') {
      setAgentsMdResponsibility(null);
      return undefined;
    }
    let cancelled = false;
    const remoteNode = isLocalNode(nodeId, selfPeerId) ? undefined : nodeId;
    void Promise.resolve(
      fetchFn(
        withNodeApiPrefix(`/api/agents/${encodeURIComponent(agent.id)}/files/AGENTS.md`, remoteNode),
      ),
    )
      .then(async (response) => {
        if (cancelled || !response?.ok) return;
        const payload = (await response.json().catch(() => null)) as { content?: unknown } | null;
        if (cancelled || typeof payload?.content !== 'string') return;
        const extracted = extractResponsibilityFromAgentsMd(payload.content);
        setAgentsMdResponsibility(extracted || null);
      })
      .catch(() => {
        // Offline profiles show a placeholder when no personal introduction is available.
      });
    return () => {
      cancelled = true;
    };
  }, [agent.id, agentNodeOffline, nodeId, selfPeerId]);

  // Lazily fetch archived engine & session history when the History tab is opened or refreshed.
  useEffect(() => {
    if (activeTab !== 'history') return;
    if (agentNodeOffline) {
      setLoadingSessionHistory(false);
      return;
    }
    let cancelled = false;
    setLoadingSessionHistory(true);
    setSessionHistoryError(null);
    void api.agents.sessionHistory(
      agent.id,
      isLocalNode(nodeId, selfPeerId) ? undefined : nodeId,
    )
      .then(async (response) => {
        if (cancelled) return;
        if (!response?.ok) {
          setSessionHistoryError(`读取历史记录失败（HTTP ${response?.status ?? 'ERR'}）`);
          return;
        }
        const payload = await response.json().catch(() => null);
        if (cancelled) return;
        setSessionHistory(normalizeSessionHistoryList(payload));
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setSessionHistoryError(err instanceof Error ? err.message : '读取历史记录失败');
      })
      .finally(() => {
        if (!cancelled) setLoadingSessionHistory(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, agent.id, agentNodeOffline, nodeId, selfPeerId, sessionHistoryVersion]);

  // Silently refresh full profile (`projects`, `archivedProjects`) on drawer open and on live updates.
  // When the owning node is offline, stay strictly read-only on the local mirror without hitting remote proxy routes.
  useEffect(() => {
    if (agentNodeOffline) {
      setLoadingProfile(false);
      return;
    }
    let cancelled = false;
    const reloadProfile = () => {
      void fetchAgentProfile(agent.id, nodeId)
        .then((profile) => {
          if (cancelled) return;
          if (profile) {
            setFetchedProfile(profile);
          }
        })
        .catch(() => {
          // Keep displaying the list-provided agent record gracefully.
        })
        .finally(() => {
          if (!cancelled) setLoadingProfile(false);
        });
    };
    reloadProfile();
    const handleAgentsUpdated = () => {
      reloadProfile();
    };
    const handleSyncDelta = (event: Event) => {
      const detail = (event as CustomEvent<SyncDeltaEvent>).detail;
      const domains = Array.isArray(detail?.domains) ? detail.domains : [];
      if (domains.some((d) => d === 'agent' || d === 'task_member' || d === 'node')) {
        reloadProfile();
      }
    };
    window.addEventListener('friday:agents-updated', handleAgentsUpdated);
    window.addEventListener('friday:agents-changed', handleAgentsUpdated);
    window.addEventListener(FRIDAY_SYNC_DELTA_EVENT, handleSyncDelta);
    return () => {
      cancelled = true;
      window.removeEventListener('friday:agents-updated', handleAgentsUpdated);
      window.removeEventListener('friday:agents-changed', handleAgentsUpdated);
      window.removeEventListener(FRIDAY_SYNC_DELTA_EVENT, handleSyncDelta);
    };
  }, [agent.id, agentNodeOffline, nodeId]);

  // Merge passed-in/live AgentsContext fields with fetched full profile (preserving immediate rendering while refreshing).
  // Authoritative live fields from AgentsContext take precedence over older fetchedProfile snapshots.
  const displayAgent = useMemo<AgentFullProfileRecord>(() => {
    const effectiveAgent = liveAgentFromContext ?? agent;
    const base = asFullAgentProfile(effectiveAgent);
    if (!fetchedProfile) {
      return {
        ...base,
        nodeId,
      };
    }
    const normalizedFetched = normalizeRemoteAgentRecord(fetchedProfile, nodeId);
    return {
      ...base,
      ...normalizedFetched,
      ...(liveAgentFromContext
        ? {
            name: liveAgentFromContext.name,
            isCoordinator: liveAgentFromContext.isCoordinator,
            provider: liveAgentFromContext.provider,
            ...(liveAgentFromContext.model !== undefined ? { model: liveAgentFromContext.model } : {}),
            ...(liveAgentFromContext.reasoningEffort !== undefined
              ? { reasoningEffort: liveAgentFromContext.reasoningEffort }
              : {}),
            ...(liveAgentFromContext.serviceTier !== undefined
              ? { serviceTier: liveAgentFromContext.serviceTier }
              : {}),
            status: liveAgentFromContext.status,
            avatarPokemonId: liveAgentFromContext.avatarPokemonId,
            sessionId: liveAgentFromContext.sessionId,
            alive: liveAgentFromContext.alive,
            busy: liveAgentFromContext.busy,
            expTokens: liveAgentFromContext.expTokens,
            exp: liveAgentFromContext.exp,
            level: liveAgentFromContext.level,
            currentLevelExp: liveAgentFromContext.currentLevelExp,
            nextLevelExp: liveAgentFromContext.nextLevelExp,
            levelProgressPct: liveAgentFromContext.levelProgressPct,
            isMaxLevel: liveAgentFromContext.isMaxLevel,
            everstone: liveAgentFromContext.everstone,
            availableEvolutions: liveAgentFromContext.availableEvolutions,
          }
        : {}),
      nodeId,
      nodeName: normalizedFetched.nodeName || base.nodeName,
      projects: mergeRemoteProjectLists(normalizedFetched.projects, base.projects, nodeId, selfPeerId),
      archivedProjects: mergeRemoteProjectLists(
        normalizedFetched.archivedProjects,
        base.archivedProjects,
        nodeId,
        selfPeerId,
      ),
      assignedTasks: normalizedFetched.assignedTasks ?? base.assignedTasks,
    };
  }, [agent, fetchedProfile, liveAgentFromContext, nodeId, selfPeerId]);

  const progression = useMemo(() => resolveAgentProgression(displayAgent), [displayAgent]);

  const activeProjects = useMemo(
    () => (displayAgent.projects ?? []).filter((proj) => proj.projectStatus !== 'archived'),
    [displayAgent.projects],
  );

  const archivedProjects = useMemo(() => {
    const merged = [...(displayAgent.archivedProjects ?? [])];
    const seen = new Set(
      merged.map((item) => `${normalizePeerId(item.projectNodeId, selfPeerId)}:${item.projectId}`),
    );
    for (const proj of displayAgent.projects ?? []) {
      if (proj.projectStatus === 'archived') {
        const key = `${normalizePeerId(proj.projectNodeId, selfPeerId)}:${proj.projectId}`;
        if (!seen.has(key)) {
          seen.add(key);
          merged.push({
            projectId: proj.projectId,
            projectNodeId: proj.projectNodeId,
            projectTitle: proj.projectTitle,
            projectStatus: proj.projectStatus,
            memberRole: proj.memberRole,
            joinedAt: proj.joinedAt,
            unboundAt: null,
          });
        }
      }
    }
    return merged;
  }, [displayAgent.archivedProjects, displayAgent.projects, selfPeerId]);

  const canPickInitialPokemon = displayAgent.avatarPokemonId == null && !agentNodeOffline;
  const pokemonSpec = resolveAgentPokemonSpec(displayAgent);
  const currentPokemonId = displayAgent.avatarPokemonId ?? pokemonSpec.id;
  const partnerName = getPokemonChineseName(currentPokemonId) || pokemonSpec.name;
  const partnerDexMeta = displayAgent.avatarPokemonId != null ? getPokemonDexMeta(currentPokemonId) : null;
  const megaVariantKey = getMegaVariantKey(nodeId, displayAgent.id, selfPeerId);
  const preferredMegaVariant = megaVariantMap[megaVariantKey];
  const activeMegaForm = useMemo(
    () =>
      displayAgent.status === 'archived'
        ? null
        : resolveActiveAgentMegaForm(displayAgent, nodeProviderProbes, preferredMegaVariant),
    [displayAgent, nodeProviderProbes, preferredMegaVariant],
  );
  const hasDualMega = displayAgent.avatarPokemonId != null && hasDualMegaForms(displayAgent.avatarPokemonId);
  const hasShinyVariant =
    displayAgent.status !== 'archived'
    && displayAgent.avatarPokemonId != null
    && hasPokemonShinyForm(displayAgent.avatarPokemonId);
  const isShinyActive = hasShinyVariant && shinyVariantMap[megaVariantKey] === 'shiny';
  const liveStatus: ParticipantLiveStatus = agentNodeOffline
    ? 'offline'
    : resolveAgentLiveStatus(displayAgent, busySessionIds);
  const matchedNodePlatform = nodes.find((n) => normalizePeerId(n.id, selfPeerId) === nodeId)?.platform;
  const platformTag = getPlatformTag(displayAgent, matchedNodePlatform, selfPeerId);

  const handleConfirmResetSession = async () => {
    if (!agentsCtx || agentNodeOffline) return;
    setResettingSession(true);
    setActionError(null);
    try {
      const updated = await agentsCtx.resetAgentSession(displayAgent.id, nodeId);
      setFetchedProfile((prev) => ({
        ...(prev ?? asFullAgentProfile(displayAgent)),
        ...updated,
        sessionId: updated.sessionId ?? null,
        alive: false,
        busy: false,
      }));
      setConfirmResetOpen(false);
      setSessionHistoryVersion((v) => v + 1);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '重置会话失败，请重试');
    } finally {
      setResettingSession(false);
    }
  };

  const handleUpdateRuntime = useCallback(
    async (patch: {
      model?: string | null;
      reasoningEffort?: string | null;
      serviceTier?: string | null;
    }): Promise<boolean> => {
      if (!agentsCtx || agentNodeOffline || displayAgent.status === 'archived') return false;
      if (liveStatus === 'busy') {
        setRuntimeError('正在处理任务，完成后可切换');
        return false;
      }
      setUpdatingRuntime(true);
      setRuntimeError(null);
      try {
        const updated = await agentsCtx.updateAgent(displayAgent.id, patch, nodeId);
        setFetchedProfile((prev) => ({
          ...(prev ?? asFullAgentProfile(displayAgent)),
          ...updated,
          model:
            updated.model !== undefined
              ? updated.model
              : (patch.model !== undefined ? patch.model : (prev?.model ?? displayAgent.model ?? null)),
          reasoningEffort:
            updated.reasoningEffort !== undefined
              ? updated.reasoningEffort
              : (patch.reasoningEffort !== undefined
                  ? patch.reasoningEffort
                  : (prev?.reasoningEffort ?? displayAgent.reasoningEffort ?? null)),
          serviceTier:
            updated.serviceTier !== undefined
              ? updated.serviceTier
              : (patch.serviceTier !== undefined
                  ? patch.serviceTier
                  : (prev?.serviceTier ?? displayAgent.serviceTier ?? null)),
        }));
        return true;
      } catch (err: unknown) {
        const maybeApiErr = err as { status?: number; code?: string; message?: string } | null;
        if (maybeApiErr?.status === 409 || maybeApiErr?.code === 'AGENT_BUSY') {
          setRuntimeError(maybeApiErr.message || '该员工正在处理任务，完成后可切换');
        } else {
          setRuntimeError(err instanceof Error ? err.message : '更新模型或推理强度失败，请重试');
        }
        return false;
      } finally {
        setUpdatingRuntime(false);
      }
    },
    [agentNodeOffline, agentsCtx, displayAgent, liveStatus, nodeId],
  );

  const handleSelectInitialPokemon = async (pokemonId: number) => {
    if (!agentsCtx) return;
    setActionError(null);
    try {
      const updated = await agentsCtx.updateAgent(displayAgent.id, { avatarPokemonId: pokemonId }, nodeId);
      setFetchedProfile((prev) => ({
        ...(prev ?? asFullAgentProfile(displayAgent)),
        ...updated,
        avatarPokemonId: updated.avatarPokemonId ?? pokemonId,
      }));
      setPokemonPickerOpen(false);
      void agentsCtx.refreshAgents();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '设置伙伴宝可梦失败，请重试');
    }
  };

  const matchedNode = nodes.find((n) => normalizePeerId(n.id, selfPeerId) === nodeId);
  const nodeDisplayLabel =
    displayAgent.nodeName?.trim()
    || matchedNode?.displayName?.trim()
    || matchedNode?.name?.trim()
    || (isRemoteNode(nodeId, selfPeerId) ? nodeId : '本机');
  const responsibilityText = agentsMdResponsibility?.trim() || null;

  if (hidden) {
    return null;
  }

  const overlay = (
    <div
      data-escape-layer
      data-testid="agent-detail-drawer-backdrop"
      style={{
        bottom: 'var(--friday-companion-inset-bottom, 0px)',
        right: 'var(--friday-companion-inset-right, 0px)',
      }}
      className="fixed left-0 top-0 z-[9400] flex flex-col bg-[var(--surface-chat)] text-foreground md:left-[44px]"
    >
      <div
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-label={`人员档案：${displayAgent.name}`}
        data-testid="agent-detail-drawer"
        data-summary-page="agent"
        className="flex h-full w-full flex-col overflow-hidden"
      >
        {/* Full-Page Summary Top Bar (`66px` matching 043: source back link + optional offline pill + overflow menu, zero duplicate name/busy) */}
        <header className="flex h-[66px] shrink-0 items-center justify-between gap-3 border-b border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-[26px]">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              data-testid="agent-detail-back-btn"
              aria-label="返回"
              onClick={onClose}
              className="inline-flex shrink-0 items-center gap-1.5 text-[14px] font-medium text-primary transition-opacity hover:opacity-80"
            >
              <ArrowLeft className="h-4 w-4 shrink-0" />
              <span>人员列表</span>
            </button>
            {agentNodeOffline && (
              <span className="shrink-0 rounded-sm bg-[var(--surface-bubble)] px-2 py-0.5 text-[12px] font-medium text-muted-foreground">
                离线只读
              </span>
            )}
            <span data-testid="agent-drawer-platform-badge" className="sr-only">
              {platformTag}
            </span>
          </div>

          {!agentNodeOffline && (onEditAgent || (displayAgent.sessionId && displayAgent.status !== 'archived' && agentsCtx)) && (
            <div ref={moreMenuRef} className="relative shrink-0">
              <button
                type="button"
                data-testid="agent-detail-more-btn"
                aria-label="更多操作"
                aria-expanded={moreMenuOpen}
                onClick={() => setMoreMenuOpen((prev) => !prev)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
              >
                <Ellipsis className="h-4 w-4" />
              </button>
              {moreMenuOpen && (
                <div
                  role="menu"
                  data-testid="agent-detail-more-menu"
                  className="friday-gba-menu friday-gba-step-enter absolute right-0 top-full z-[9500] mt-1.5 min-w-[168px] p-2.5"
                >
                  {onEditAgent && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        onEditAgent(displayAgent);
                      }}
                      className="flex min-h-[38px] w-full items-center rounded-sm px-3 text-left text-[14px] text-foreground transition-colors hover:bg-[var(--surface-hover)]"
                    >
                      编辑人员
                    </button>
                  )}
                  {displayAgent.sessionId && displayAgent.status !== 'archived' && agentsCtx && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setActiveTab('history');
                        setConfirmResetOpen(true);
                      }}
                      className="flex min-h-[38px] w-full items-center rounded-sm px-3 text-left text-[14px] text-destructive transition-colors hover:bg-destructive/10"
                    >
                      重置会话
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </header>

        {agentNodeOffline && (
          <div
            data-testid="agent-drawer-offline-banner"
            className="shrink-0 border-b border-[var(--surface-hairline)] bg-[var(--surface-bubble)] px-6 py-2 text-[12px] text-muted-foreground"
          >
            所属节点当前离线（离线只读），仅可查看本地镜像档案与历史单聊记录。
          </div>
        )}

        {actionError && (
          <div
            data-testid="agent-drawer-action-error"
            role="alert"
            className="shrink-0 border-b border-[var(--surface-hairline)] bg-destructive/10 px-6 py-2 text-xs text-destructive"
          >
            {actionError}
          </div>
        )}

        {/* Full-Page 2-Column GBA Summary Body: 1040px centered, 468px left column (Hero Card + Runtime Control Card) + 56px gap + right 3-tab panel */}
        <div
          ref={scrollViewportRef}
          className={`min-h-0 flex-1 overflow-y-auto px-6 ${isCompactScrollViewport ? 'py-3' : 'py-7'}`}
        >
          <div className="mx-auto grid w-full max-w-[1040px] grid-cols-1 gap-[56px] lg:grid-cols-[468px_minmax(0,1fr)]">
            <div className="flex w-full flex-col gap-2.5 self-start">
              <AgentHeroCard
                agent={displayAgent}
                pokemonSpec={pokemonSpec}
                partnerName={partnerName}
                partnerDexMeta={partnerDexMeta}
                progression={progression}
                liveStatus={liveStatus}
                isNodeOffline={agentNodeOffline}
                availableProviders={nodeProviderProbes}
                megaForm={activeMegaForm}
                hasDualMega={hasDualMega}
                onToggleMegaVariant={(variant) =>
                  setPreferredMegaVariant(nodeId, displayAgent.id, variant, selfPeerId)
                }
                isShiny={isShinyActive}
                hasShinyVariant={hasShinyVariant}
                onToggleShinyVariant={(variant) =>
                  setPreferredShinyVariant(nodeId, displayAgent.id, variant, selfPeerId)
                }
                maxCardHeight={heroMaxCardHeight}
                testIdPrefix="agent-drawer"
                canPickInitialPokemon={canPickInitialPokemon && Boolean(agentsCtx)}
                onPickInitialPokemon={() => setPokemonPickerOpen(true)}
                onEvolve={() =>
                  setEvolutionModal({
                    evolutions: progression.availableEvolutions,
                    previewOnly: false,
                  })
                }
                onOpenDm={onOpenDm ? () => onOpenDm(displayAgent) : undefined}
                onOpenTerminal={() => onOpenTerminal(displayAgent)}
                onOpenWorkspace={() => {
                  onOpenWorkspace(displayAgent);
                  onClose();
                }}
                onEditAgent={onEditAgent ? () => onEditAgent(displayAgent) : undefined}
              />

              <div ref={runtimeCardWrapRef} className="w-full">
                <AgentRuntimeControlCard
                  agent={displayAgent}
                  availableProviders={nodeProviderProbes}
                  liveStatus={liveStatus}
                  isNodeOffline={agentNodeOffline}
                  megaForm={activeMegaForm}
                  isShiny={isShinyActive}
                  testIdPrefix="agent-drawer"
                  onUpdateRuntime={
                    displayAgent.status !== 'archived' && Boolean(agentsCtx)
                      ? handleUpdateRuntime
                      : undefined
                  }
                  isUpdatingRuntime={updatingRuntime}
                  externalError={runtimeError}
                  onClearExternalError={() => setRuntimeError(null)}
                  onSwitched={(result) => {
                    setFetchedProfile((prev) => ({
                      ...(prev ?? asFullAgentProfile(displayAgent)),
                      ...result.agent,
                      provider: result.agent.provider,
                      model: result.agent.model ?? null,
                      reasoningEffort: result.agent.reasoningEffort ?? null,
                      serviceTier: result.agent.serviceTier ?? null,
                      sessionId: result.agent.sessionId ?? null,
                      alive: result.agent.alive ?? false,
                      busy: result.agent.busy ?? false,
                    }));
                    setSessionHistoryVersion((v) => v + 1);
                    setActionError(null);
                    setRuntimeError(null);
                  }}
                />
              </div>
            </div>

            {/* Right 3-Tab Summary Content: 档案 | 项目 | 记录 */}
            <div className="flex min-w-0 flex-col">
              <div
                role="tablist"
                aria-label="人员档案页签"
                className="flex min-h-[51px] items-center gap-[26px] border-b border-[var(--surface-divider)]"
              >
                {(
                  [
                    { id: 'profile', label: '档案' },
                    { id: 'projects', label: '项目', count: activeProjects.length },
                    { id: 'history', label: '记录' },
                  ] as const
                ).map((tab) => {
                  const isActive = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      data-testid={`agent-summary-tab-${tab.id}`}
                      onClick={() => setActiveTab(tab.id)}
                      className={`relative inline-flex h-[51px] items-center gap-1.5 text-[15px] transition-colors ${
                        isActive
                          ? 'font-semibold text-foreground after:absolute after:bottom-0 after:left-0 after:right-0 after:h-[3px] after:bg-primary'
                          : 'font-normal text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <span>{tab.label}</span>
                      {'count' in tab && tab.count > 0 && (
                        <span className="text-[12px] tabular-nums text-muted-foreground">
                          {tab.count}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Tab 1: 档案 (C08: 职责介绍 18px + right-aligned node name 13px + 15/27 real body + 818×49 personal docs list) */}
              {activeTab === 'profile' && (
                <div className="space-y-6 py-5">
                  <section data-testid="agent-drawer-responsibility-section" className="space-y-2.5">
                    <div className="flex min-h-[36px] items-baseline justify-between gap-3">
                      <h3 className="text-[18px] font-semibold leading-9 text-foreground">
                        个人简介
                      </h3>
                      <span className="shrink-0 text-[13px] text-muted-foreground">
                        {nodeDisplayLabel}
                      </span>
                    </div>
                    <p
                      data-testid="agent-drawer-responsibility-body"
                      className={`whitespace-pre-line text-[15px] leading-[27px] ${
                        responsibilityText ? 'text-foreground/90' : 'text-muted-foreground/75'
                      }`}
                    >
                      {responsibilityText ?? '待补充'}
                    </p>
                  </section>

                  <section data-testid="agent-drawer-docs-section" className="space-y-1">
                    <h3 className="min-h-[36px] text-[18px] font-semibold leading-9 text-foreground">
                      个人文档
                    </h3>
                    <div className="divide-y divide-[var(--surface-divider)]">
                      {DOC_TABS.map((tab) => (
                        <button
                          key={tab.filename}
                          type="button"
                          data-testid={`agent-drawer-doc-open-${tab.filename}`}
                          disabled={agentNodeOffline}
                          title={agentNodeOffline ? '所属节点离线，无法读取远端文档' : `打开 ${tab.label}`}
                          onClick={() => {
                            lastOpenedDocRef.current = tab.filename;
                            onOpenFile?.(displayAgent, tab.filename);
                          }}
                          className="flex min-h-[49px] w-full items-center justify-between gap-3 px-1.5 text-left text-[14.5px] text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                        >
                          <span className="truncate font-mono">{tab.label}</span>
                          <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                        </button>
                      ))}
                    </div>
                  </section>
                </div>
              )}

              {/* Tab 2: 项目 */}
              {activeTab === 'projects' && (
                <div className="space-y-5 py-5 text-xs">
                  <section data-testid="agent-drawer-active-projects" className="space-y-2.5">
                    <div className="flex items-center gap-2">
                      <h3 className="text-[11px] font-semibold text-muted-foreground">活跃项目</h3>
                      <span className="text-[11px] tabular-nums text-muted-foreground/75">
                        {activeProjects.length}
                      </span>
                      {loadingProfile && <PixelBusyMatrix className="h-2.5 w-2.5" />}
                    </div>

                    {activeProjects.length === 0 ? (
                      <p className="py-2 text-xs text-muted-foreground/75">暂未参与活跃项目</p>
                    ) : (
                      <div className="space-y-2">
                        {activeProjects.map((proj) => {
                          const isPm = String(proj.memberRole).toLowerCase() === 'pm';
                          const statusMeta = STATUS_BADGE_META[proj.projectStatus] ?? STATUS_BADGE_META.in_progress;
                          return (
                            <button
                              key={`${proj.projectNodeId}:${proj.projectId}`}
                              type="button"
                              data-testid={`agent-drawer-project-${proj.projectId}`}
                              onClick={() => onSelectProject?.(proj.projectId, normalizePeerId(proj.projectNodeId, selfPeerId))}
                              className="friday-gba-card flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left transition-colors"
                            >
                              <div className="flex min-w-0 items-center gap-2">
                                <span className="truncate font-medium text-foreground">
                                  {proj.projectTitle || proj.projectId}
                                </span>
                                <span
                                  className={`shrink-0 rounded-sm px-1.5 py-0.5 text-[10px] leading-none ${
                                    isPm
                                      ? 'font-pixel bg-[var(--gba-warm)] text-[var(--gba-gold-text)]'
                                      : 'bg-[var(--surface-active)] font-medium text-muted-foreground'
                                  }`}
                                >
                                  {getMemberRoleLabel(proj.memberRole)}
                                </span>
                              </div>
                              <span
                                className={`shrink-0 rounded-sm px-1.5 py-0.5 text-[10px] font-medium leading-none ${statusMeta.className}`}
                              >
                                {statusMeta.label}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </section>

                  {archivedProjects.length > 0 && (
                    <section
                      data-testid="agent-drawer-archived-projects"
                      className="space-y-2 border-t border-[var(--surface-hairline)] pt-4"
                    >
                      <button
                        type="button"
                        aria-expanded={archivedOpen}
                        onClick={() => setArchivedOpen((prev) => !prev)}
                        className="flex w-full items-center gap-1.5 text-left"
                      >
                        {archivedOpen ? (
                          <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                        )}
                        <h3 className="text-[11px] font-semibold text-muted-foreground">
                          归档 / 历史项目
                        </h3>
                        <span className="text-[11px] tabular-nums text-muted-foreground/75">
                          {archivedProjects.length}
                        </span>
                      </button>

                      {archivedOpen && (
                        <div className="space-y-2">
                          {archivedProjects.map((proj) => {
                            const isPm = String(proj.memberRole).toLowerCase() === 'pm';
                            const dateText = formatShortDate(proj.unboundAt || proj.joinedAt);
                            return (
                              <button
                                key={`arch:${proj.projectNodeId}:${proj.projectId}`}
                                type="button"
                                data-testid={`agent-drawer-archived-project-${proj.projectId}`}
                                onClick={() => onSelectProject?.(proj.projectId, normalizePeerId(proj.projectNodeId, selfPeerId))}
                                className="friday-gba-card flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left opacity-80 transition-colors hover:opacity-100"
                              >
                                <div className="flex min-w-0 items-center gap-2">
                                  <span className="truncate font-medium text-foreground/90">
                                    {proj.projectTitle || proj.projectId}
                                  </span>
                                  <span
                                    className={`shrink-0 rounded-sm px-1.5 py-0.5 text-[10px] leading-none ${
                                      isPm
                                        ? 'font-pixel bg-[var(--gba-warm)] text-[var(--gba-gold-text)]'
                                        : 'bg-[var(--surface-active)] font-medium text-muted-foreground'
                                    }`}
                                  >
                                    {getMemberRoleLabel(proj.memberRole)}
                                  </span>
                                </div>
                                {dateText && (
                                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                                    {dateText}
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </section>
                  )}
                </div>
              )}

              {/* Tab 3: 记录 */}
              {activeTab === 'history' && (
                <div className="space-y-5 py-5 text-xs">
                  <section data-testid="agent-drawer-session-history" className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-[11px] font-semibold text-muted-foreground">
                        历史引擎与会话记录
                      </h3>
                      {sessionHistory.length > 0 && (
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {sessionHistory.length}
                        </span>
                      )}
                    </div>

                    {loadingSessionHistory ? (
                      <p
                        data-testid="agent-drawer-session-history-loading"
                        className="py-2 text-xs text-muted-foreground"
                      >
                        正在读取历史切换记录…
                      </p>
                    ) : agentNodeOffline && sessionHistory.length === 0 ? (
                      <p
                        data-testid="agent-drawer-session-history-offline"
                        className="py-2 text-xs text-muted-foreground"
                      >
                        所属节点离线，暂无法读取远端历史切换记录
                      </p>
                    ) : sessionHistoryError ? (
                      <div
                        data-testid="agent-drawer-session-history-error"
                        className="rounded-sm bg-destructive/10 px-3 py-2 text-xs text-destructive"
                      >
                        {sessionHistoryError}
                      </div>
                    ) : sessionHistory.length === 0 ? (
                      <p
                        data-testid="agent-drawer-session-history-empty"
                        className="py-2 text-xs text-muted-foreground/75"
                      >
                        暂无历史引擎与会话归档记录
                      </p>
                    ) : (
                      <div className="space-y-2" data-testid="agent-drawer-session-history-list">
                        {sessionHistory.map((entry) => (
                          <div
                            key={entry.id}
                            data-testid={`agent-drawer-history-item-${entry.id}`}
                            className="friday-gba-card px-3.5 py-2.5 text-[11px]"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                                <LLMProviderLogo
                                  provider={toSupportedProvider(entry.provider)}
                                  className="h-3.5 w-3.5 shrink-0"
                                />
                                <span className="truncate">{getProviderDisplayLabel(entry.provider)}</span>
                                <span className="rounded-sm bg-[var(--surface-active)] px-1.5 py-0.5 text-[9px] font-normal text-muted-foreground">
                                  {getSwitchReasonLabel(entry.switchReason)}
                                </span>
                              </span>
                              <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                                {formatHistoryTimestamp(entry.endedAt)}
                              </span>
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-2 text-[10px] text-muted-foreground">
                              <span className="font-mono text-[var(--gba-gold-text)]">
                                {entry.expTokens > 0 ? `+${formatCompactTokens(entry.expTokens)} Token` : '0 Token'}
                              </span>
                              {entry.hasHandoff && (
                                <span
                                  data-testid={`agent-drawer-history-handoff-${entry.id}`}
                                  className="rounded-sm bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-medium text-[var(--gba-green)]"
                                >
                                  含交接单
                                </span>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>

                  {/* Reset Session Action (safely placed in History tab) */}
                  {displayAgent.sessionId && displayAgent.status !== 'archived' && agentsCtx && !agentNodeOffline && (
                    <section className="space-y-2.5 border-t border-[var(--surface-hairline)] pt-4">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold text-muted-foreground">会话维护</span>
                        <button
                          type="button"
                          data-testid="agent-drawer-action-reset-session"
                          onClick={() => {
                            setActionError(null);
                            setConfirmResetOpen((prev) => !prev);
                          }}
                          className="friday-gba-btn-secondary inline-flex h-7 items-center gap-1 px-2.5 text-[11px] font-medium text-[var(--gba-gold-text)]"
                        >
                          <RotateCcw className="h-3 w-3" />
                          <span>重置会话</span>
                        </button>
                      </div>

                      {confirmResetOpen && (
                        <div
                          data-testid="agent-drawer-reset-confirm"
                          className="space-y-2 rounded-sm bg-[var(--gba-warm)] p-3 text-[11px]"
                        >
                          <p className="leading-relaxed text-[var(--gba-gold-text)]">
                            将清空当前对话会话绑定并结束旧终端，下次对话开启全新会话，但会完整保留员工档案、记忆与等级。
                          </p>
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              data-testid="agent-drawer-reset-cancel"
                              disabled={resettingSession}
                              onClick={() => setConfirmResetOpen(false)}
                              className="friday-gba-btn-secondary h-7 px-2.5 text-[11px]"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              data-testid="agent-drawer-reset-confirm-btn"
                              disabled={resettingSession}
                              onClick={() => void handleConfirmResetSession()}
                              className="inline-flex h-7 items-center gap-1 rounded-sm bg-[var(--gba-gold-cursor)] px-2.5 text-[11px] font-medium text-white hover:opacity-90 disabled:opacity-50 dark:text-[#152842]"
                            >
                              {resettingSession && <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />}
                              <span>确认重置</span>
                            </button>
                          </div>
                        </div>
                      )}
                    </section>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {pokemonPickerOpen && (
        <PokemonAvatarPickerModal
          open
          title="选择伙伴宝可梦"
          mode="pokemon-only"
          hideRandom
          currentPokemonId={displayAgent.avatarPokemonId}
          onSelectPokemon={(pokemonId) => {
            void handleSelectInitialPokemon(pokemonId);
          }}
          onClose={() => setPokemonPickerOpen(false)}
        />
      )}

      {evolutionModal && (
        <PokemonEvolutionModal
          open
          agent={displayAgent}
          evolutions={evolutionModal.evolutions}
          previewOnly={evolutionModal.previewOnly}
          onEvolved={({ toPokemonId }) => {
            setFetchedProfile((prev) => ({
              ...(prev ?? asFullAgentProfile(displayAgent)),
              avatarPokemonId: toPokemonId,
              availableEvolutions: undefined,
            }));
            void fetchAgentProfile(displayAgent.id, nodeId)
              .then((fresh) => {
                if (fresh) setFetchedProfile(fresh);
              })
              .catch(() => {});
          }}
          onClose={() => setEvolutionModal(null)}
        />
      )}
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(overlay, document.body);
  }
  return overlay;
}

function isHostAnchorVisible(anchor: HTMLElement | null): boolean {
  if (!anchor || !anchor.isConnected) return true;
  let current: HTMLElement | null = anchor.parentElement;
  while (current && current !== document.body && current !== document.documentElement) {
    if (
      current.hidden
      || current.getAttribute('data-active') === 'false'
      || current.classList.contains('hidden')
      || current.style.display === 'none'
      || current.style.visibility === 'hidden'
    ) {
      return false;
    }
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const computed = window.getComputedStyle(current);
      if (computed.display === 'none' || computed.visibility === 'hidden') {
        return false;
      }
    }
    current = current.parentElement;
  }
  return true;
}

function AgentDetailDrawerPortalHost({
  agent,
  hidden = false,
  ...rest
}: Omit<AgentDetailDrawerProps, 'agent' | 'open'> & { agent: AgentRecord }) {
  const hostAnchorRef = useRef<HTMLSpanElement | null>(null);
  const [hostVisible, setHostVisible] = useState(true);

  useLayoutEffect(() => {
    const anchor = hostAnchorRef.current;
    if (!anchor || typeof document === 'undefined') return undefined;

    const inWorkbenchDock = Boolean(anchor.closest('[data-testid="workbench-dock-panel"]'));
    let activeDockComponent: string | null = null;

    const recomputeVisibility = () => {
      const ancestorsVisible = isHostAnchorVisible(anchor);
      const dockActive = !inWorkbenchDock || !activeDockComponent || activeDockComponent === 'kanban';
      const nextVisible = ancestorsVisible && dockActive;
      setHostVisible((prev) => (prev === nextVisible ? prev : nextVisible));
    };

    recomputeVisibility();

    const observers: MutationObserver[] = [];
    if (typeof MutationObserver !== 'undefined') {
      let current: HTMLElement | null = anchor.parentElement;
      while (current && current !== document.body && current !== document.documentElement) {
        const observer = new MutationObserver(recomputeVisibility);
        observer.observe(current, {
          attributes: true,
          attributeFilter: ['style', 'class', 'hidden', 'data-active'],
        });
        observers.push(observer);
        current = current.parentElement;
      }
    }

    const handleActiveDockPanel = (event: Event) => {
      const parsed = parseActiveDockPanelEvent(event);
      if (!parsed) return;
      activeDockComponent = parsed.component;
      recomputeVisibility();
    };
    if (inWorkbenchDock && typeof window !== 'undefined') {
      window.addEventListener(ACTIVE_DOCK_PANEL_EVENT, handleActiveDockPanel);
    }

    return () => {
      observers.forEach((observer) => observer.disconnect());
      if (inWorkbenchDock && typeof window !== 'undefined') {
        window.removeEventListener(ACTIVE_DOCK_PANEL_EVENT, handleActiveDockPanel);
      }
    };
  }, []);

  const effectiveHidden = hidden || !hostVisible;

  // Mark only the obscured Workbench panel `inert` while the portaled full-page drawer is visible
  // so obscured background controls exit Tab order while Left Rail & Companion Terminal remain fully usable.
  useEffect(() => {
    const anchor = hostAnchorRef.current;
    if (!anchor || effectiveHidden) return undefined;
    const workbenchPanel = anchor.closest<HTMLElement>('[data-testid="workbench-dock-panel"]');
    if (!workbenchPanel) return undefined;
    const hadInert = workbenchPanel.hasAttribute('inert');
    const prevAriaHidden = workbenchPanel.getAttribute('aria-hidden');
    workbenchPanel.setAttribute('inert', '');
    workbenchPanel.setAttribute('aria-hidden', 'true');
    return () => {
      if (!hadInert) {
        workbenchPanel.removeAttribute('inert');
      }
      if (prevAriaHidden === null) {
        workbenchPanel.removeAttribute('aria-hidden');
      } else {
        workbenchPanel.setAttribute('aria-hidden', prevAriaHidden);
      }
    };
  }, [effectiveHidden]);

  return (
    <>
      <span
        ref={hostAnchorRef}
        aria-hidden="true"
        data-testid="agent-detail-drawer-host-anchor"
        className="pointer-events-none block h-0 w-0 overflow-hidden"
      />
      <AgentDetailDrawerContent
        key={`${normalizePeerId(agent.nodeId)}:${agent.id}`}
        agent={agent}
        hidden={effectiveHidden}
        {...rest}
      />
    </>
  );
}

/** Right-side slide-over drawer displaying an Agent's full profile, active/archived projects, assigned tasks, and editable AGENTS.md / memory.md documents. */
export default function AgentDetailDrawer({
  agent,
  open,
  ...rest
}: AgentDetailDrawerProps) {
  if (!open || !agent) return null;
  return <AgentDetailDrawerPortalHost agent={agent} {...rest} />;
}
