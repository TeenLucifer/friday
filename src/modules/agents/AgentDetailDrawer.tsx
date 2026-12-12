import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Archive,
  ArrowLeftRight,
  BookOpen,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  FolderKanban,
  History,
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
  getProviderBadgeClass,
  getProviderDisplayLabel,
  LLMProviderLogo,
  PixelBusyMatrix,
  PixelCloseIcon,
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
    className: 'border-slate-400/35 bg-slate-500/10 text-slate-600 dark:text-slate-300',
  },
  in_progress: {
    label: '进行中',
    className: 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300',
  },
  in_review: {
    label: '待验收',
    className: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  },
  done: {
    label: '已完成',
    className: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  },
  archived: {
    label: '已归档',
    className: 'border-border/70 bg-muted/60 text-muted-foreground',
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
  badgeClass: string;
} {
  if (status === 'busy') {
    return {
      label: '工作中',
      dotClass: 'bg-emerald-500',
      badgeClass: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
    };
  }
  if (status === 'idle') {
    return {
      label: '待命中',
      dotClass: 'bg-sky-500',
      badgeClass: 'border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-300',
    };
  }
  return {
    label: '未启动',
    dotClass: 'bg-muted-foreground/50',
    badgeClass: 'border-border/70 bg-muted/50 text-muted-foreground',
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

  const [fetchedProfile, setFetchedProfile] = useState<AgentFullProfileRecord | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(true);
  const [archivedOpen, setArchivedOpen] = useState(true);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [resettingSession, setResettingSession] = useState(false);
  const [pokemonPickerOpen, setPokemonPickerOpen] = useState(false);
  const [switchProviderOpen, setSwitchProviderOpen] = useState(false);
  const [sessionHistoryOpen, setSessionHistoryOpen] = useState(false);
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

  // Lazily fetch archived engine & session history when the collapsible panel is expanded or refreshed.
  useEffect(() => {
    if (!sessionHistoryOpen) return;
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
  }, [agent.id, agentNodeOffline, nodeId, selfPeerId, sessionHistoryOpen, sessionHistoryVersion]);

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
        badgeClass: 'border-border/70 bg-muted/60 text-muted-foreground',
      }
    : getLiveStatusMeta(liveStatus);
  const matchedNodePlatform = nodes.find((n) => normalizePeerId(n.id, selfPeerId) === nodeId)?.platform;
  const platformTag = getPlatformTag(displayAgent, matchedNodePlatform, selfPeerId);

  const handleConfirmResetSession = async () => {
    if (!agentsCtx) return;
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

  return (
    <div
      data-escape-layer
      data-testid="agent-detail-drawer-backdrop"
      className="fixed inset-0 z-[9500] flex justify-end bg-background/45 backdrop-blur-[1px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={`人员档案：${displayAgent.name}`}
        data-testid="agent-detail-drawer"
        className="flex h-full w-[460px] max-w-[92vw] flex-col rounded-none border-l border-border bg-card text-card-foreground shadow-2xl"
      >
        {/* Drawer Header: Read-only Lifetime-Bound Partner Avatar + Identity + Platform/Provider + Quick Actions */}
        <div className="shrink-0 border-b border-border bg-background/40 px-4 py-3.5">
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-3">
              {canPickInitialPokemon ? (
                <button
                  type="button"
                  data-testid="agent-detail-avatar"
                  aria-label="选择伙伴宝可梦"
                  title="点击选择伙伴宝可梦"
                  onClick={() => setPokemonPickerOpen(true)}
                  className="relative shrink-0 cursor-pointer rounded-md ring-1 ring-primary/45 transition-all hover:ring-2 hover:ring-primary"
                >
                  <PokemonAvatar
                    taskId={displayAgent.id}
                    nodeId={nodeId}
                    sessionId={displayAgent.sessionId}
                    label={displayAgent.name}
                    spec={pokemonSpec}
                    size="md"
                    boxClassName="h-10 w-10"
                    status={liveStatus}
                  />
                </button>
              ) : (
                <div
                  data-testid="agent-detail-avatar"
                  title={partnerName}
                  className={`relative shrink-0 rounded-md ${agentNodeOffline ? 'opacity-65 grayscale' : ''}`}
                >
                  <PokemonAvatar
                    taskId={displayAgent.id}
                    nodeId={nodeId}
                    sessionId={displayAgent.sessionId}
                    label={displayAgent.name}
                    spec={pokemonSpec}
                    size="md"
                    boxClassName="h-10 w-10"
                    status={liveStatus}
                  />
                </div>
              )}
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <h2 className="truncate text-base font-semibold text-foreground">
                    {displayAgent.name}
                  </h2>
                  <span
                    data-testid="agent-drawer-live-status"
                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium ${liveStatusMeta.badgeClass}`}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${liveStatusMeta.dotClass}`} />
                    {liveStatusMeta.label}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                  <span
                    data-testid="agent-drawer-role-badge"
                    className="rounded border border-primary/35 bg-primary/10 px-1.5 py-0.5 font-medium text-primary"
                  >
                    {displayAgent.role || '成员'}
                  </span>
                  <span
                    data-testid="agent-drawer-platform-badge"
                    className="font-pixel rounded-[2px] border border-border/70 bg-muted/70 px-1.5 py-0.5 text-[8px] leading-none text-muted-foreground"
                  >
                    {platformTag}
                  </span>
                  <span
                    data-testid="agent-drawer-provider-badge"
                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono uppercase ${getProviderBadgeClass(displayAgent.provider)}`}
                  >
                    <LLMProviderLogo
                      provider={toSupportedProvider(displayAgent.provider)}
                      className="h-3 w-3 shrink-0"
                    />
                    <span>{displayAgent.provider || 'agy'}</span>
                  </span>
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
                      className="inline-flex items-center gap-1 rounded border border-border/80 bg-background px-1.5 py-0.5 text-[10px] font-medium text-foreground transition-colors hover:border-primary/60 hover:text-primary disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      <ArrowLeftRight className="h-2.5 w-2.5 shrink-0" />
                      <span>切换引擎</span>
                    </button>
                  )}
                </div>
              </div>
            </div>

            <button
              type="button"
              aria-label="关闭人员详情抽屉"
              onClick={onClose}
              className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <PixelCloseIcon className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* Quick Actions Bar */}
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-testid="agent-drawer-action-terminal"
              disabled={agentNodeOffline}
              title={agentNodeOffline ? '所属节点离线，无法打开终端' : '打开终端'}
              onClick={() => onOpenTerminal(displayAgent)}
              className="friday-pixel-btn inline-flex h-7 items-center gap-1.5 bg-primary px-2.5 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <PixelTerminalIcon className="h-3.5 w-3.5" />
              <span>终端</span>
            </button>
            {onOpenDm && (
              <button
                type="button"
                data-testid="agent-drawer-action-dm"
                title={agentNodeOffline ? '查看历史单聊记录（离线只读）' : '发起单聊'}
                onClick={() => onOpenDm(displayAgent)}
                className="inline-flex h-7 items-center gap-1.5 rounded border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:border-primary/60 hover:text-primary"
              >
                <MessageCircle className="h-3.5 w-3.5" />
                <span>{agentNodeOffline ? '单聊历史' : '单聊'}</span>
              </button>
            )}
            <button
              type="button"
              data-testid="agent-drawer-action-workspace"
              disabled={agentNodeOffline}
              title={agentNodeOffline ? '所属节点离线，无法访问远端目录' : '打开工作目录'}
              onClick={() => {
                onOpenWorkspace(displayAgent);
                onClose();
              }}
              className="inline-flex h-7 items-center gap-1.5 rounded border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:border-primary/60 hover:text-primary disabled:cursor-not-allowed disabled:opacity-45"
            >
              <PixelFolderIcon className="h-3.5 w-3.5" />
              <span>打开目录</span>
            </button>
            {onEditAgent && (
              <button
                type="button"
                data-testid="agent-drawer-action-edit"
                disabled={agentNodeOffline}
                title={agentNodeOffline ? '所属节点离线，暂不支持编辑' : '编辑人员'}
                onClick={() => onEditAgent(displayAgent)}
                className="inline-flex h-7 items-center gap-1.5 rounded border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:border-primary/60 hover:text-primary disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Pencil className="h-3 w-3" />
                <span>编辑</span>
              </button>
            )}
            {displayAgent.sessionId && displayAgent.status !== 'archived' && agentsCtx && !agentNodeOffline && (
              <button
                type="button"
                data-testid="agent-drawer-action-reset-session"
                onClick={() => {
                  setActionError(null);
                  setConfirmResetOpen((prev) => !prev);
                }}
                className="inline-flex h-7 items-center gap-1.5 rounded border border-amber-500/45 bg-amber-500/10 px-2.5 text-[11px] font-medium text-amber-700 transition-colors hover:bg-amber-500/20 dark:text-amber-300"
              >
                <RotateCcw className="h-3 w-3" />
                <span>重置会话</span>
              </button>
            )}
          </div>

          {agentNodeOffline && (
            <div
              data-testid="agent-drawer-offline-banner"
              className="mt-2.5 rounded-md border border-border/75 bg-muted/50 px-2.5 py-1.5 text-[11px] text-muted-foreground"
            >
              所属节点当前离线（离线只读），仅可查看本地镜像档案与历史单聊记录。
            </div>
          )}

          {confirmResetOpen && (
            <div
              data-testid="agent-drawer-reset-confirm"
              className="mt-2.5 space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-[11px]"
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
                  className="h-6 rounded border border-border/75 bg-background px-2 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="agent-drawer-reset-confirm-btn"
                  disabled={resettingSession}
                  onClick={() => void handleConfirmResetSession()}
                  className="inline-flex h-6 items-center gap-1 rounded bg-amber-600 px-2 text-[11px] font-medium text-white hover:bg-amber-500 disabled:opacity-50"
                >
                  {resettingSession && <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />}
                  <span>确认重置</span>
                </button>
              </div>
            </div>
          )}

          {actionError && (
            <p data-testid="agent-drawer-action-error" className="mt-2 text-[11px] text-destructive">
              {actionError}
            </p>
          )}
        </div>

        {/* Scrollable Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3.5 text-xs">
          {/* Section 0: Compact Partner Level & EXP */}
          <section
            data-testid="agent-drawer-progression"
            className="space-y-2.5 rounded-md border border-border/80 bg-background/55 p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  data-testid="agent-drawer-partner-name"
                  className="truncate text-xs font-semibold text-foreground"
                >
                  {displayAgent.avatarPokemonId == null ? '未选定伙伴宝可梦' : partnerName}
                </span>
                {canPickInitialPokemon && agentsCtx && (
                  <button
                    type="button"
                    data-testid="agent-drawer-pick-pokemon-btn"
                    onClick={() => setPokemonPickerOpen(true)}
                    className="inline-flex h-6 shrink-0 items-center rounded border border-primary/50 bg-primary/10 px-2 text-[10px] font-medium text-primary transition-colors hover:bg-primary/20"
                  >
                    选择伙伴宝可梦
                  </button>
                )}
              </div>
              <span
                data-testid="agent-drawer-level"
                data-max-level={progression.isMaxLevel ? 'true' : 'false'}
                className={`font-pixel shrink-0 rounded-[2px] border px-1.5 py-0.5 text-[9px] leading-none tabular-nums ${
                  progression.isMaxLevel
                    ? 'border-amber-400/75 bg-amber-400/20 text-amber-600 shadow-[0_0_8px_rgba(245,158,11,0.35)] dark:text-amber-300'
                    : 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300'
                }`}
              >
                Lv.{progression.level}
                {progression.isMaxLevel ? ' MAX' : ''}
              </span>
            </div>

            {/* Official Pokédex Meta (only shown after a partner Pokémon is bound) */}
            {partnerDexMeta && (
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
                  {partnerDexMeta.genus && (
                    <span data-testid="agent-drawer-pokemon-genus">{partnerDexMeta.genus}</span>
                  )}
                  {partnerDexMeta.types.length > 0 && (
                    <span
                      data-testid="agent-drawer-pokemon-types"
                      className="inline-flex items-center gap-1"
                    >
                      {partnerDexMeta.types.map((type) => (
                        <PokemonTypeBadge key={type} type={type} />
                      ))}
                    </span>
                  )}
                  {partnerDexMeta.abilities.length > 0 && (
                    <span data-testid="agent-drawer-pokemon-abilities">
                      特性：{partnerDexMeta.abilities.join(' / ')}
                    </span>
                  )}
                </div>
                {partnerDexMeta.flavorText && (
                  <p
                    data-testid="agent-drawer-pokemon-flavor"
                    title={partnerDexMeta.flavorText}
                    className="line-clamp-2 text-[11px] leading-snug text-muted-foreground"
                  >
                    {partnerDexMeta.flavorText}
                  </p>
                )}
              </div>
            )}

            {/* EXP Progress Bar & Numeric Readout */}
            <div className="space-y-1">
              <div
                role="progressbar"
                aria-label="伙伴经验进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progression.levelProgressPct}
                data-testid="agent-drawer-exp-bar"
                className="h-2 w-full overflow-hidden rounded-full bg-muted/85"
              >
                <div
                  className={`h-full transition-all duration-300 ${
                    progression.isMaxLevel
                      ? 'bg-gradient-to-r from-amber-400 via-yellow-300 to-amber-500'
                      : 'bg-gradient-to-r from-sky-500 to-blue-500'
                  }`}
                  style={{ width: `${progression.levelProgressPct}%` }}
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

            {/* Live Evolve Action (only shown when partner has reached evolution threshold and owning node is online) */}
            {!agentNodeOffline && progression.availableEvolutions.length > 0 && (
              <div className="flex justify-end pt-0.5">
                <button
                  type="button"
                  data-testid="agent-drawer-evolve-btn"
                  onClick={() =>
                    setEvolutionModal({
                      evolutions: progression.availableEvolutions,
                      previewOnly: false,
                    })
                  }
                  className="friday-pixel-btn animate-pulse inline-flex h-7 items-center gap-1 bg-amber-400 px-2.5 text-[11px] font-bold text-slate-950 shadow-[0_0_10px_rgba(245,158,11,0.45)] transition-colors hover:bg-amber-300"
                >
                  <Zap className="h-3 w-3" />
                  <span>立即进化</span>
                </button>
              </div>
            )}
          </section>

          <div aria-hidden="true" className="friday-pixel-divider" />

          {/* Section 1: Active Projects */}
          <section data-testid="agent-drawer-active-projects" className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <FolderKanban className="h-3.5 w-3.5 text-primary/80" />
                <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  活跃项目
                </h3>
                <span className="font-pixel rounded-sm bg-muted px-1.5 py-0.5 text-[9px] tabular-nums text-muted-foreground">
                  {activeProjects.length}
                </span>
                {loadingProfile && <PixelBusyMatrix className="h-2.5 w-2.5" />}
              </div>
            </div>

            {activeProjects.length === 0 ? (
              <div className="rounded border border-dashed border-border/70 px-3 py-2.5 text-center text-[11px] text-muted-foreground/80">
                暂未参与活跃项目
              </div>
            ) : (
              <div className="space-y-1.5">
                {activeProjects.map((proj) => {
                  const isPm = String(proj.memberRole).toLowerCase() === 'pm';
                  const statusMeta = STATUS_BADGE_META[proj.projectStatus] ?? STATUS_BADGE_META.in_progress;
                  return (
                    <button
                      key={`${proj.projectNodeId}:${proj.projectId}`}
                      type="button"
                      data-testid={`agent-drawer-project-${proj.projectId}`}
                      onClick={() => onSelectProject?.(proj.projectId, normalizePeerId(proj.projectNodeId, selfPeerId))}
                      className="flex w-full items-center justify-between gap-2 rounded border border-border/70 bg-background/60 px-2.5 py-2 text-left transition-colors hover:border-primary/55 hover:bg-accent/50"
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate font-medium text-foreground">
                          {proj.projectTitle || proj.projectId}
                        </span>
                        <span
                          className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-semibold leading-none ${
                            isPm
                              ? 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
                              : 'bg-muted text-muted-foreground'
                          }`}
                        >
                          {getMemberRoleLabel(proj.memberRole)}
                        </span>
                      </div>
                      <span
                        className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] leading-none ${statusMeta.className}`}
                      >
                        {statusMeta.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          <div aria-hidden="true" className="friday-pixel-divider" />

          {/* Section 2: Archived / Historical Projects */}
          <section data-testid="agent-drawer-archived-projects" className="space-y-2">
            <button
              type="button"
              aria-expanded={archivedOpen}
              onClick={() => setArchivedOpen((prev) => !prev)}
              className="flex w-full items-center justify-between gap-2 text-left"
            >
              <div className="flex items-center gap-1.5">
                {archivedOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                )}
                <Archive className="h-3.5 w-3.5 text-muted-foreground" />
                <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  归档 / 历史项目
                </h3>
                <span className="font-pixel rounded-sm bg-muted px-1.5 py-0.5 text-[9px] tabular-nums text-muted-foreground">
                  {archivedProjects.length}
                </span>
              </div>
            </button>

            {archivedOpen && (
              archivedProjects.length === 0 ? (
                <div className="rounded border border-dashed border-border/60 px-3 py-2 text-center text-[11px] text-muted-foreground/75">
                  暂无历史归档或解绑项目
                </div>
              ) : (
                <div className="space-y-1.5">
                  {archivedProjects.map((proj) => {
                    const isPm = String(proj.memberRole).toLowerCase() === 'pm';
                    const dateText = formatShortDate(proj.unboundAt || proj.joinedAt);
                    return (
                      <button
                        key={`arch:${proj.projectNodeId}:${proj.projectId}`}
                        type="button"
                        data-testid={`agent-drawer-archived-project-${proj.projectId}`}
                        onClick={() => onSelectProject?.(proj.projectId, normalizePeerId(proj.projectNodeId, selfPeerId))}
                        className="flex w-full items-center justify-between gap-2 rounded border border-border/60 bg-muted/25 px-2.5 py-1.5 text-left opacity-85 transition-all hover:border-primary/50 hover:opacity-100"
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate font-medium text-foreground/90">
                            {proj.projectTitle || proj.projectId}
                          </span>
                          <span
                            className={`shrink-0 rounded px-1 py-0.5 text-[9px] font-semibold leading-none ${
                              isPm
                                ? 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
                                : 'bg-muted text-muted-foreground'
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
              )
            )}
          </section>

          <div aria-hidden="true" className="friday-pixel-divider" />

          {/* Section 3: Personal Document Quick Links (opens in workspace editor tab) */}
          <section data-testid="agent-drawer-docs-section" className="space-y-2">
            <div className="flex items-center gap-1.5">
              <BookOpen className="h-3.5 w-3.5 text-primary/80" />
              <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                个人文档
              </h3>
            </div>

            <div className="grid grid-cols-2 gap-2">
              {DOC_TABS.map((tab) => (
                <button
                  key={tab.filename}
                  type="button"
                  data-testid={`agent-drawer-doc-open-${tab.filename}`}
                  disabled={agentNodeOffline}
                  title={agentNodeOffline ? '所属节点离线，无法读取远端文档' : `打开 ${tab.label}`}
                  onClick={() => onOpenFile?.(displayAgent, tab.filename)}
                  className="flex items-center justify-between gap-2 rounded border border-border/70 bg-background/60 px-2.5 py-2 text-left font-mono text-[11px] text-foreground transition-colors hover:border-primary/55 hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate">{tab.label}</span>
                  </span>
                  <ExternalLink className="h-3 w-3 shrink-0 text-muted-foreground/70" />
                </button>
              ))}
            </div>
          </section>

          {/* Collapsible Engine & Session History */}
          <section data-testid="agent-drawer-session-history" className="space-y-2">
            <button
              type="button"
              data-testid="agent-drawer-session-history-toggle"
              aria-expanded={sessionHistoryOpen}
              onClick={() => setSessionHistoryOpen((prev) => !prev)}
              className="flex w-full items-center justify-between gap-2 text-left text-xs font-semibold text-foreground transition-colors hover:text-primary"
            >
              <span className="flex items-center gap-1.5">
                {sessionHistoryOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                )}
                <History className="h-3.5 w-3.5 text-muted-foreground" />
                <span>历史引擎与会话记录</span>
              </span>
              {sessionHistory.length > 0 && (
                <span className="font-mono text-[10px] font-normal text-muted-foreground">
                  {sessionHistory.length}
                </span>
              )}
            </button>

            {sessionHistoryOpen && (
              <div className="space-y-1.5">
                {loadingSessionHistory ? (
                  <div
                    data-testid="agent-drawer-session-history-loading"
                    className="rounded border border-dashed border-border/70 px-3 py-2.5 text-center text-[11px] text-muted-foreground"
                  >
                    正在读取历史切换记录…
                  </div>
                ) : agentNodeOffline && sessionHistory.length === 0 ? (
                  <div
                    data-testid="agent-drawer-session-history-offline"
                    className="rounded border border-dashed border-border/70 px-3 py-2.5 text-center text-[11px] text-muted-foreground"
                  >
                    所属节点离线，暂无法读取远端历史切换记录
                  </div>
                ) : sessionHistoryError ? (
                  <div
                    data-testid="agent-drawer-session-history-error"
                    className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive"
                  >
                    {sessionHistoryError}
                  </div>
                ) : sessionHistory.length === 0 ? (
                  <div
                    data-testid="agent-drawer-session-history-empty"
                    className="rounded border border-dashed border-border/70 px-3 py-2.5 text-center text-[11px] text-muted-foreground"
                  >
                    暂无历史引擎与会话归档记录
                  </div>
                ) : (
                  <div className="space-y-1.5" data-testid="agent-drawer-session-history-list">
                    {sessionHistory.map((entry) => (
                      <div
                        key={entry.id}
                        data-testid={`agent-drawer-history-item-${entry.id}`}
                        className="rounded border border-border/70 bg-background/60 px-2.5 py-2 text-[11px]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                            <LLMProviderLogo
                              provider={toSupportedProvider(entry.provider)}
                              className="h-3.5 w-3.5 shrink-0"
                            />
                            <span className="truncate">{getProviderDisplayLabel(entry.provider)}</span>
                            <span className="rounded border border-border/60 bg-muted/50 px-1 py-0.5 text-[9px] font-normal text-muted-foreground">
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
                              className="rounded border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 text-[9px] font-medium text-emerald-700 dark:text-emerald-300"
                            >
                              含交接单
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      </aside>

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
