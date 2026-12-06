import { useEffect, useMemo, useState } from 'react';
import {
  Archive,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  FolderKanban,
  ListTodo,
  Loader2,
  MessageCircle,
  Pencil,
  Save,
  X,
} from 'lucide-react';

import {
  resolveAgentLiveStatus,
  resolveAgentPokemonSpec,
  type AgentProjectStatus,
  type AgentRecord,
  type ProjectMemberRole,
} from '@/modules/agents/types';
import {
  asFullAgentProfile,
  buildNodeApiUrl,
  fetchAgentFile,
  fetchAgentProfile,
  saveAgentFile,
  type AgentDocumentFilename,
  type AgentFullProfileRecord,
} from '@/modules/agents/utils/agentTemplatesApi';
import {
  PokemonAvatar,
  PokemonAvatarPickerModal,
  type ParticipantLiveStatus,
} from '@/modules/group-chat';
import { authenticatedFetch, readApiJson } from '@/shared/api';
import { useBusySessionIdSetOptional } from '@/shared/context/SessionProtectionContext';
import { isRemoteNodeId, normalizeNodeId } from '@/shared/nodeRouting';
import { PixelFolderIcon, PixelTerminalIcon } from '@/shared/ui';

export type AgentDetailDrawerProps = {
  agent: AgentRecord | null;
  open: boolean;
  onClose: () => void;
  onOpenTerminal: (agent: AgentRecord) => void;
  onOpenDm?: (agent: AgentRecord) => void;
  onOpenWorkspace: (agent: AgentRecord) => void;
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

function getPlatformTag(agent: AgentRecord): 'WIN' | 'MAC' {
  const lowerName = (agent.nodeName ?? '').toLowerCase();
  if (isRemoteNodeId(agent.nodeId) || lowerName.includes('win')) {
    return 'WIN';
  }
  return 'MAC';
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

type AgentDetailDrawerContentProps = Omit<AgentDetailDrawerProps, 'agent' | 'open'> & {
  agent: AgentRecord;
};

function AgentDetailDrawerContent({
  agent,
  onClose,
  onOpenTerminal,
  onOpenDm,
  onOpenWorkspace,
  onSelectProject,
  onEditAgent,
}: AgentDetailDrawerContentProps) {
  const busySessionIds = useBusySessionIdSetOptional();

  const [fetchedProfile, setFetchedProfile] = useState<AgentFullProfileRecord | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(true);
  const [archivedOpen, setArchivedOpen] = useState(true);

  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const [overridePokemonId, setOverridePokemonId] = useState<number | null>(null);
  const [savingAvatar, setSavingAvatar] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);

  const [activeDocTab, setActiveDocTab] = useState<AgentDocumentFilename>('AGENTS.md');
  const [docContent, setDocContent] = useState('');
  const [savedDocContent, setSavedDocContent] = useState('');
  const [docPath, setDocPath] = useState('');
  const [loadingDoc, setLoadingDoc] = useState(true);
  const [savingDoc, setSavingDoc] = useState(false);
  const [docFeedback, setDocFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);

  const nodeId = normalizeNodeId(agent.nodeId);

  // Close on Escape key (yield to nested avatar picker modal when open).
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !avatarPickerOpen) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [avatarPickerOpen, onClose]);

  // Silently refresh full profile (`projects`, `archivedProjects`, `assignedTasks`) whenever drawer opens.
  useEffect(() => {
    let cancelled = false;
    void fetchAgentProfile(agent.id, nodeId)
      .then((profile) => {
        if (!cancelled && profile) {
          setFetchedProfile(profile);
        }
      })
      .catch(() => {
        // Keep displaying the list-provided agent record gracefully.
      })
      .finally(() => {
        if (!cancelled) setLoadingProfile(false);
      });
    return () => {
      cancelled = true;
    };
  }, [agent.id, nodeId]);

  // Fetch active document (`AGENTS.md` / `memory.md`) when drawer opens or tab switches.
  useEffect(() => {
    let cancelled = false;
    void fetchAgentFile(agent.id, activeDocTab, nodeId)
      .then((result) => {
        if (cancelled) return;
        setDocContent(result.content);
        setSavedDocContent(result.content);
        setDocPath(result.path);
        setDocFeedback(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setDocContent('');
        setSavedDocContent('');
        setDocPath('');
        setDocFeedback({
          kind: 'error',
          message: err instanceof Error ? err.message : `读取 ${activeDocTab} 失败`,
        });
      })
      .finally(() => {
        if (!cancelled) setLoadingDoc(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeDocTab, agent.id, nodeId]);

  const handleSelectDocTab = (filename: AgentDocumentFilename) => {
    if (filename === activeDocTab) return;
    setActiveDocTab(filename);
    setLoadingDoc(true);
    setDocFeedback(null);
  };

  const handleSaveDocument = async () => {
    if (savingDoc || loadingDoc) return;
    setSavingDoc(true);
    setDocFeedback(null);
    try {
      const result = await saveAgentFile(agent.id, activeDocTab, docContent, nodeId);
      setSavedDocContent(docContent);
      if (result.path) setDocPath(result.path);
      setDocFeedback({ kind: 'success', message: `已保存 ${activeDocTab}` });
    } catch (err) {
      setDocFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : `保存 ${activeDocTab} 失败`,
      });
    } finally {
      setSavingDoc(false);
    }
  };

  const handleSelectPokemonAvatar = async (pokemonId: number) => {
    if (savingAvatar) return;
    setSavingAvatar(true);
    setAvatarError(null);
    try {
      const response = await authenticatedFetch(
        buildNodeApiUrl(`/api/agents/${encodeURIComponent(agent.id)}`, nodeId),
        {
          method: 'PATCH',
          body: JSON.stringify({ avatarPokemonId: pokemonId }),
        },
      );
      const data = await readApiJson<{ agent?: AgentFullProfileRecord }>(response);
      setOverridePokemonId(pokemonId);
      if (data?.agent) {
        setFetchedProfile((prev) => ({
          ...(prev ?? asFullAgentProfile(agent)),
          ...data.agent,
          avatarPokemonId: pokemonId,
        }));
      }
      setAvatarPickerOpen(false);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('friday:agents-changed', {
            detail: { agentId: agent.id, nodeId },
          }),
        );
      }
    } catch (err) {
      setAvatarError(err instanceof Error ? err.message : '更换头像失败，请重试');
    } finally {
      setSavingAvatar(false);
    }
  };

  // Merge passed-in agent fields with fetched full profile (preserving immediate rendering while refreshing).
  const displayAgent = useMemo<AgentFullProfileRecord>(() => {
    const base = asFullAgentProfile(agent);
    const merged: AgentFullProfileRecord = fetchedProfile
      ? {
          ...base,
          ...fetchedProfile,
          projects: fetchedProfile.projects ?? base.projects,
          archivedProjects: fetchedProfile.archivedProjects ?? base.archivedProjects,
          assignedTasks: fetchedProfile.assignedTasks ?? base.assignedTasks,
        }
      : base;
    if (overridePokemonId !== null) {
      return { ...merged, avatarPokemonId: overridePokemonId };
    }
    return merged;
  }, [agent, fetchedProfile, overridePokemonId]);

  const activeProjects = useMemo(
    () => (displayAgent.projects ?? []).filter((proj) => proj.projectStatus !== 'archived'),
    [displayAgent.projects],
  );

  const archivedProjects = useMemo(() => {
    const merged = [...(displayAgent.archivedProjects ?? [])];
    const seen = new Set(merged.map((item) => `${normalizeNodeId(item.projectNodeId)}:${item.projectId}`));
    for (const proj of displayAgent.projects ?? []) {
      if (proj.projectStatus === 'archived') {
        const key = `${normalizeNodeId(proj.projectNodeId)}:${proj.projectId}`;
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
  }, [displayAgent.archivedProjects, displayAgent.projects]);

  const assignedTasks = displayAgent.assignedTasks ?? [];

  const pokemonSpec = resolveAgentPokemonSpec(displayAgent);
  const liveStatus = resolveAgentLiveStatus(displayAgent, busySessionIds);
  const liveStatusMeta = getLiveStatusMeta(liveStatus);
  const platformTag = getPlatformTag(displayAgent);
  const isDocDirty = docContent !== savedDocContent;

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
        {/* Drawer Header: Avatar + Identity + Platform/Provider + Quick Actions */}
        <div className="shrink-0 border-b border-border bg-background/40 px-4 py-3.5">
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-3">
              <button
                type="button"
                data-testid="agent-detail-change-avatar"
                aria-label="更换宝可梦头像"
                title="点击更换宝可梦头像"
                disabled={savingAvatar}
                onClick={() => {
                  setAvatarError(null);
                  setAvatarPickerOpen(true);
                }}
                className="group/avatar relative shrink-0 cursor-pointer rounded-md transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 disabled:cursor-wait disabled:opacity-70"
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
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute -bottom-1 -right-1 flex h-4 w-4 items-center justify-center rounded-full border border-border bg-card text-muted-foreground opacity-0 shadow-sm transition-opacity group-hover/avatar:opacity-100 group-focus-visible/avatar:opacity-100"
                >
                  {savingAvatar ? (
                    <Loader2 className="h-2.5 w-2.5 animate-spin" />
                  ) : (
                    <Pencil className="h-2.5 w-2.5" />
                  )}
                </span>
              </button>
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
                    className="rounded border border-border/70 bg-background px-1.5 py-0.5 font-mono uppercase text-muted-foreground"
                  >
                    {displayAgent.provider || 'agy'}
                  </span>
                </div>
              </div>
            </div>

            <button
              type="button"
              aria-label="关闭人员详情抽屉"
              onClick={onClose}
              className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Quick Actions Bar */}
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-testid="agent-drawer-action-terminal"
              onClick={() => onOpenTerminal(displayAgent)}
              className="friday-pixel-btn inline-flex h-7 items-center gap-1.5 bg-primary px-2.5 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90"
            >
              <PixelTerminalIcon className="h-3.5 w-3.5" />
              <span>终端</span>
            </button>
            {onOpenDm && (
              <button
                type="button"
                data-testid="agent-drawer-action-dm"
                onClick={() => onOpenDm(displayAgent)}
                className="inline-flex h-7 items-center gap-1.5 rounded border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:border-primary/60 hover:text-primary"
              >
                <MessageCircle className="h-3.5 w-3.5" />
                <span>单聊</span>
              </button>
            )}
            <button
              type="button"
              data-testid="agent-drawer-action-workspace"
              onClick={() => onOpenWorkspace(displayAgent)}
              className="inline-flex h-7 items-center gap-1.5 rounded border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:border-primary/60 hover:text-primary"
            >
              <PixelFolderIcon className="h-3.5 w-3.5" />
              <span>打开目录</span>
            </button>
            {onEditAgent && (
              <button
                type="button"
                data-testid="agent-drawer-action-edit"
                onClick={() => onEditAgent(displayAgent)}
                className="inline-flex h-7 items-center gap-1.5 rounded border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:border-primary/60 hover:text-primary"
              >
                <Pencil className="h-3 w-3" />
                <span>编辑</span>
              </button>
            )}
          </div>
          {avatarError && (
            <p role="alert" data-testid="agent-detail-avatar-error" className="mt-2 text-[11px] text-destructive">
              {avatarError}
            </p>
          )}
        </div>

        {/* Scrollable Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3.5 text-xs">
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
                {loadingProfile && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />}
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
                      onClick={() => onSelectProject?.(proj.projectId, normalizeNodeId(proj.projectNodeId))}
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
                        onClick={() => onSelectProject?.(proj.projectId, normalizeNodeId(proj.projectNodeId))}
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

          {/* Section 3: Assigned Tasks */}
          <section data-testid="agent-drawer-assigned-tasks" className="space-y-2">
            <div className="flex items-center gap-1.5">
              <ListTodo className="h-3.5 w-3.5 text-primary/80" />
              <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                名下负责的任务
              </h3>
              <span className="font-pixel rounded-sm bg-muted px-1.5 py-0.5 text-[9px] tabular-nums text-muted-foreground">
                {assignedTasks.length}
              </span>
            </div>

            {assignedTasks.length === 0 ? (
              <div className="rounded border border-dashed border-border/70 px-3 py-2.5 text-center text-[11px] text-muted-foreground/80">
                暂无指派的任务或子任务
              </div>
            ) : (
              <div className="space-y-1.5">
                {assignedTasks.map((item, idx) => {
                  const id = item.id || `task-${idx}`;
                  const statusMeta =
                    STATUS_BADGE_META[item.status as AgentProjectStatus] ?? STATUS_BADGE_META.todo;
                  const targetProjectId = item.parentId || id;
                  const targetNodeId = normalizeNodeId(item.nodeId ?? displayAgent.nodeId);
                  return (
                    <button
                      key={id}
                      type="button"
                      data-testid={`agent-drawer-assigned-task-${id}`}
                      onClick={() => onSelectProject?.(targetProjectId, targetNodeId)}
                      className="flex w-full items-start justify-between gap-2 rounded border border-border/70 bg-background/60 px-2.5 py-2 text-left transition-colors hover:border-primary/50 hover:bg-accent/50"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="truncate font-medium text-foreground">{item.title}</div>
                        {(item.parentTitle || item.parentId) && (
                          <div className="truncate text-[10px] text-muted-foreground">
                            所属项目：{item.parentTitle || item.parentId}
                          </div>
                        )}
                      </div>
                      <span
                        className={`mt-0.5 shrink-0 rounded border px-1.5 py-0.5 text-[10px] leading-none ${statusMeta.className}`}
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

          {/* Section 4: Inline Markdown Editor for AGENTS.md / memory.md */}
          <section data-testid="agent-drawer-docs-section" className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <BookOpen className="h-3.5 w-3.5 text-primary/80" />
                <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  个人文档
                </h3>
              </div>

              <div role="tablist" aria-label="个人文档切换" className="inline-flex rounded border border-border bg-background/80 p-0.5">
                {DOC_TABS.map((tab) => {
                  const isActive = activeDocTab === tab.filename;
                  return (
                    <button
                      key={tab.filename}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      data-testid={`agent-drawer-doc-tab-${tab.filename}`}
                      onClick={() => handleSelectDocTab(tab.filename)}
                      className={`inline-flex items-center gap-1 rounded px-2 py-0.5 font-mono text-[11px] transition-colors ${
                        isActive
                          ? 'bg-primary text-primary-foreground'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <FileText className="h-3 w-3" />
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {docPath && (
              <div className="truncate font-mono text-[10px] text-muted-foreground/75" title={docPath}>
                {docPath}
              </div>
            )}

            {loadingDoc ? (
              <div className="flex h-40 items-center justify-center gap-1.5 rounded border border-border/70 bg-background/50 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>正在加载 {activeDocTab}…</span>
              </div>
            ) : (
              <textarea
                aria-label={`编辑 ${activeDocTab}`}
                data-testid="agent-drawer-doc-textarea"
                rows={10}
                value={docContent}
                onChange={(event) => {
                  setDocContent(event.target.value);
                  if (docFeedback?.kind === 'success') setDocFeedback(null);
                }}
                placeholder={`在此编写 ${activeDocTab} 内容…`}
                className="w-full resize-y rounded border border-input bg-background px-2.5 py-2 font-mono text-[11px] leading-relaxed text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
              />
            )}

            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0 flex-1 text-[11px]">
                {docFeedback && (
                  <span
                    role={docFeedback.kind === 'error' ? 'alert' : 'status'}
                    data-testid="agent-drawer-doc-feedback"
                    className={`inline-flex items-center gap-1 ${
                      docFeedback.kind === 'error'
                        ? 'text-destructive'
                        : 'text-emerald-600 dark:text-emerald-400'
                    }`}
                  >
                    {docFeedback.kind === 'success' && <Check className="h-3 w-3" />}
                    {docFeedback.message}
                  </span>
                )}
                {!docFeedback && isDocDirty && (
                  <span className="text-amber-600 dark:text-amber-400">有未保存的修改</span>
                )}
              </div>

              <button
                type="button"
                data-testid="agent-drawer-doc-save"
                disabled={savingDoc || loadingDoc}
                onClick={() => void handleSaveDocument()}
                className="friday-pixel-btn inline-flex h-7 items-center gap-1.5 bg-primary px-3 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {savingDoc ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Save className="h-3 w-3" />
                )}
                <span>{savingDoc ? '保存中…' : '保存'}</span>
              </button>
            </div>
          </section>
        </div>
      </aside>

      <PokemonAvatarPickerModal
        open={avatarPickerOpen}
        title={`更换「${displayAgent.name}」的头像`}
        mode="pokemon-only"
        currentPokemonId={displayAgent.avatarPokemonId}
        onSelectPokemon={handleSelectPokemonAvatar}
        onClose={() => setAvatarPickerOpen(false)}
      />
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
      key={`${normalizeNodeId(agent.nodeId)}:${agent.id}`}
      agent={agent}
      {...rest}
    />
  );
}
