import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowLeftRight,
  ChevronDown,
  ChevronRight,
  FileText,
  MessageCircle,
  Pencil,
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
  PokemonAvatar,
  PokemonAvatarPickerModal,
  type ParticipantLiveStatus,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { api } from '@/shared/api';
import { useBusySessionIdSetOptional } from '@/shared/context/SessionProtectionContext';
import {
  formatPlatformBadge,
  FRIDAY_SYNC_DELTA_EVENT,
  isLocalNode,
  isRemoteNode,
  normalizePeerId,
  toSupportedProvider,
  type PlatformBadge,
} from '@/shared/nodeRouting';
import type { SyncDeltaEvent } from '@shared/sync-contract';
import {
  getProviderDisplayLabel,
  LLMProviderLogo,
  PixelBusyMatrix,
  PixelExpBar,
  PixelFolderIcon,
  PixelTerminalIcon,
  PokemonTypeBadge,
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

const DOC_TABS: ReadonlyArray<{ filename: AgentDocumentFilename; label: string }> = [
  { filename: 'AGENTS.md', label: 'AGENTS.md' },
  { filename: 'memory.md', label: 'memory.md' },
];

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

  // Close on Escape key (yield to nested evolution, Pokémon picker, or engine switch modal when open).
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !evolutionModal && !pokemonPickerOpen && !switchProviderOpen) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [evolutionModal, onClose, pokemonPickerOpen, switchProviderOpen]);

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
  const workspacePath = displayAgent.workspaceDir || displayAgent.launchCwd || '';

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
        {/* Full-Page Summary Top Bar */}
        <header className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-6">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              data-testid="agent-detail-back-btn"
              aria-label="返回"
              onClick={onClose}
              className="friday-gba-btn-secondary inline-flex h-8 shrink-0 items-center gap-1.5 px-2.5 text-xs font-medium"
            >
              <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
              <span>返回</span>
            </button>
            <h2 className="truncate text-[15px] font-semibold text-foreground">
              {displayAgent.name}
            </h2>
            <span
              data-testid="agent-drawer-live-status"
              className={`inline-flex shrink-0 items-center gap-1.5 text-[11px] font-medium ${liveStatusMeta.textClass}`}
            >
              {liveStatus === 'busy' ? (
                <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
              ) : (
                <span className={`h-1.5 w-1.5 rounded-full ${liveStatusMeta.dotClass}`} />
              )}
              <span>{liveStatusMeta.label}</span>
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
            <span
              data-testid="agent-drawer-platform-badge"
              className="font-pixel rounded-sm bg-[var(--surface-bubble)] px-2 py-0.5 text-[10px] uppercase leading-none text-muted-foreground"
            >
              {platformTag}
            </span>
          </div>
        </header>

        {agentNodeOffline && (
          <div
            data-testid="agent-drawer-offline-banner"
            className="shrink-0 border-b border-[var(--surface-hairline)] bg-[var(--surface-bubble)] px-6 py-2 text-[11px] text-muted-foreground"
          >
            所属节点当前离线（离线只读），仅可查看本地镜像档案与历史单聊记录。
          </div>
        )}

        {actionError && (
          <div
            data-testid="agent-drawer-action-error"
            role="alert"
            className="shrink-0 border-b border-[var(--surface-hairline)] bg-destructive/10 px-6 py-2 text-[11px] text-destructive"
          >
            {actionError}
          </div>
        )}

        {/* Full-Page 2-Column GBA Summary Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          <div className="mx-auto grid w-full max-w-[1280px] grid-cols-1 gap-6 lg:grid-cols-[360px_minmax(0,1fr)]">
            {/* Left Fixed Identity Stage (~360px) */}
            <aside
              data-testid="agent-drawer-progression"
              className="friday-gba-card flex flex-col gap-4 self-start p-5"
            >
              {/* NO. & LV. Header */}
              <div className="flex items-center justify-between gap-2">
                <span className="font-pixel text-[11px] tracking-wide text-muted-foreground">
                  {displayAgent.avatarPokemonId == null ? 'NO.----' : `NO.${paddedDexNo}`}
                </span>
                <span
                  data-testid="agent-drawer-level"
                  data-max-level={progression.isMaxLevel ? 'true' : 'false'}
                  className="font-pixel text-[11px] leading-none tabular-nums text-amber-600 dark:text-amber-300"
                >
                  LV.{progression.level}
                  {progression.isMaxLevel ? ' MAX' : ''}
                </span>
              </div>

              {/* Sprite Stage + Name + Genus-only Subtitle */}
              <div className="flex flex-col items-center gap-2.5 py-2 text-center">
                {canPickInitialPokemon ? (
                  <button
                    type="button"
                    data-testid="agent-detail-avatar"
                    aria-label="选择伙伴宝可梦"
                    title="点击选择伙伴宝可梦"
                    onClick={() => setPokemonPickerOpen(true)}
                    className="relative cursor-pointer rounded-sm p-1 ring-1 ring-primary/45 transition-all hover:ring-2 hover:ring-primary"
                  >
                    <PokemonAvatar
                      taskId={displayAgent.id}
                      nodeId={nodeId}
                      sessionId={displayAgent.sessionId}
                      label={displayAgent.name}
                      spec={pokemonSpec}
                      size="lg"
                      boxClassName="h-20 w-20"
                      status={liveStatus}
                    />
                  </button>
                ) : (
                  <div
                    data-testid="agent-detail-avatar"
                    title={partnerName}
                    className={`relative ${agentNodeOffline ? 'opacity-65 grayscale' : ''}`}
                  >
                    <PokemonAvatar
                      taskId={displayAgent.id}
                      nodeId={nodeId}
                      sessionId={displayAgent.sessionId}
                      label={displayAgent.name}
                      spec={pokemonSpec}
                      size="lg"
                      boxClassName="h-20 w-20"
                      status={liveStatus}
                    />
                  </div>
                )}

                <div className="space-y-1">
                  <div
                    data-testid="agent-drawer-partner-name"
                    className="text-base font-semibold text-foreground"
                  >
                    {displayAgent.avatarPokemonId == null ? '未选定伙伴宝可梦' : partnerName}
                  </div>
                  {partnerDexMeta?.genus && (
                    <div
                      data-testid="agent-drawer-pokemon-genus"
                      className="text-xs text-muted-foreground"
                    >
                      {partnerDexMeta.genus}
                    </div>
                  )}
                </div>

                {canPickInitialPokemon && agentsCtx && (
                  <button
                    type="button"
                    data-testid="agent-drawer-pick-pokemon-btn"
                    onClick={() => setPokemonPickerOpen(true)}
                    className="friday-gba-btn-secondary inline-flex h-7 items-center px-2.5 text-[11px] font-medium text-primary"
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
                    className="animate-pulse inline-flex h-7 items-center gap-1 rounded-sm bg-amber-400 px-3 text-[11px] font-bold text-slate-950 transition-colors hover:bg-amber-300"
                  >
                    <Zap className="h-3 w-3" />
                    <span>立即进化</span>
                  </button>
                )}
              </div>

              {/* 2×2 Capability Grid: 职能 / 引擎 / 属性 / 特性 */}
              <div className="grid grid-cols-2 gap-2 text-xs">
                <div className="rounded-sm bg-[var(--surface-active)] px-3 py-2">
                  <div className="text-[10px] text-muted-foreground">职能</div>
                  <div
                    data-testid="agent-drawer-role-badge"
                    className="mt-1 truncate text-xs font-medium text-foreground"
                  >
                    {displayAgent.role || '成员'}
                  </div>
                </div>

                <div className="rounded-sm bg-[var(--surface-active)] px-3 py-2">
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-[10px] text-muted-foreground">引擎</span>
                    {displayAgent.status !== 'archived' && (
                      <button
                        type="button"
                        data-testid="agent-drawer-switch-provider-btn"
                        disabled={agentNodeOffline}
                        title={agentNodeOffline ? '节点离线不可切换' : '切换底层 CLI 引擎'}
                        onClick={() => {
                          setActionError(null);
                          setSwitchProviderOpen(true);
                        }}
                        className="inline-flex items-center gap-0.5 text-[10px] font-medium text-primary transition-colors hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <ArrowLeftRight className="h-2.5 w-2.5 shrink-0" />
                        <span>切换</span>
                      </button>
                    )}
                  </div>
                  <div
                    data-testid="agent-drawer-provider-badge"
                    className="mt-1 inline-flex max-w-full items-center gap-1.5 font-mono text-xs text-foreground"
                  >
                    <LLMProviderLogo
                      provider={toSupportedProvider(displayAgent.provider)}
                      className="h-3.5 w-3.5 shrink-0"
                    />
                    <span className="truncate">{displayAgent.provider || 'agy'}</span>
                  </div>
                  {(displayAgent.model || displayAgent.reasoningEffort) && (
                    <div
                      data-testid="agent-drawer-model-badge"
                      title={[displayAgent.model, displayAgent.reasoningEffort].filter(Boolean).join(' · ')}
                      className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground"
                    >
                      {[displayAgent.model, displayAgent.reasoningEffort].filter(Boolean).join(' · ')}
                    </div>
                  )}
                </div>

                <div className="rounded-sm bg-[var(--surface-active)] px-3 py-2">
                  <div className="text-[10px] text-muted-foreground">属性</div>
                  <div
                    data-testid="agent-drawer-pokemon-types"
                    className="mt-1 flex flex-wrap items-center gap-1"
                  >
                    {partnerDexMeta && partnerDexMeta.types.length > 0 ? (
                      partnerDexMeta.types.map((type) => (
                        <PokemonTypeBadge key={type} type={type} />
                      ))
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </div>
                </div>

                <div className="rounded-sm bg-[var(--surface-active)] px-3 py-2">
                  <div className="text-[10px] text-muted-foreground">特性</div>
                  <div
                    data-testid="agent-drawer-pokemon-abilities"
                    className="mt-1 truncate text-xs text-foreground"
                    title={partnerDexMeta?.abilities.join(' / ') || undefined}
                  >
                    {partnerDexMeta && partnerDexMeta.abilities.length > 0
                      ? partnerDexMeta.abilities.join(' / ')
                      : '—'}
                  </div>
                </div>
              </div>

              {/* GBA Segmented EXP Gauge & Readout */}
              <div className="space-y-1.5">
                <div
                  data-testid="agent-drawer-exp-bar"
                  aria-label="伙伴经验进度"
                  aria-valuenow={progression.levelProgressPct}
                >
                  <PixelExpBar
                    progress={progression.levelProgressPct}
                    isMaxLevel={progression.isMaxLevel}
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] tabular-nums text-muted-foreground">
                  <span data-testid="agent-drawer-exp-summary">
                    {progression.isMaxLevel
                      ? `MAX · ${progression.exp.toLocaleString('en-US')} EXP`
                      : `${progression.exp.toLocaleString('en-US')} / ${progression.nextLevelExp.toLocaleString('en-US')} EXP`}
                  </span>
                  <span data-testid="agent-drawer-exp-tokens">
                    累计非缓存 Token：{formatCompactTokens(progression.expTokens)}
                  </span>
                </div>
              </div>

              {/* Bottom 4 Quick Actions */}
              <div className="grid grid-cols-2 gap-2 pt-1">
                {onOpenDm && (
                  <button
                    type="button"
                    data-testid="agent-drawer-action-dm"
                    title={agentNodeOffline ? '查看历史单聊记录（离线只读）' : '发起单聊'}
                    onClick={() => onOpenDm(displayAgent)}
                    className="friday-gba-btn-primary col-span-2 inline-flex h-8 items-center justify-center gap-1.5 text-xs font-medium"
                  >
                    <MessageCircle className="h-3.5 w-3.5" />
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
                    onOpenDm ? 'friday-gba-btn-secondary' : 'friday-gba-btn-primary col-span-2'
                  } inline-flex h-8 items-center justify-center gap-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-45`}
                >
                  <PixelTerminalIcon className="h-3.5 w-3.5" />
                  <span>终端</span>
                </button>
                <button
                  type="button"
                  data-testid="agent-drawer-action-workspace"
                  disabled={agentNodeOffline}
                  title={agentNodeOffline ? '所属节点离线，无法访问远端目录' : '打开工作目录'}
                  onClick={() => {
                    onOpenWorkspace(displayAgent);
                    onClose();
                  }}
                  className="friday-gba-btn-secondary inline-flex h-8 items-center justify-center gap-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <PixelFolderIcon className="h-3.5 w-3.5" />
                  <span>目录</span>
                </button>
                {onEditAgent && (
                  <button
                    type="button"
                    data-testid="agent-drawer-action-edit"
                    disabled={agentNodeOffline}
                    title={agentNodeOffline ? '所属节点离线，暂不支持编辑' : '编辑人员'}
                    onClick={() => onEditAgent(displayAgent)}
                    className="friday-gba-btn-secondary col-span-2 inline-flex h-8 items-center justify-center gap-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Pencil className="h-3 w-3" />
                    <span>编辑</span>
                  </button>
                )}
              </div>
            </aside>

            {/* Right 3-Tab Summary Content: 档案 | 项目 | 记录 */}
            <div className="flex min-w-0 flex-col gap-4">
              <div
                role="tablist"
                aria-label="人员档案页签"
                className="flex items-center gap-1 border-b border-[var(--surface-hairline)]"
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
                      className={`inline-flex h-9 items-center gap-1.5 border-b-2 px-3.5 text-xs font-medium transition-colors ${
                        isActive
                          ? 'border-primary text-foreground'
                          : 'border-transparent text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <span>{tab.label}</span>
                      {'count' in tab && tab.count > 0 && (
                        <span className="text-[11px] tabular-nums text-muted-foreground">
                          {tab.count}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Tab 1: 档案 */}
              {activeTab === 'profile' && (
                <div className="space-y-4 text-xs">
                  {workspacePath && (
                    <section className="friday-gba-card space-y-1.5 p-4">
                      <h3 className="text-[11px] font-semibold text-muted-foreground">工作目录</h3>
                      <p className="break-all font-mono text-xs text-foreground/90">
                        {workspacePath}
                      </p>
                    </section>
                  )}

                  <section data-testid="agent-drawer-docs-section" className="space-y-2.5">
                    <h3 className="text-[11px] font-semibold text-muted-foreground">个人文档</h3>
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      {DOC_TABS.map((tab) => (
                        <button
                          key={tab.filename}
                          type="button"
                          data-testid={`agent-drawer-doc-open-${tab.filename}`}
                          disabled={agentNodeOffline}
                          title={agentNodeOffline ? '所属节点离线，无法读取远端文档' : `打开 ${tab.label}`}
                          onClick={() => onOpenFile?.(displayAgent, tab.filename)}
                          className="friday-gba-card flex items-center gap-2 px-3.5 py-3 text-left font-mono text-xs text-foreground transition-colors disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate">{tab.label}</span>
                        </button>
                      ))}
                    </div>
                  </section>
                </div>
              )}

              {/* Tab 2: 项目 */}
              {activeTab === 'projects' && (
                <div className="space-y-5 text-xs">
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
                <div className="space-y-5 text-xs">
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
