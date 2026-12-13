import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  Ellipsis,
  RotateCcw,
  Zap,
} from 'lucide-react';

import { getPokemonDexMeta } from '@shared/pokemonDexData';
import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import AgentSwitchProviderModal from '@/modules/agents/AgentSwitchProviderModal';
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
  getPokemonEasterEggTitle,
  PokemonAvatar,
  PokemonAvatarPickerModal,
  type ParticipantLiveStatus,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import * as sharedApi from '@/shared/api';
import { api } from '@/shared/api';
import { useBusySessionIdSetOptional } from '@/shared/context/SessionProtectionContext';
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
import type { SyncDeltaEvent } from '@shared/sync-contract';
import {
  getProviderDisplayLabel,
  LLMProviderLogo,
  PixelBusyMatrix,
  PixelExpBar,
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
};

const DOC_TABS: ReadonlyArray<{ filename: AgentDocumentFilename; label: string; description: string }> = [
  { filename: 'AGENTS.md', label: 'AGENTS.md', description: '职责与指令' },
  { filename: 'memory.md', label: 'memory.md', description: '长期记忆' },
];

function cleanRoleParagraph(raw: string): string {
  const lines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('<!--') || trimmed.endsWith('-->') || trimmed === '---') {
      continue;
    }
    if (/^#{1,6}\s+/.test(trimmed)) continue;
    const cleaned = trimmed
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+\.\s+/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .trim();
    if (cleaned) lines.push(cleaned);
    if (lines.join(' ').length >= 260) break;
  }
  return lines.join('\n').trim();
}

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

  const personal = extractByHeading(/^#{1,3}\s+个人补充说明/);
  const roleSection = extractByHeading(/^#{1,3}\s+(?:职能定位|职责)/);
  if (roleSection && personal) return `${roleSection}\n${personal}`;
  return roleSection || personal;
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
    className: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  },
  in_review: {
    label: '待验收',
    className: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  },
  done: {
    label: '已完成',
    className: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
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

function getLiveStatusMeta(status: ParticipantLiveStatus): {
  label: string;
  dotClass: string;
  textClass: string;
} {
  if (status === 'busy') {
    return {
      label: '工作中',
      dotClass: 'bg-emerald-500',
      textClass: 'text-emerald-600 dark:text-emerald-400',
    };
  }
  if (status === 'idle') {
    return {
      label: '待命中',
      dotClass: 'bg-sky-500',
      textClass: 'text-sky-600 dark:text-sky-400',
    };
  }
  return {
    label: '未启动',
    dotClass: 'bg-muted-foreground/45',
    textClass: 'text-muted-foreground',
  };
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
};

function AgentDetailDrawerContent({
  agent,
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
  const [pokemonPickerOpen, setPokemonPickerOpen] = useState(false);
  const [switchProviderOpen, setSwitchProviderOpen] = useState(false);
  const [sessionHistory, setSessionHistory] = useState<AgentSessionHistoryEntry[]>([]);
  const [loadingSessionHistory, setLoadingSessionHistory] = useState(false);
  const [sessionHistoryError, setSessionHistoryError] = useState<string | null>(null);
  const [sessionHistoryVersion, setSessionHistoryVersion] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const [agentsMdResponsibility, setAgentsMdResponsibility] = useState<string | null>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  const [evolutionModal, setEvolutionModal] = useState<{
    evolutions: readonly PokemonEvolutionEdge[];
    previewOnly: boolean;
  } | null>(null);

  const nodeId = normalizePeerId(agent.nodeId, selfPeerId);
  const agentNodeOffline = isNodeOffline(nodeId);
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

  // Close on Escape key (yield to open FridaySelect menus, overflow menu, or nested modals).
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('[data-escape-layer="friday-select"]')) return;
      if (moreMenuOpen) {
        event.preventDefault();
        event.stopPropagation();
        setMoreMenuOpen(false);
        return;
      }
      if (!evolutionModal && !pokemonPickerOpen && !switchProviderOpen) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [evolutionModal, moreMenuOpen, onClose, pokemonPickerOpen, switchProviderOpen]);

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

  // Fetch agent's real AGENTS.md responsibility section when online (falls back to DB role template or explicit 待补充).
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
        // Degrade cleanly to matched DB role template or explicit 待补充.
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
            role: liveAgentFromContext.role,
            provider: liveAgentFromContext.provider,
            model: liveAgentFromContext.model,
            reasoningEffort: liveAgentFromContext.reasoningEffort,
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
  const liveStatus: ParticipantLiveStatus = agentNodeOffline
    ? 'offline'
    : resolveAgentLiveStatus(displayAgent, busySessionIds);
  const liveStatusMeta = agentNodeOffline
    ? {
        label: '离线只读',
        dotClass: 'bg-muted-foreground/45',
        textClass: 'text-muted-foreground',
      }
    : getLiveStatusMeta(liveStatus);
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

  const paddedDexNo = String(currentPokemonId).padStart(4, '0');
  const easterEggTitle = getPokemonEasterEggTitle(currentPokemonId);
  const matchedNode = nodes.find((n) => normalizePeerId(n.id, selfPeerId) === nodeId);
  const nodeDisplayLabel =
    displayAgent.nodeName?.trim()
    || matchedNode?.displayName?.trim()
    || matchedNode?.name?.trim()
    || (isRemoteNode(nodeId, selfPeerId) ? nodeId : '本机');
  const matchedRoleTemplate = useMemo(() => {
    const targetRole = (displayAgent.role || '').trim();
    if (!targetRole) return null;
    return (agentsCtx?.roleTemplates ?? []).find((tpl) => tpl.roleName.trim() === targetRole) ?? null;
  }, [agentsCtx?.roleTemplates, displayAgent.role]);
  const responsibilityText = useMemo(() => {
    if (agentsMdResponsibility?.trim()) return agentsMdResponsibility.trim();
    if (matchedRoleTemplate?.content?.trim()) {
      const cleaned = cleanRoleParagraph(matchedRoleTemplate.content);
      if (cleaned) return cleaned;
    }
    return null;
  }, [agentsMdResponsibility, matchedRoleTemplate?.content]);
  const expTooltipText = progression.isMaxLevel
    ? `LV.${progression.level} MAX · ${progression.exp.toLocaleString('en-US')} EXP · 累计非缓存 Token：${formatCompactTokens(progression.expTokens)}`
    : `LV.${progression.level} · ${progression.exp.toLocaleString('en-US')} / ${progression.nextLevelExp.toLocaleString('en-US')} EXP · 累计非缓存 Token：${formatCompactTokens(progression.expTokens)}`;
  const partnerDiffersFromName =
    displayAgent.avatarPokemonId != null
    && partnerName.trim().toLowerCase() !== displayAgent.name.trim().toLowerCase();

  return (
    <div
      data-escape-layer
      data-testid="agent-detail-drawer-backdrop"
      className="friday-gba-page-enter fixed inset-y-0 left-0 right-0 z-[9400] flex flex-col bg-[var(--surface-chat)] text-foreground md:left-[44px]"
    >
      <div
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

          {!agentNodeOffline && (onEditAgent || displayAgent.status !== 'archived') && (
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
                  {displayAgent.status !== 'archived' && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setActionError(null);
                        setSwitchProviderOpen(true);
                      }}
                      className="flex min-h-[38px] w-full items-center rounded-sm px-3 text-left text-[14px] text-foreground transition-colors hover:bg-[var(--surface-hover)]"
                    >
                      切换引擎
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

        {/* Full-Page 2-Column GBA Summary Body: 1240px centered, 360px left card + 62px gap + 818px right panel */}
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-9">
          <div className="mx-auto grid w-full max-w-[1240px] grid-cols-1 gap-[62px] lg:grid-cols-[360px_minmax(0,1fr)]">
            {/* Left Fixed Identity Stage (360px, 26px horizontal padding -> 308px inner width, 42px top padding -> stage y178) */}
            <aside
              data-testid="agent-drawer-progression"
              className="friday-gba-card flex flex-col self-start px-[26px] pb-[26px] pt-[42px]"
            >
              {/* NO. & LV. Header (`16px` golden pixel font on same line) */}
              <div className="flex items-center justify-between gap-2">
                <span className="font-pixel text-[16px] leading-none tracking-wide text-[#905800] dark:text-[#FFD16A]">
                  {displayAgent.avatarPokemonId == null ? 'NO.----' : `NO.${paddedDexNo}`}
                </span>
                <span
                  data-testid="agent-drawer-level"
                  data-max-level={progression.isMaxLevel ? 'true' : 'false'}
                  className="font-pixel text-[16px] leading-none tabular-nums text-[#905800] dark:text-[#FFD16A]"
                >
                  LV.{progression.level}
                  {progression.isMaxLevel ? ' MAX' : ''}
                </span>
              </div>

              {/* 308×187 GBA Scanline Sprite Stage (3px base + 2px stripe, cut corners, 158px centered crisp sprite) */}
              <div
                data-testid="agent-drawer-sprite-stage"
                className="relative mb-4 mt-[18px] grid h-[187px] w-full place-items-center [--stage-base:#F2F4F7] [--stage-stripe:#E9F2FF] dark:[--stage-base:#1E2026] dark:[--stage-stripe:color-mix(in_srgb,#2563EB_8%,#1E2026)]"
                style={{
                  clipPath: 'var(--gba-cut)',
                  backgroundImage:
                    'repeating-linear-gradient(0deg, var(--stage-base) 0px, var(--stage-base) 3px, var(--stage-stripe) 3px, var(--stage-stripe) 5px)',
                }}
              >
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute bottom-4 h-3 w-[106px] bg-black/15 dark:bg-black/35"
                  style={{ clipPath: 'var(--gba-cut-sm)' }}
                />
                {canPickInitialPokemon ? (
                  <button
                    type="button"
                    data-testid="agent-detail-avatar"
                    aria-label="选择伙伴宝可梦"
                    title="点击选择伙伴宝可梦"
                    onClick={() => setPokemonPickerOpen(true)}
                    className="relative z-[1] cursor-pointer rounded-sm p-1 ring-1 ring-primary/45 transition-all hover:ring-2 hover:ring-primary"
                  >
                    <PokemonAvatar
                      taskId={displayAgent.id}
                      nodeId={nodeId}
                      sessionId={displayAgent.sessionId}
                      label={displayAgent.name}
                      spec={pokemonSpec}
                      size="xl"
                      boxClassName="h-[158px] w-[158px]"
                      status={liveStatus === 'offline' ? 'offline' : null}
                    />
                  </button>
                ) : (
                  <div
                    data-testid="agent-detail-avatar"
                    title={partnerName}
                    className={`relative z-[1] ${agentNodeOffline ? 'opacity-65 grayscale' : ''}`}
                  >
                    <PokemonAvatar
                      taskId={displayAgent.id}
                      nodeId={nodeId}
                      sessionId={displayAgent.sessionId}
                      label={displayAgent.name}
                      spec={pokemonSpec}
                      size="xl"
                      boxClassName="h-[158px] w-[158px]"
                      status={liveStatus === 'offline' ? 'offline' : null}
                    />
                  </div>
                )}
              </div>

              {/* Left-aligned Name (20px) + C14 Easter-egg Gold Title (14px) + Genus (13px) */}
              <div className="text-left">
                <div className="flex flex-wrap items-baseline gap-2">
                  <h2 className="truncate text-[20px] font-semibold leading-snug text-foreground">
                    {displayAgent.name}
                  </h2>
                  {easterEggTitle && (
                    <span
                      data-testid="agent-drawer-easter-egg"
                      className="shrink-0 text-[14px] font-medium leading-none text-[#905800] dark:text-[#FFD16A]"
                    >
                      {easterEggTitle}
                    </span>
                  )}
                </div>

                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[13px] text-muted-foreground">
                  {displayAgent.avatarPokemonId == null ? (
                    <span data-testid="agent-drawer-partner-name">未选定伙伴宝可梦</span>
                  ) : partnerDiffersFromName ? (
                    <span data-testid="agent-drawer-partner-name">{partnerName}</span>
                  ) : (
                    <span data-testid="agent-drawer-partner-name" className="sr-only">
                      {partnerName}
                    </span>
                  )}
                  {partnerDiffersFromName && partnerDexMeta?.genus && (
                    <span aria-hidden="true" className="opacity-50">·</span>
                  )}
                  {partnerDexMeta?.genus && (
                    <span data-testid="agent-drawer-pokemon-genus">
                      {partnerDexMeta.genus}
                    </span>
                  )}
                </div>

                {canPickInitialPokemon && agentsCtx && (
                  <button
                    type="button"
                    data-testid="agent-drawer-pick-pokemon-btn"
                    onClick={() => setPokemonPickerOpen(true)}
                    className="friday-gba-btn-secondary mt-2 inline-flex h-7 items-center px-2.5 text-[12px] font-medium text-primary"
                  >
                    选择伙伴宝可梦
                  </button>
                )}

                {!agentNodeOffline && progression.availableEvolutions.length > 0 && (
                  <button
                    type="button"
                    data-testid="agent-drawer-evolve-btn"
                    onClick={() =>
                      setEvolutionModal({
                        evolutions: progression.availableEvolutions,
                        previewOnly: false,
                      })
                    }
                    className="animate-pulse mt-2 inline-flex h-8 items-center gap-1 rounded-sm bg-amber-400 px-3 text-[12px] font-bold text-slate-950 transition-colors hover:bg-amber-300"
                  >
                    <Zap className="h-3.5 w-3.5" />
                    <span>立即进化</span>
                  </button>
                )}
              </div>

              {/* Dedicated 42px Status Row (4-dot PixelBusyMatrix moved here cleanly) */}
              <div className="mt-2.5 flex min-h-[42px] items-center justify-between gap-2 border-y border-[var(--surface-hairline)] text-[14px]">
                <span className="text-muted-foreground">状态</span>
                <span
                  data-testid="agent-drawer-live-status"
                  className={`inline-flex items-center gap-2 font-medium ${
                    liveStatus === 'busy'
                      ? 'text-foreground'
                      : liveStatusMeta.textClass
                  }`}
                >
                  {liveStatus === 'busy' && (
                    <PixelBusyMatrix className="h-[14px] w-[14px] shrink-0" />
                  )}
                  <span>{agentNodeOffline ? '节点离线' : liveStatusMeta.label}</span>
                </span>
              </div>

              {/* 2×2 Capability Grid (150×60px each, gap 8px, label 13px / value 14px, plain text types, inline engine switch) */}
              <div className="my-3.5 grid grid-cols-2 gap-2">
                <div
                  className="flex min-h-[60px] flex-col justify-center bg-[var(--surface-active)] px-3 py-2"
                  style={{ clipPath: 'var(--gba-cut-sm)' }}
                >
                  <div className="text-[13px] leading-tight text-muted-foreground">职能</div>
                  <div
                    data-testid="agent-drawer-role-badge"
                    className="mt-1 truncate text-[14px] font-medium leading-tight text-foreground"
                  >
                    {displayAgent.role || '成员'}
                  </div>
                </div>

                <div
                  className="flex min-h-[60px] flex-col justify-center bg-[var(--surface-active)] px-3 py-2"
                  style={{ clipPath: 'var(--gba-cut-sm)' }}
                >
                  <div className="text-[13px] leading-tight text-muted-foreground">引擎</div>
                  <div className="mt-1 flex min-w-0 items-center justify-between gap-1">
                    <span
                      data-testid="agent-drawer-provider-badge"
                      className="truncate text-[14px] font-medium leading-tight text-foreground"
                    >
                      {displayAgent.provider || 'agy'}
                    </span>
                    {displayAgent.status !== 'archived' && (
                      <button
                        type="button"
                        data-testid="agent-drawer-switch-provider-btn"
                        disabled={agentNodeOffline}
                        aria-label="切换底层引擎"
                        title={agentNodeOffline ? '节点离线不可切换' : '切换底层 CLI 引擎'}
                        onClick={() => {
                          setActionError(null);
                          setSwitchProviderOpen(true);
                        }}
                        className="inline-flex shrink-0 items-center text-muted-foreground transition-colors hover:text-primary disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <ChevronsUpDown className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                  {(displayAgent.model || displayAgent.reasoningEffort) && (
                    <div
                      data-testid="agent-drawer-model-badge"
                      title={[displayAgent.model, displayAgent.reasoningEffort].filter(Boolean).join(' · ')}
                      className="mt-0.5 truncate font-mono text-[11px] leading-tight text-muted-foreground"
                    >
                      {[displayAgent.model, displayAgent.reasoningEffort].filter(Boolean).join(' · ')}
                    </div>
                  )}
                </div>

                <div
                  className="flex min-h-[60px] flex-col justify-center bg-[var(--surface-active)] px-3 py-2"
                  style={{ clipPath: 'var(--gba-cut-sm)' }}
                >
                  <div className="text-[13px] leading-tight text-muted-foreground">属性</div>
                  <div
                    data-testid="agent-drawer-pokemon-types"
                    className="mt-1 truncate text-[14px] font-medium leading-tight text-foreground"
                  >
                    {partnerDexMeta && partnerDexMeta.types.length > 0
                      ? partnerDexMeta.types.join(' / ')
                      : '—'}
                  </div>
                </div>

                <div
                  className="flex min-h-[60px] flex-col justify-center bg-[var(--surface-active)] px-3 py-2"
                  style={{ clipPath: 'var(--gba-cut-sm)' }}
                >
                  <div className="text-[13px] leading-tight text-muted-foreground">特性</div>
                  <div
                    data-testid="agent-drawer-pokemon-abilities"
                    className="mt-1 truncate text-[14px] font-medium leading-tight text-foreground"
                    title={partnerDexMeta?.abilities.join(' / ') || undefined}
                  >
                    {partnerDexMeta && partnerDexMeta.abilities.length > 0
                      ? partnerDexMeta.abilities.join(' / ')
                      : '—'}
                  </div>
                </div>
              </div>

              {/* Standard GBA EXP Gauge (exact numbers in tooltip + sr-only readouts) */}
              <div
                data-testid="agent-drawer-exp-bar"
                aria-label="伙伴经验进度"
                aria-valuenow={progression.levelProgressPct}
                title={expTooltipText}
                className="my-1.5 w-full"
              >
                <PixelExpBar
                  progress={progression.levelProgressPct}
                  isMaxLevel={progression.isMaxLevel}
                />
                <span data-testid="agent-drawer-exp-summary" className="sr-only">
                  {progression.isMaxLevel
                    ? `MAX · ${progression.exp.toLocaleString('en-US')} EXP`
                    : `${progression.exp.toLocaleString('en-US')} / ${progression.nextLevelExp.toLocaleString('en-US')} EXP`}
                </span>
                <span data-testid="agent-drawer-exp-tokens" className="sr-only">
                  累计非缓存 Token：{formatCompactTokens(progression.expTokens)}
                </span>
              </div>

              {/* Bottom 2×2 Quick Actions (149×40px, gap 10px: 发起单聊/终端 + 目录/编辑) */}
              <div className="mt-4 grid grid-cols-2 gap-[10px]">
                {onOpenDm && (
                  <button
                    type="button"
                    data-testid="agent-drawer-action-dm"
                    title={agentNodeOffline ? '查看历史单聊记录（离线只读）' : '发起单聊'}
                    onClick={() => onOpenDm(displayAgent)}
                    className="friday-gba-btn-primary inline-flex h-10 items-center justify-center text-[14px] font-medium"
                  >
                    <span>{agentNodeOffline ? '单聊历史' : '发起单聊'}</span>
                  </button>
                )}
                <button
                  type="button"
                  data-testid="agent-drawer-action-terminal"
                  disabled={agentNodeOffline}
                  title={agentNodeOffline ? '所属节点离线，无法打开终端' : '打开终端'}
                  onClick={() => onOpenTerminal(displayAgent)}
                  className={`${
                    onOpenDm ? 'friday-gba-btn-secondary' : 'friday-gba-btn-primary'
                  } inline-flex h-10 items-center justify-center text-[14px] font-medium disabled:cursor-not-allowed disabled:opacity-45`}
                >
                  <span>终端</span>
                </button>
                <button
                  type="button"
                  data-testid="agent-drawer-action-workspace"
                  disabled={agentNodeOffline}
                  title={agentNodeOffline ? '所属节点离线，无法访问远端目录' : (displayAgent.workspaceDir || displayAgent.launchCwd || '打开工作目录')}
                  onClick={() => {
                    onOpenWorkspace(displayAgent);
                    onClose();
                  }}
                  className="friday-gba-btn-secondary inline-flex h-10 items-center justify-center text-[14px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <span>目录</span>
                </button>
                {onEditAgent && (
                  <button
                    type="button"
                    data-testid="agent-drawer-action-edit"
                    disabled={agentNodeOffline}
                    title={agentNodeOffline ? '所属节点离线，暂不支持编辑' : '编辑人员'}
                    onClick={() => onEditAgent(displayAgent)}
                    className="friday-gba-btn-secondary inline-flex h-10 items-center justify-center text-[14px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <span>编辑</span>
                  </button>
                )}
              </div>
            </aside>

            {/* Right 3-Tab Summary Content (818px): 档案 | 项目 | 记录 */}
            <div className="flex min-w-0 flex-col">
              <div
                role="tablist"
                aria-label="人员档案页签"
                className="flex min-h-[51px] items-center gap-[26px] border-b border-[var(--surface-hairline)]"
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
                        职责介绍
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
                    <div className="divide-y divide-[var(--surface-hairline)]">
                      {DOC_TABS.map((tab) => (
                        <button
                          key={tab.filename}
                          type="button"
                          data-testid={`agent-drawer-doc-open-${tab.filename}`}
                          disabled={agentNodeOffline}
                          title={agentNodeOffline ? '所属节点离线，无法读取远端文档' : `打开 ${tab.label}`}
                          onClick={() => onOpenFile?.(displayAgent, tab.filename)}
                          className="flex min-h-[49px] w-full items-center justify-between gap-3 px-1.5 text-left text-[14.5px] text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                        >
                          <span className="truncate font-mono">{tab.label}</span>
                          <span className="inline-flex shrink-0 items-center gap-1 text-[13px] text-muted-foreground">
                            <span>{tab.description}</span>
                            <ChevronRight className="h-4 w-4" />
                          </span>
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
                                      ? 'font-pixel bg-amber-500/15 text-amber-600 dark:text-amber-300'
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
                                        ? 'font-pixel bg-amber-500/15 text-amber-600 dark:text-amber-300'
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
                              <span className="font-mono text-amber-600 dark:text-amber-300">
                                {entry.expTokens > 0 ? `+${formatCompactTokens(entry.expTokens)} Token` : '0 Token'}
                              </span>
                              {entry.hasHandoff && (
                                <span
                                  data-testid={`agent-drawer-history-handoff-${entry.id}`}
                                  className="rounded-sm bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-medium text-emerald-700 dark:text-emerald-300"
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
                          className="friday-gba-btn-secondary inline-flex h-7 items-center gap-1 px-2.5 text-[11px] font-medium text-amber-600 dark:text-amber-300"
                        >
                          <RotateCcw className="h-3 w-3" />
                          <span>重置会话</span>
                        </button>
                      </div>

                      {confirmResetOpen && (
                        <div
                          data-testid="agent-drawer-reset-confirm"
                          className="space-y-2 rounded-sm bg-amber-500/10 p-3 text-[11px]"
                        >
                          <p className="leading-relaxed text-amber-800 dark:text-amber-200">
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
                              className="inline-flex h-7 items-center gap-1 rounded-sm bg-amber-600 px-2.5 text-[11px] font-medium text-white hover:bg-amber-500 disabled:opacity-50"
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

      {switchProviderOpen && (
        <AgentSwitchProviderModal
          open
          agent={displayAgent}
          isOnlineOrBusy={liveStatus === 'busy' || liveStatus === 'idle'}
          onSwitched={(result) => {
            setFetchedProfile((prev) => ({
              ...(prev ?? asFullAgentProfile(displayAgent)),
              ...result.agent,
              provider: result.agent.provider,
              model: result.agent.model ?? null,
              reasoningEffort: result.agent.reasoningEffort ?? null,
              sessionId: result.agent.sessionId ?? null,
              alive: result.agent.alive ?? false,
              busy: result.agent.busy ?? false,
            }));
            setSessionHistoryVersion((v) => v + 1);
            setActionError(null);
          }}
          onClose={() => setSwitchProviderOpen(false)}
        />
      )}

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
}

/** Right-side slide-over drawer displaying an Agent's full profile, active/archived projects, assigned tasks, and editable AGENTS.md / memory.md documents. */
export default function AgentDetailDrawer({
  agent,
  open,
  ...rest
}: AgentDetailDrawerProps) {
  if (!open || !agent) return null;
  return (
    <AgentDetailDrawerContent
      key={`${normalizePeerId(agent.nodeId)}:${agent.id}`}
      agent={agent}
      {...rest}
    />
  );
}
