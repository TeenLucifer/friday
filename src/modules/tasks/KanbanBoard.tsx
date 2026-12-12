import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  Trash2,
} from 'lucide-react';

import {
  PixelBusyMatrix,
  PokemonAvatar,
  ProjectAvatar,
  useGroupChatOptional,
  type ParticipantLiveStatus,
} from '@/modules/group-chat';
import { isNodeOnline, useNodes } from '@/modules/nodes';
import { useTasks, type TaskWorkspaceActions } from '@/modules/tasks/context/TasksContext';
import {
  buildProjectContextMenuItems,
  openProjectGroupChatChannel,
  ProjectActionConfirmModal,
  type ProjectContextTarget,
  type ProjectPendingConfirmAction,
} from '@/modules/tasks/projectContextMenu';
import TaskDetailDrawer from '@/modules/tasks/TaskDetailDrawer';
import TaskFormModal from '@/modules/tasks/TaskFormModal';
import {
  asExtendedTask,
  compareGroupedAgents,
  fetchAllAgents,
  formatAgentNodeGroup,
  normalizeBoardTaskStatus,
  resolvePokemonSpecById,
  type BoardTaskStatus,
  type ExtendedWorkbenchTask,
  type ProjectBoardStatus,
  type TaskAgentRecord,
} from '@/modules/tasks/utils/taskBoardApi';
import { subscribeAgentsSnapshot } from '@/shared/api';
import { useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';
import { matchesAnyFuzzyField } from '@/shared/fuzzySearch';
import {
  COORDINATOR_TASK_ID,
  formatPlatformBadge,
  isLocalNode,
  isRemoteNode,
  normalizePeerId,
} from '@/shared/nodeRouting';
import type { LLMProvider, WorkbenchTask } from '@/shared/types';
import {
  AppContextMenu,
  FridaySelect,
  PixelDinoMark,
  PixelPlusIcon,
  PixelPokeBallIcon,
  PixelSearchIcon,
  useContextMenu,
  type FridaySelectOption,
} from '@/shared/ui';

const MAX_CARD_MEMBER_AVATARS = 8;

const PROJECT_STATUS_META: Record<
  ProjectBoardStatus,
  { title: string; dotClass: string; badgeClass: string; order: number }
> = {
  in_progress: {
    title: '进行中',
    dotClass: 'bg-primary',
    badgeClass: 'border-primary/35 bg-primary/10 text-primary',
    order: 0,
  },
  in_review: {
    title: '待验收',
    dotClass: 'bg-amber-500',
    badgeClass: 'border-amber-500/35 bg-amber-500/10 text-amber-600 dark:text-amber-300',
    order: 1,
  },
  todo: {
    title: '待办',
    dotClass: 'bg-slate-400 dark:bg-zinc-400',
    badgeClass: 'border-border/80 bg-muted/70 text-muted-foreground',
    order: 2,
  },
};

function readTaskAvatar(task: ExtendedWorkbenchTask): string | null {
  const raw = (task as { avatar?: string | null }).avatar;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

function readTaskNodeId(task: ExtendedWorkbenchTask, fallbackNodeId: string): string {
  const raw = (task as { nodeId?: string | null }).nodeId;
  return normalizePeerId(raw, fallbackNodeId);
}

function makeScopedTaskKey(nodeId: string, taskId: string): string {
  return `${normalizePeerId(nodeId)}:${taskId}`;
}

type ProjectCapsuleCardProps = {
  task: ExtendedWorkbenchTask;
  effectiveStatus: ProjectBoardStatus;
  subtasks: ExtendedWorkbenchTask[];
  lookupAgent: (agentId: string, nodeId?: string | null) => TaskAgentRecord | undefined;
  taskNodeId: string;
  isNodeOffline?: boolean;
  busySessionIds: ReadonlySet<string>;
  isSelected: boolean;
  workspaceActions: TaskWorkspaceActions;
  onCardClick: (taskId: string, nodeId: string) => void;
  onSelectTaskOnly: (taskId: string, nodeId: string) => void;
  onCardContextMenu?: (event: ReactMouseEvent<HTMLElement>) => void;
};

function ProjectCapsuleCard({
  task,
  effectiveStatus,
  subtasks,
  lookupAgent,
  taskNodeId,
  isNodeOffline = false,
  busySessionIds,
  isSelected,
  workspaceActions,
  onCardClick,
  onSelectTaskOnly,
  onCardContextMenu,
}: ProjectCapsuleCardProps) {
  const { selfPeerId, isNodeOffline: checkPeerOffline } = useNodes();
  const doneSubtasks = subtasks.filter((child) => normalizeBoardTaskStatus(child.status) === 'done').length;
  const activeMembers = (task.members ?? []).filter((member) => !member.unboundAt);
  const assigneeAgent = task.assigneeAgentId
    ? lookupAgent(task.assigneeAgentId, task.assigneeNodeId || taskNodeId)
    : undefined;
  const customAvatar = readTaskAvatar(task);
  const statusMeta = PROJECT_STATUS_META[effectiveStatus] ?? PROJECT_STATUS_META.in_progress;

  const busyIds = new Set<string>();
  const isLocalTask = isLocalNode(taskNodeId, selfPeerId);
  if (!isNodeOffline) {
    for (const session of task.sessions) {
      if (isLocalTask && busySessionIds.has(session.id)) busyIds.add(session.id);
    }
    for (const member of activeMembers) {
      const memberAgent = lookupAgent(member.agentId, member.agentNodeId || taskNodeId) ?? member.agent;
      const memberIsLocal = isLocalNode(member.agentNodeId || memberAgent?.nodeId || taskNodeId, selfPeerId);
      if ((memberIsLocal && memberAgent?.sessionId && busySessionIds.has(memberAgent.sessionId)) || memberAgent?.busy) {
        busyIds.add(memberAgent?.sessionId || `${member.agentNodeId}:${member.agentId}`);
      }
    }
    if (assigneeAgent) {
      const assigneeIsLocal = isLocalNode(assigneeAgent.nodeId || taskNodeId, selfPeerId);
      if ((assigneeIsLocal && assigneeAgent.sessionId && busySessionIds.has(assigneeAgent.sessionId)) || assigneeAgent.busy) {
        busyIds.add(assigneeAgent.sessionId || `${assigneeAgent.nodeId}:${assigneeAgent.id}`);
      }
    }
    for (const child of subtasks) {
      for (const session of child.sessions) {
        if (isLocalTask && busySessionIds.has(session.id)) busyIds.add(session.id);
      }
      const childAgent = child.assigneeAgentId ? lookupAgent(child.assigneeAgentId, child.assigneeNodeId || taskNodeId) : undefined;
      const childIsLocal = isLocalNode(childAgent?.nodeId || taskNodeId, selfPeerId);
      if ((childIsLocal && childAgent?.sessionId && busySessionIds.has(childAgent.sessionId)) || childAgent?.busy) {
        busyIds.add(childAgent?.sessionId || `${childAgent?.nodeId ?? taskNodeId}:${child.assigneeAgentId}`);
      }
    }
  }
  const runningCount = busyIds.size;
  const hasMembersRow = activeMembers.length > 0 || Boolean(assigneeAgent);

  return (
    <article
      data-kanban-card={task.id}
      data-project-status={effectiveStatus}
      data-selected={isSelected ? 'true' : 'false'}
      onClick={() => onCardClick(task.id, taskNodeId)}
      onContextMenu={onCardContextMenu}
      className={`friday-pixel-card-hover group flex cursor-pointer flex-col gap-2.5 rounded-lg border bg-card p-3 shadow-sm transition-all hover:border-primary/60 ${
        isSelected ? 'border-primary ring-1 ring-primary/30' : 'border-border/80'
      }`}
    >
      {/* 1. Header: ProjectAvatar (custom or deterministic default badge) + project title + status dot/pill + live busy pulse */}
      <div className="flex items-start gap-2">
        <span data-testid={`kanban-project-avatar-${task.id}`} className="mt-0.5 shrink-0">
          <ProjectAvatar avatar={customAvatar} seed={task.id} size="xs" label={task.title} />
        </span>
        <h3
          title={task.id}
          className="line-clamp-2 min-w-0 flex-1 text-[13px] font-semibold leading-snug text-foreground"
        >
          {task.title}
        </h3>
        <div className="flex shrink-0 items-center gap-1.5">
          {isNodeOffline && (
            <span
              data-testid={`kanban-card-offline-badge-${task.id}`}
              className="rounded border border-border/80 bg-muted/85 px-1.5 py-0.5 text-[9px] font-medium leading-none text-muted-foreground"
            >
              离线只读
            </span>
          )}
          {runningCount > 0 && (
            <span
              data-testid={`kanban-card-busy-${task.id}`}
              title={`${runningCount} 位成员正在处理中`}
              className="inline-flex shrink-0 items-center"
            >
              <PixelBusyMatrix className="h-2.5 w-2.5" />
            </span>
          )}
          <span
            data-testid={`kanban-card-status-${task.id}`}
            className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none ${statusMeta.badgeClass}`}
          >
            <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${statusMeta.dotClass}`} />
            <span>{statusMeta.title}</span>
          </span>
        </div>
      </div>

      {/* 2. Footer row: horizontal Pokémon member avatars + minimalist subtask progress counter */}
      {(hasMembersRow || subtasks.length > 0) && (
        <div className="flex items-center justify-between gap-2">
          {hasMembersRow ? (
            <div
              data-testid={`kanban-members-${task.id}`}
              className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
            >
              {activeMembers.slice(0, MAX_CARD_MEMBER_AVATARS).map((member) => {
                const agent = lookupAgent(member.agentId, member.agentNodeId || taskNodeId) ?? member.agent;
                const memberName = agent?.name ?? member.agentId;
                const isPm = member.memberRole.toLowerCase() === 'pm';
                const memberSessionId = agent?.sessionId ?? null;
                const memberNodeId = member.agentNodeId || agent?.nodeId || taskNodeId;
                const memberOffline = isNodeOffline || checkPeerOffline(memberNodeId);
                const canOpenTerminal = Boolean(memberSessionId) && !memberOffline;
                const memberIsLocal = isLocalNode(memberNodeId, selfPeerId);
                const memberStatus: ParticipantLiveStatus | null = memberOffline
                  ? 'offline'
                  : (memberIsLocal && memberSessionId && busySessionIds.has(memberSessionId)) || agent?.busy
                    ? 'busy'
                    : agent?.alive
                      ? 'idle'
                      : 'offline';
                const memberTitle = `${memberName}${isPm ? ' (PM)' : ''}${canOpenTerminal ? ' · 点击打开终端' : ''}`;
                const avatarBoxClass = `relative inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-background/80 transition-all ${
                  isPm ? 'ring-1 ring-amber-500/70' : 'ring-1 ring-border/60'
                }`;
                const avatarEl = (
                  <PokemonAvatar
                    taskId={member.agentId}
                    nodeId={member.agentNodeId}
                    sessionId={memberSessionId}
                    label={memberName}
                    spec={resolvePokemonSpecById(agent?.avatarPokemonId)}
                    size="sm"
                    boxClassName="h-6 w-6"
                    status={memberStatus}
                  />
                );

                if (canOpenTerminal && memberSessionId) {
                  return (
                    <button
                      key={`${member.agentNodeId}:${member.agentId}`}
                      type="button"
                      data-testid={`kanban-member-badge-${task.id}-${member.agentId}`}
                      data-member-role={isPm ? 'pm' : 'member'}
                      aria-label={`打开「${memberName}」终端`}
                      title={memberTitle}
                      onClick={(event) => {
                        event.stopPropagation();
                        onSelectTaskOnly(task.id, taskNodeId);
                        workspaceActions.openTaskSession(
                          {
                            provider: (agent?.provider || 'agy') as LLMProvider,
                            id: memberSessionId,
                            label: memberName,
                          },
                          task.repos[0],
                          task.id,
                          member.agentNodeId || taskNodeId,
                        );
                      }}
                      className={`${avatarBoxClass} cursor-pointer hover:scale-105 hover:ring-primary/70`}
                    >
                      {avatarEl}
                    </button>
                  );
                }

                return (
                  <span
                    key={`${member.agentNodeId}:${member.agentId}`}
                    data-testid={`kanban-member-badge-${task.id}-${member.agentId}`}
                    data-member-role={isPm ? 'pm' : 'member'}
                    title={memberTitle}
                    onClick={(event) => event.stopPropagation()}
                    className={avatarBoxClass}
                  >
                    {avatarEl}
                  </span>
                );
              })}

              {activeMembers.length > MAX_CARD_MEMBER_AVATARS && (
                <span
                  data-testid={`kanban-member-overflow-${task.id}`}
                  title={`还有 ${activeMembers.length - MAX_CARD_MEMBER_AVATARS} 位项目成员`}
                  className="font-pixel inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded-md border border-border/70 bg-muted/70 px-1 text-[9px] tabular-nums text-muted-foreground"
                >
                  +{activeMembers.length - MAX_CARD_MEMBER_AVATARS}
                </span>
              )}

              {activeMembers.length === 0 && assigneeAgent && (() => {
                const assigneeSessionId = assigneeAgent.sessionId ?? null;
                const assigneeNodeId = assigneeAgent.nodeId || taskNodeId;
                const assigneeOffline = isNodeOffline || checkPeerOffline(assigneeNodeId);
                const canOpenTerminal = Boolean(assigneeSessionId) && !assigneeOffline;
                const assigneeIsLocal = isLocalNode(assigneeNodeId, selfPeerId);
                const assigneeStatus: ParticipantLiveStatus | null = assigneeOffline
                  ? 'offline'
                  : (assigneeIsLocal && assigneeSessionId && busySessionIds.has(assigneeSessionId)) || assigneeAgent.busy
                    ? 'busy'
                    : assigneeAgent.alive
                      ? 'idle'
                      : 'offline';
                const assigneeTitle = `${assigneeAgent.name}${canOpenTerminal ? ' · 点击打开终端' : ''}`;
                const avatarEl = (
                  <PokemonAvatar
                    taskId={assigneeAgent.id}
                    nodeId={assigneeAgent.nodeId}
                    sessionId={assigneeSessionId}
                    label={assigneeAgent.name}
                    spec={resolvePokemonSpecById(assigneeAgent.avatarPokemonId)}
                    size="sm"
                    boxClassName="h-6 w-6"
                    status={assigneeStatus}
                  />
                );

                if (canOpenTerminal && assigneeSessionId) {
                  return (
                    <button
                      type="button"
                      data-testid={`kanban-assignee-badge-${task.id}`}
                      aria-label={`打开负责人「${assigneeAgent.name}」终端`}
                      title={assigneeTitle}
                      onClick={(event) => {
                        event.stopPropagation();
                        onSelectTaskOnly(task.id, taskNodeId);
                        workspaceActions.openTaskSession(
                          {
                            provider: (assigneeAgent.provider || 'agy') as LLMProvider,
                            id: assigneeSessionId,
                            label: assigneeAgent.name,
                          },
                          task.repos[0],
                          task.id,
                          assigneeAgent.nodeId || taskNodeId,
                        );
                      }}
                      className="relative inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md bg-background/80 ring-1 ring-border/60 transition-all hover:scale-105 hover:ring-primary/70"
                    >
                      {avatarEl}
                    </button>
                  );
                }

                return (
                  <span
                    data-testid={`kanban-assignee-badge-${task.id}`}
                    title={assigneeTitle}
                    onClick={(event) => event.stopPropagation()}
                    className="relative inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-background/80 ring-1 ring-border/60"
                  >
                    {avatarEl}
                  </span>
                );
              })()}
            </div>
          ) : (
            <span />
          )}

          {subtasks.length > 0 && (
            <span
              data-testid={`kanban-subtask-progress-${task.id}`}
              className="font-pixel inline-flex shrink-0 items-center rounded-sm bg-muted px-1.5 py-0.5 text-[9px] tabular-nums text-muted-foreground"
            >
              {doneSubtasks}/{subtasks.length}
            </span>
          )}
        </div>
      )}
    </article>
  );
}

export type KanbanBoardProps = {
  /** When embedded inside the unified Workbench page, drops independent scroll container and top filter bar. */
  embedded?: boolean;
  /** External search query controlled by the unified Workbench topbar. */
  externalSearchQuery?: string;
  /** External node filter list controlled by the unified Workbench topbar (empty = current/all). */
  externalSelectedNodeIds?: string[];
};

/** Compact flat project capsule grid with right-side TaskDetailDrawer and collapsible archived section. */
export default function KanbanBoard({
  embedded = false,
  externalSearchQuery,
  externalSelectedNodeIds,
}: KanbanBoardProps = {}) {
  const {
    tasks,
    activeNodeId = '',
    getNodeSnapshot,
    availableRepos,
    workbenchRoot,
    selectedTaskId,
    setSelectedTaskId,
    setFocusedTask,
    activeRepoDrawer,
    openRepoDrawer,
    toggleRepoDrawer,
    toggleRepoByName,
    repoGitSummaries,
    isLoading,
    isLoadingArchived,
    includeArchived,
    error,
    refreshTasks,
    loadArchivedTasks,
    createTask,
    updateTask,
    updateTaskStatus,
    deleteTask,
    workspaceActions,
  } = useTasks();
  const groupChat = useGroupChatOptional();
  const { selfPeerId, nodes, mirroredNodes = [], activeNodeId: nodesActiveId, setActiveNodeId } = useNodes();
  const busySessionIds = useBusySessionIdSet();

  // v3.0.0 + v3.1.0: Show ALL paired nodes plus synced 2-hop/mirrored nodes (local first, then remote sorted by displayName; offline peers stay visible & read-only).
  const orderedPairedNodes = useMemo(() => {
    const merged = [...nodes];
    const seen = new Set(merged.map((node) => node.id));
    for (const mirrored of mirroredNodes) {
      if (mirrored.id && !seen.has(mirrored.id)) {
        seen.add(mirrored.id);
        merged.push(mirrored);
      }
    }
    return merged.sort((a, b) => {
      if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
      return (a.displayName || a.id).localeCompare(b.displayName || b.id, 'zh-CN');
    });
  }, [mirroredNodes, nodes]);

  const offlineNodeIdSet = useMemo(
    () => new Set(orderedPairedNodes.filter((node) => !isNodeOnline(node)).map((node) => node.id)),
    [orderedPairedNodes],
  );
  const pairedNodeKey = useMemo(
    () => orderedPairedNodes.map((node) => `${node.id}:${node.status}`).join('|'),
    [orderedPairedNodes],
  );
  const selectedNodeId = normalizePeerId(activeNodeId || nodesActiveId, selfPeerId);

  const normalizedExternalNodeIds = useMemo(() => {
    if (!externalSelectedNodeIds || externalSelectedNodeIds.length === 0) return null;
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const raw of externalSelectedNodeIds) {
      const nid = normalizePeerId(raw, selfPeerId);
      if (!nid || seen.has(nid)) continue;
      seen.add(nid);
      unique.push(nid);
    }
    return unique.length > 0 ? unique : null;
  }, [externalSelectedNodeIds, selfPeerId]);

  // Clean single-row topbar filters (used in standalone mode): member ('all' | agentId) + search query.
  const [memberFilter, setMemberFilter] = useState<string>('all');
  const [queryText, setQueryText] = useState('');

  // Right-side drawer, create/edit modal, archived section, context menu, and optimistic status overrides.
  const [drawerTarget, setDrawerTarget] = useState<{ taskId: string; nodeId: string } | null>(null);
  const [modalState, setModalState] = useState<{
    mode: 'create' | 'edit';
    defaultStatus: BoardTaskStatus;
    task?: ExtendedWorkbenchTask;
    defaultParentId?: string | null;
    nodeId?: string;
  } | null>(null);
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [optimisticStatuses, setOptimisticStatuses] = useState<Record<string, BoardTaskStatus>>({});
  const [availableAgents, setAvailableAgents] = useState<TaskAgentRecord[]>([]);
  const [pendingConfirmAction, setPendingConfirmAction] = useState<ProjectPendingConfirmAction | null>(null);
  const contextMenu = useContextMenu<ProjectContextTarget>();

  const archivedSectionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchAllAgents('all')
      .then((list) => {
        if (!cancelled) setAvailableAgents(list);
      })
      .catch(() => {
        // Standalone tests without agents endpoint degrade cleanly.
      });
    return () => {
      cancelled = true;
    };
  }, [activeNodeId, pairedNodeKey]);

  // Keep KanbanBoard's agent lookup synced in 0ms with live AgentsContext snapshots (busy -> idle, sync_delta, etc.).
  useEffect(() => {
    if (typeof subscribeAgentsSnapshot !== 'function') return undefined;
    return subscribeAgentsSnapshot((liveAgents) => {
      if (Array.isArray(liveAgents) && liveAgents.length > 0) {
        setAvailableAgents(liveAgents as unknown as TaskAgentRecord[]);
      }
    });
  }, []);

  const effectiveQuery = externalSearchQuery !== undefined ? externalSearchQuery : queryText;

  // Gather tasks across externalSelectedNodeIds when provided, falling back to activeNodeId's tasks.
  const extendedTasks = useMemo(() => {
    if (!normalizedExternalNodeIds) {
      return tasks.map((task) => {
        const ext = asExtendedTask(task);
        return { ...ext, nodeId: readTaskNodeId(ext, selectedNodeId) };
      });
    }

    const selectedSet = new Set(normalizedExternalNodeIds);
    if (typeof getNodeSnapshot === 'function') {
      const collected: ExtendedWorkbenchTask[] = [];
      const seenKeys = new Set<string>();
      for (const nid of normalizedExternalNodeIds) {
        const sourceTasks = nid === selectedNodeId ? tasks : (getNodeSnapshot(nid)?.tasks ?? []);
        for (const task of sourceTasks) {
          const ext = asExtendedTask(task);
          const taskNode = readTaskNodeId(ext, nid);
          if (!selectedSet.has(taskNode)) continue;
          const dedupeKey = `${taskNode}:${ext.id}`;
          if (seenKeys.has(dedupeKey)) continue;
          seenKeys.add(dedupeKey);
          collected.push({ ...ext, nodeId: taskNode });
        }
      }
      return collected;
    }

    return tasks
      .map((task) => {
        const ext = asExtendedTask(task);
        return { ...ext, nodeId: readTaskNodeId(ext, selectedNodeId) };
      })
      .filter((task) => selectedSet.has(readTaskNodeId(task, selectedNodeId)));
  }, [getNodeSnapshot, normalizedExternalNodeIds, selectedNodeId, tasks]);

  const taskByKey = useMemo(
    () =>
      new Map(
        extendedTasks.map((task) => [makeScopedTaskKey(readTaskNodeId(task, selectedNodeId), task.id), task]),
      ),
    [extendedTasks, selectedNodeId],
  );

  const getEffectiveStatus = useCallback(
    (task: ExtendedWorkbenchTask): BoardTaskStatus => {
      const scopedKey = makeScopedTaskKey(readTaskNodeId(task, selectedNodeId), task.id);
      return optimisticStatuses[scopedKey] ?? normalizeBoardTaskStatus(task.status);
    },
    [optimisticStatuses, selectedNodeId],
  );

  const applyStatusChange = useCallback(
    async (taskId: string, targetStatus: BoardTaskStatus, targetNodeId?: string) => {
      const resolvedNode = normalizePeerId(targetNodeId ?? selectedNodeId, selfPeerId);
      const scopedKey = makeScopedTaskKey(resolvedNode, taskId);
      setOptimisticStatuses((prev) => ({ ...prev, [scopedKey]: targetStatus }));
      try {
        if (typeof updateTaskStatus === 'function') {
          await (targetNodeId !== undefined
            ? updateTaskStatus(taskId, targetStatus, resolvedNode)
            : updateTaskStatus(taskId, targetStatus));
        } else {
          await (targetNodeId !== undefined
            ? updateTask(taskId, { status: targetStatus }, resolvedNode)
            : updateTask(taskId, { status: targetStatus }));
        }
      } catch {
        // TasksContext rolls back on error; clear local override below.
      } finally {
        setOptimisticStatuses((prev) => {
          if (!(scopedKey in prev)) return prev;
          const next = { ...prev };
          delete next[scopedKey];
          return next;
        });
      }
    },
    [selectedNodeId, updateTask, updateTaskStatus],
  );

  const { topLevelProjects, childrenByParentKey } = useMemo(() => {
    const nonFriday = extendedTasks.filter((task) => task.id !== COORDINATOR_TASK_ID);
    const byKey = new Map(
      nonFriday.map((task) => [makeScopedTaskKey(readTaskNodeId(task, selectedNodeId), task.id), task]),
    );
    const topLevel: ExtendedWorkbenchTask[] = [];
    const childrenMap = new Map<string, ExtendedWorkbenchTask[]>();

    for (const task of nonFriday) {
      const taskNode = readTaskNodeId(task, selectedNodeId);
      const parentKey = task.parentId ? makeScopedTaskKey(taskNode, task.parentId) : null;
      const parent = parentKey ? byKey.get(parentKey) : undefined;
      if (parent && parent.id !== task.id && !parent.parentId && parentKey) {
        const list = childrenMap.get(parentKey);
        if (list) list.push(task);
        else childrenMap.set(parentKey, [task]);
      } else {
        topLevel.push(task);
      }
    }

    return { topLevelProjects: topLevel, childrenByParentKey: childrenMap };
  }, [extendedTasks, selectedNodeId]);

  const activeProjects = useMemo(
    () =>
      topLevelProjects.filter((task) => {
        const st = getEffectiveStatus(task);
        return st !== 'archived' && st !== 'done';
      }),
    [getEffectiveStatus, topLevelProjects],
  );

  const agentLookupMaps = useMemo(() => {
    const byScopedKey = new Map<string, TaskAgentRecord>();
    const byId = new Map<string, TaskAgentRecord>();
    for (const agent of availableAgents) {
      byScopedKey.set(makeScopedTaskKey(agent.nodeId, agent.id), agent);
      if (!byId.has(agent.id)) {
        byId.set(agent.id, agent);
      }
    }
    return { byScopedKey, byId };
  }, [availableAgents]);

  const lookupAgent = useCallback(
    (agentId: string, nodeId?: string | null): TaskAgentRecord | undefined => {
      if (nodeId) {
        const exact = agentLookupMaps.byScopedKey.get(makeScopedTaskKey(nodeId, agentId));
        if (exact) return exact;
      }
      return agentLookupMaps.byId.get(agentId);
    },
    [agentLookupMaps],
  );

  // Deduplicated member filter options grouped by machine node (MAC first, WIN second) and sorted by role.
  const memberSelectOptions = useMemo<readonly FridaySelectOption[]>(() => {
    const map = new Map<
      string,
      {
        id: string;
        name: string;
        role?: string;
        nodeId: string;
        nodeName?: string;
        sessionId: string | null;
        avatarPokemonId: number | null;
      }
    >();
    for (const agent of availableAgents) {
      if (agent.status === 'archived') continue;
      const agentNode = normalizePeerId(agent.nodeId, selfPeerId);
      const key = makeScopedTaskKey(agentNode, agent.id);
      map.set(key, {
        id: agent.id,
        name: agent.name,
        role: agent.role?.trim() || undefined,
        nodeId: agentNode,
        nodeName: agent.nodeName,
        sessionId: agent.sessionId,
        avatarPokemonId: agent.avatarPokemonId,
      });
    }
    for (const task of extendedTasks) {
      for (const member of task.members ?? []) {
        const memberNode = normalizePeerId(member.agent?.nodeId ?? member.agentNodeId, selfPeerId);
        const key = makeScopedTaskKey(memberNode, member.agentId);
        if (member.unboundAt || map.has(key)) continue;
        map.set(key, {
          id: member.agentId,
          name: member.agent?.name ?? member.agentId,
          role: member.agent?.role?.trim() || undefined,
          nodeId: memberNode,
          sessionId: member.agent?.sessionId ?? null,
          avatarPokemonId: member.agent?.avatarPokemonId ?? null,
        });
      }
    }
    const sorted = [...map.values()].sort(compareGroupedAgents);
    return [
      { value: 'all', label: '全部人员' },
      ...sorted.map((entry) => ({
        value: entry.id,
        label: entry.name,
        icon: (
          <PokemonAvatar
            taskId={entry.id}
            nodeId={entry.nodeId}
            sessionId={entry.sessionId}
            label={entry.name}
            spec={resolvePokemonSpecById(entry.avatarPokemonId)}
            size="xs"
            boxClassName="h-4 w-4"
          />
        ),
        group: formatAgentNodeGroup(
          entry.nodeId,
          entry.nodeName,
          nodes.find((node) => node.id === entry.nodeId)?.platform,
        ),
        badge: entry.role,
      })),
    ];
  }, [availableAgents, extendedTasks, nodes, selfPeerId]);

  // Flat sorted active project capsules (in_progress -> in_review -> todo).
  const filteredCards = useMemo(() => {
    const q = effectiveQuery.trim();
    const matchesText = (task: ExtendedWorkbenchTask) =>
      matchesAnyFuzzyField(
        [task.title, task.id, task.description, ...task.repos],
        q,
      );
    const matchesMember = (task: ExtendedWorkbenchTask) => {
      if (embedded || memberFilter === 'all') return true;
      if (task.assigneeAgentId === memberFilter) return true;
      if ((task.members ?? []).some((member) => !member.unboundAt && member.agentId === memberFilter)) return true;
      const children = childrenByParentKey.get(makeScopedTaskKey(readTaskNodeId(task, selectedNodeId), task.id)) ?? [];
      return children.some((child) => child.assigneeAgentId === memberFilter);
    };

    return activeProjects
      .filter((card) => {
        if (!matchesMember(card)) return false;
        if (!q) return true;
        const children = childrenByParentKey.get(makeScopedTaskKey(readTaskNodeId(card, selectedNodeId), card.id)) ?? [];
        return matchesText(card) || children.some(matchesText);
      })
      .sort((a, b) => {
        const statusA = getEffectiveStatus(a);
        const statusB = getEffectiveStatus(b);
        const orderA =
          statusA === 'in_progress' || statusA === 'in_review' || statusA === 'todo'
            ? PROJECT_STATUS_META[statusA].order
            : 3;
        const orderB =
          statusB === 'in_progress' || statusB === 'in_review' || statusB === 'todo'
            ? PROJECT_STATUS_META[statusB].order
            : 3;
        if (orderA !== orderB) return orderA - orderB;
        return (b.updatedAt || '').localeCompare(a.updatedAt || '');
      });
  }, [activeProjects, childrenByParentKey, effectiveQuery, embedded, getEffectiveStatus, memberFilter, selectedNodeId]);

  const archivedBoardTasks = useMemo(() => {
    const q = effectiveQuery.trim();
    return topLevelProjects.filter((task) => {
      const st = getEffectiveStatus(task);
      if (st !== 'archived' && st !== 'done') return false;
      if (!q) return true;
      return matchesAnyFuzzyField([task.title, task.id, ...task.repos], q);
    });
  }, [effectiveQuery, getEffectiveStatus, topLevelProjects]);

  const activeAgentCount = useMemo(() => {
    const busyKeys = new Set<string>();
    for (const task of extendedTasks) {
      if (task.id === COORDINATOR_TASK_ID) continue;
      const taskNode = readTaskNodeId(task, selectedNodeId);
      if (offlineNodeIdSet.has(taskNode)) continue;
      const isLocal = isLocalNode(taskNode, selfPeerId);
      for (const s of task.sessions) {
        if (isLocal && busySessionIds.has(s.id)) busyKeys.add(s.id);
      }
      for (const member of task.members ?? []) {
        if (member.unboundAt) continue;
        const memberAgent = lookupAgent(member.agentId, member.agentNodeId || taskNode) ?? member.agent;
        const memberIsLocal = isLocalNode(member.agentNodeId || memberAgent?.nodeId || taskNode, selfPeerId);
        if ((memberIsLocal && memberAgent?.sessionId && busySessionIds.has(memberAgent.sessionId)) || memberAgent?.busy) {
          busyKeys.add(memberAgent?.sessionId || `${member.agentNodeId}:${member.agentId}`);
        }
      }
    }
    return busyKeys.size;
  }, [busySessionIds, extendedTasks, lookupAgent, offlineNodeIdSet, selectedNodeId, selfPeerId]);

  const handleToggleArchivedDrawer = () => {
    const nextOpen = !archivedExpanded;
    setArchivedExpanded(nextOpen);
    if (nextOpen && typeof loadArchivedTasks === 'function') {
      if (normalizedExternalNodeIds && normalizedExternalNodeIds.length > 0) {
        for (const nid of normalizedExternalNodeIds) {
          void loadArchivedTasks(nid);
        }
      } else if (!includeArchived) {
        void loadArchivedTasks(selectedNodeId);
      }
    }
    if (nextOpen) {
      window.setTimeout(() => {
        archivedSectionRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
      }, 40);
    }
  };

  const drawerTask = drawerTarget
    ? taskByKey.get(makeScopedTaskKey(drawerTarget.nodeId, drawerTarget.taskId)) ?? null
    : null;
  const drawerTaskNodeId = drawerTask
    ? readTaskNodeId(drawerTask, drawerTarget?.nodeId ?? selectedNodeId)
    : (drawerTarget?.nodeId ?? selectedNodeId);
  const drawerSnapshot = typeof getNodeSnapshot === 'function' ? getNodeSnapshot(drawerTaskNodeId) : null;
  const drawerParentTask = drawerTask?.parentId
    ? taskByKey.get(makeScopedTaskKey(drawerTaskNodeId, drawerTask.parentId)) ?? null
    : null;
  const drawerSubtasks = drawerTask
    ? (childrenByParentKey.get(makeScopedTaskKey(drawerTaskNodeId, drawerTask.id)) ?? [])
    : [];

  const createModalNodeId = normalizePeerId(
    modalState?.nodeId
    ?? (normalizedExternalNodeIds && normalizedExternalNodeIds.length === 1
      ? normalizedExternalNodeIds[0]!
      : activeNodeId),
    selfPeerId,
  );
  const isCreateTargetOffline = offlineNodeIdSet.has(createModalNodeId);

  const modalSnapshot = typeof getNodeSnapshot === 'function' ? getNodeSnapshot(createModalNodeId) : null;
  const modalParentCandidates = useMemo(
    () =>
      topLevelProjects.filter(
        (project) => readTaskNodeId(project, selectedNodeId) === createModalNodeId,
      ),
    [createModalNodeId, selectedNodeId, topLevelProjects],
  );

  const handleConfirmContextAction = async (action: ProjectPendingConfirmAction) => {
    const targetNode = normalizePeerId(action.nodeId, selfPeerId);
    if (action.kind === 'archive') {
      await applyStatusChange(action.task.id, 'archived', targetNode);
      if (drawerTarget?.taskId === action.task.id && normalizePeerId(drawerTarget.nodeId, selfPeerId) === targetNode) {
        setDrawerTarget(null);
      }
      return;
    }
    if (action.kind === 'restore') {
      await applyStatusChange(action.task.id, 'in_progress', targetNode);
      return;
    }
    await deleteTask(action.task.id, targetNode);
    if (drawerTarget?.taskId === action.task.id && normalizePeerId(drawerTarget.nodeId, selfPeerId) === targetNode) {
      setDrawerTarget(null);
    }
  };

  const contextMenuItems = useMemo(() => {
    if (!contextMenu.state) return [];
    const target = contextMenu.state.data;
    const targetNode = normalizePeerId(target.nodeId, selfPeerId);
    const nodeInfo = nodes.find((n) => n.id === targetNode);
    const snap = typeof getNodeSnapshot === 'function' ? getNodeSnapshot(targetNode) : null;
    const isNodeOffline =
      isRemoteNode(targetNode, selfPeerId)
      && ((nodeInfo && !isNodeOnline(nodeInfo)) || Boolean(snap?.isOffline));

    const hasCachedGroupChat = Boolean(
      (groupChat?.channels ?? []).some(
        (ch) =>
          ch.projectId === target.task.id
          && normalizePeerId(ch.projectNodeId, selfPeerId) === targetNode,
      ),
    );

    return buildProjectContextMenuItems(target, {
      isNodeOffline,
      canOpenGroupChat: Boolean(groupChat),
      hasCachedGroupChat,
      onOpenGroupChat: async (task, nodeId) => {
        await openProjectGroupChatChannel(groupChat, task.id, nodeId, { isNodeOffline });
      },
      onOpenDetail: (task, nodeId) => {
        const normalized = normalizePeerId(nodeId, selfPeerId);
        if (typeof setFocusedTask === 'function') {
          setFocusedTask(task.id, normalized);
        } else {
          setSelectedTaskId(task.id);
        }
        setDrawerTarget({ taskId: task.id, nodeId: normalized });
      },
      onOpenDirectory: (task, nodeId) => {
        if (!task.taskDir) return;
        const openDir = openRepoDrawer ?? toggleRepoDrawer;
        openDir?.({
          name: task.title,
          path: task.taskDir,
          ...(isRemoteNode(nodeId, selfPeerId) ? { nodeId } : {}),
        });
      },
      onEditProject: (task, nodeId) => {
        setDrawerTarget(null);
        setModalState({
          mode: 'edit',
          defaultStatus: normalizeBoardTaskStatus(task.status),
          task: asExtendedTask(task),
          nodeId,
        });
      },
      onCreateSubtask: (task, nodeId) => {
        setDrawerTarget(null);
        setModalState({
          mode: 'create',
          defaultStatus: 'todo',
          defaultParentId: task.id,
          nodeId,
        });
      },
      onRequestArchive: (task, nodeId) => {
        setPendingConfirmAction({ kind: 'archive', task, nodeId });
      },
      onRequestRestore: (task, nodeId) => {
        setPendingConfirmAction({ kind: 'restore', task, nodeId });
      },
      onRequestDelete: (task, nodeId) => {
        setPendingConfirmAction({ kind: 'delete', task, nodeId });
      },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contextMenu.state, getNodeSnapshot, groupChat, nodes, openRepoDrawer, toggleRepoDrawer, workspaceActions]);

  const hasFilterActive = effectiveQuery.trim().length > 0 || (!embedded && memberFilter !== 'all');

  const gridAndArchivedContent = (
    <>
      {isLoading && extendedTasks.length === 0 ? (
        <div className="grid min-h-[120px] place-items-center text-xs text-muted-foreground">加载中…</div>
      ) : filteredCards.length === 0 ? (
        <div className="flex min-h-[112px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/70 px-3 py-6 text-center text-xs text-muted-foreground/75">
          <PixelDinoMark className="h-7 w-auto text-muted-foreground/30" />
          <span>{hasFilterActive ? '没有符合筛选条件的项目' : '暂无活跃项目'}</span>
        </div>
      ) : (
        <div
          data-testid="kanban-project-grid"
          className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3"
        >
          {filteredCards.map((card) => {
            const cardNodeId = readTaskNodeId(card, selectedNodeId);
            const cardSubtasks = childrenByParentKey.get(makeScopedTaskKey(cardNodeId, card.id)) ?? [];
            const rawStatus = getEffectiveStatus(card);
            const cardStatus: ProjectBoardStatus =
              rawStatus === 'todo' || rawStatus === 'in_progress' || rawStatus === 'in_review'
                ? rawStatus
                : 'in_progress';
            const isDrawerSelected =
              drawerTarget?.taskId === card.id && normalizePeerId(drawerTarget.nodeId, selfPeerId) === cardNodeId;
            return (
              <ProjectCapsuleCard
                key={`${cardNodeId}:${card.id}`}
                task={card}
                effectiveStatus={cardStatus}
                subtasks={cardSubtasks}
                lookupAgent={lookupAgent}
                taskNodeId={cardNodeId}
                isNodeOffline={offlineNodeIdSet.has(cardNodeId)}
                busySessionIds={busySessionIds}
                isSelected={isDrawerSelected || (selectedTaskId === card.id && cardNodeId === selectedNodeId)}
                workspaceActions={workspaceActions}
                onCardClick={(taskId, nodeId) => {
                  if (typeof setFocusedTask === 'function') {
                    setFocusedTask(taskId, nodeId);
                  } else {
                    setSelectedTaskId(taskId);
                  }
                  setDrawerTarget({ taskId, nodeId });
                }}
                onSelectTaskOnly={(taskId, nodeId) => {
                  if (typeof setFocusedTask === 'function') {
                    setFocusedTask(taskId, nodeId);
                  } else {
                    setSelectedTaskId(taskId);
                  }
                }}
                onCardContextMenu={(event) =>
                  contextMenu.open(event, {
                    task: card as unknown as WorkbenchTask,
                    nodeId: cardNodeId,
                    isArchived: false,
                  })
                }
              />
            );
          })}
        </div>
      )}

      {/* Collapsible Archived Drawer */}
      {(archivedBoardTasks.length > 0 || (!includeArchived && typeof loadArchivedTasks === 'function')) && (
        <div ref={archivedSectionRef} className="mt-4">
          <div aria-hidden="true" className="friday-pixel-divider mb-2.5" />
          <button
            type="button"
            data-testid="kanban-archived-toggle"
            aria-expanded={archivedExpanded}
            onClick={handleToggleArchivedDrawer}
            className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
          >
            {archivedExpanded ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0" />
            )}
            <Archive className="h-3.5 w-3.5 shrink-0 opacity-80" />
            <span>已归档</span>
            {archivedBoardTasks.length > 0 && (
              <span className="font-pixel rounded-sm bg-muted px-1.5 py-0.5 text-[9px] tabular-nums text-muted-foreground">
                {archivedBoardTasks.length}
              </span>
            )}
            {isLoadingArchived && <PixelBusyMatrix className="h-2.5 w-2.5" />}
          </button>

          {archivedExpanded && (
            <div data-testid="kanban-archived-section" className="mt-2.5">
              {isLoadingArchived && archivedBoardTasks.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border/70 px-3 py-5 text-center text-xs text-muted-foreground">
                  正在加载已归档项目…
                </div>
              ) : archivedBoardTasks.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border/70 px-3 py-5 text-center text-xs text-muted-foreground/80">
                  暂无已归档项目
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                  {archivedBoardTasks.map((task) => {
                    const archivedAvatar = readTaskAvatar(task);
                    const archivedNodeId = readTaskNodeId(task, selectedNodeId);
                    return (
                      <article
                        key={`${archivedNodeId}:${task.id}`}
                        data-testid={`kanban-archived-card-${task.id}`}
                        onClick={() => {
                          if (typeof setFocusedTask === 'function') {
                            setFocusedTask(task.id, archivedNodeId);
                          } else {
                            setSelectedTaskId(task.id);
                          }
                          setDrawerTarget({ taskId: task.id, nodeId: archivedNodeId });
                        }}
                        onContextMenu={(event) =>
                          contextMenu.open(event, {
                            task: task as unknown as WorkbenchTask,
                            nodeId: archivedNodeId,
                            isArchived: true,
                          })
                        }
                        className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-border/70 bg-card/75 p-3 opacity-85 transition-opacity hover:border-primary/40 hover:opacity-100"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <span className="shrink-0">
                            <ProjectAvatar avatar={archivedAvatar} seed={task.id} size="xs" label={task.title} dimmed />
                          </span>
                          <h3 className="truncate text-xs font-semibold text-foreground/85" title={task.title}>
                            {task.title}
                          </h3>
                          <span
                            data-testid={`kanban-archived-badge-${task.id}`}
                            className="shrink-0 rounded-[2px] border border-border/80 bg-muted/85 px-1 py-0.5 text-[9px] font-medium leading-none text-muted-foreground"
                          >
                            已结项
                          </span>
                        </div>
                        <div
                          className="flex shrink-0 items-center gap-1"
                          onClick={(event) => event.stopPropagation()}
                        >
                          <button
                            type="button"
                            disabled={offlineNodeIdSet.has(archivedNodeId)}
                            title={offlineNodeIdSet.has(archivedNodeId) ? '离线只读' : '取消归档'}
                            aria-label={`取消归档「${task.title}」`}
                            onClick={() => void applyStatusChange(task.id, 'in_progress', archivedNodeId)}
                            className="inline-flex h-6 items-center gap-1 rounded-md border border-border/70 bg-background px-2 text-[10px] font-medium text-foreground transition-colors hover:border-primary/50 hover:text-primary disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <ArchiveRestore className="h-3 w-3" />
                            <span>恢复</span>
                          </button>
                          <button
                            type="button"
                            disabled={offlineNodeIdSet.has(archivedNodeId)}
                            title={offlineNodeIdSet.has(archivedNodeId) ? '离线只读' : '删除项目'}
                            aria-label={`删除已归档任务「${task.title}」`}
                            onClick={() => void deleteTask(task.id, archivedNodeId)}
                            className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );

  return (
    <div
      data-testid="kanban-board"
      data-embedded={embedded ? 'true' : 'false'}
      className={
        embedded
          ? 'flex w-full flex-col text-foreground'
          : 'flex h-full w-full flex-col overflow-hidden bg-background text-foreground'
      }
    >
      {embedded ? (
        <div
          data-testid="kanban-embedded-header"
          className="mb-3 flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">项目</h2>
            <span
              data-testid="kanban-embedded-count"
              className="font-pixel rounded-sm bg-muted px-1.5 py-0.5 text-[9px] tabular-nums text-muted-foreground"
            >
              {filteredCards.length}
            </span>
          </div>
          <button
            type="button"
            disabled={isCreateTargetOffline}
            title={isCreateTargetOffline ? '当前机器离线，仅支持只读浏览' : undefined}
            onClick={() => {
              setDrawerTarget(null);
              setModalState({ mode: 'create', defaultStatus: 'todo', nodeId: createModalNodeId });
            }}
            className="friday-pixel-btn inline-flex h-7 items-center gap-1 bg-primary/90 px-2.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary disabled:cursor-not-allowed disabled:opacity-45"
          >
            <PixelPlusIcon className="h-3.5 w-3.5" />
            <span>新建项目</span>
          </button>
        </div>
      ) : (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/60 px-4 py-2">
          <div className="flex flex-wrap items-center gap-2">
            {orderedPairedNodes.length > 1 && (
              <div
                role="group"
                aria-label="切换项目节点"
                data-testid="kanban-node-switcher"
                className="inline-flex h-7 items-center rounded-md border border-input bg-background p-0.5 text-xs"
              >
                {orderedPairedNodes.map((node) => {
                  const nid = node.id;
                  const isSelected = selectedNodeId === nid;
                  const isRemote = !node.isLocal;
                  const online = isNodeOnline(node);
                  const label = node.displayName?.trim() || (isRemote ? nid : '本机');
                  return (
                    <button
                      key={node.id}
                      type="button"
                      data-testid={`kanban-node-tab-${node.id}`}
                      data-node-offline={online ? 'false' : 'true'}
                      aria-pressed={isSelected}
                      title={online ? label : `${label}（离线只读）`}
                      onClick={() => setActiveNodeId(node.id)}
                      className={`inline-flex h-full items-center gap-1 rounded px-2 font-medium transition-colors ${
                        isSelected
                          ? 'bg-primary/15 text-foreground'
                          : 'text-muted-foreground hover:text-foreground'
                      } ${online ? '' : 'opacity-70'}`}
                    >
                      <PixelPokeBallIcon className="h-3.5 w-3.5 shrink-0" />
                      <span className="font-pixel text-[8px] uppercase opacity-70">
                        {formatPlatformBadge(node.platform, isRemote)}
                      </span>
                      <span className="max-w-[120px] truncate">{label}</span>
                      {!online && (
                        <span className="rounded bg-muted px-1 py-0.5 text-[8px] leading-none text-muted-foreground">
                          离线
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            <FridaySelect
              ariaLabel="按人员筛选"
              data-testid="kanban-member-filter"
              size="sm"
              value={memberFilter}
              options={memberSelectOptions}
              onChange={setMemberFilter}
              className="min-w-[100px]"
            />

            {activeAgentCount > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-md bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                <PixelBusyMatrix className="h-2.5 w-2.5" />
                <span className="font-pixel text-[10px] tabular-nums">{activeAgentCount}</span>
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <PixelSearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                value={queryText}
                onChange={(event) => setQueryText(event.target.value)}
                placeholder="搜索项目或任务…"
                className="h-7 w-36 rounded-md border border-input bg-background pl-8 pr-2 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none sm:w-44"
              />
            </div>

            <button
              type="button"
              disabled={isCreateTargetOffline}
              title={isCreateTargetOffline ? '当前机器离线，仅支持只读浏览' : undefined}
              onClick={() => {
                setDrawerTarget(null);
                setModalState({ mode: 'create', defaultStatus: 'todo', nodeId: createModalNodeId });
              }}
              className="friday-pixel-btn inline-flex h-7 items-center gap-1 bg-primary/90 px-2.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary disabled:cursor-not-allowed disabled:opacity-45"
            >
              <PixelPlusIcon className="h-3.5 w-3.5" />
              <span>新建项目</span>
            </button>
          </div>
        </div>
      )}

      {error && (
        <div role="alert" className="mb-3 shrink-0 rounded border border-destructive/30 bg-destructive/10 px-4 py-1.5 text-xs text-destructive">
          {error}
        </div>
      )}

      {embedded ? (
        <div data-testid="kanban-canvas">{gridAndArchivedContent}</div>
      ) : (
        <div data-testid="kanban-canvas" className="friday-pixel-grid min-h-0 flex-1 overflow-y-auto p-3.5">
          <div className="mx-auto max-w-[1600px]">{gridAndArchivedContent}</div>
        </div>
      )}

      {/* Right-Side Ticket / Project Detail Drawer */}
      {drawerTask && (
        <TaskDetailDrawer
          key={`${drawerTaskNodeId}:${drawerTask.id}`}
          task={drawerTask}
          parentTask={drawerParentTask}
          subtasks={drawerSubtasks}
          availableAgents={availableAgents}
          availableRepos={drawerSnapshot?.availableRepos ?? availableRepos}
          workbenchRoot={drawerSnapshot?.workbenchRoot ?? workbenchRoot}
          activeNodeId={drawerTaskNodeId}
          activeRepoDrawer={activeRepoDrawer}
          repoGitSummaries={drawerSnapshot?.repoGitSummaries ?? repoGitSummaries}
          busySessionIds={busySessionIds}
          workspaceActions={workspaceActions}
          onClose={() => setDrawerTarget(null)}
          onSelectTask={(nextId) => {
            if (typeof setFocusedTask === 'function') {
              setFocusedTask(nextId, drawerTaskNodeId);
            } else {
              setSelectedTaskId(nextId);
            }
            setDrawerTarget({ taskId: nextId, nodeId: drawerTaskNodeId });
          }}
          onToggleRepoByName={(repo) => toggleRepoByName(repo, drawerTaskNodeId)}
          onToggleRepoDrawer={(target) => toggleRepoDrawer({ ...target, nodeId: target.nodeId ?? drawerTaskNodeId })}
          onUpdateTask={(taskId, patch) => updateTask(taskId, patch, drawerTaskNodeId)}
          onUpdateTaskStatus={(taskId, status) => applyStatusChange(taskId, status, drawerTaskNodeId)}
          onCreateSubtask={(input) => createTask(input, drawerTaskNodeId)}
          onRefreshTasks={() => refreshTasks(drawerTaskNodeId)}
        />
      )}

      {/* Create / Edit Project Modal */}
      {modalState && (
        <TaskFormModal
          initialTask={modalState.mode === 'edit' ? (modalState.task as unknown as WorkbenchTask) : null}
          defaultStatus={modalState.defaultStatus}
          defaultParentId={modalState.mode === 'create' ? modalState.defaultParentId ?? null : null}
          parentCandidates={modalParentCandidates as unknown as WorkbenchTask[]}
          hasSubtasks={Boolean(
            modalState.mode === 'edit'
            && modalState.task
            && (childrenByParentKey.get(makeScopedTaskKey(createModalNodeId, modalState.task.id))?.length ?? 0) > 0,
          )}
          availableRepos={modalSnapshot?.availableRepos ?? availableRepos}
          availableAgents={availableAgents}
          nodeId={createModalNodeId}
          onMembersBound={() => void refreshTasks(createModalNodeId)}
          onClose={() => setModalState(null)}
          onSubmit={async (values) => {
            const targetNode = normalizePeerId(modalState.nodeId ?? createModalNodeId, selfPeerId);
            if (modalState.mode === 'edit' && modalState.task) {
              return updateTask(
                modalState.task.id,
                {
                  title: values.title,
                  parentId: values.parentId,
                  status: values.status,
                  repos: values.repos,
                },
                targetNode,
              );
            }
            return createTask(values, targetNode);
          }}
        />
      )}

      <AppContextMenu
        anchor={contextMenu.state?.anchor ?? null}
        items={contextMenuItems}
        onClose={contextMenu.close}
        ariaLabel="项目右键菜单"
        testId="kanban-project-context-menu"
      />

      <ProjectActionConfirmModal
        action={pendingConfirmAction}
        onClose={() => setPendingConfirmAction(null)}
        onConfirm={handleConfirmContextAction}
      />
    </div>
  );
}
