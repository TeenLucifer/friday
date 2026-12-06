import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCorners,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  Loader2,
  Trash2,
} from 'lucide-react';

import {
  PixelBusyMatrix,
  PokemonAvatar,
  ProjectAvatar,
  type ParticipantLiveStatus,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { useTasks, type TaskWorkspaceActions } from '@/modules/tasks/context/TasksContext';
import TaskDetailDrawer from '@/modules/tasks/TaskDetailDrawer';
import TaskFormModal from '@/modules/tasks/TaskFormModal';
import {
  BOARD_COLUMNS,
  asExtendedTask,
  fetchAllAgents,
  isActiveBoardStatus,
  normalizeBoardTaskStatus,
  resolvePokemonSpecById,
  type ActiveBoardStatus,
  type BoardColumnConfig,
  type BoardTaskStatus,
  type ExtendedWorkbenchTask,
  type TaskAgentRecord,
} from '@/modules/tasks/utils/taskBoardApi';
import { useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';
import { isRemoteNodeId, LOCAL_NODE_ID, normalizeNodeId } from '@/shared/nodeRouting';
import {
  FridaySelect,
  PixelDinoMark,
  PixelPlusIcon,
  PixelPokeBallIcon,
  PixelSearchIcon,
  type FridaySelectOption,
} from '@/shared/ui';
import type { LLMProvider, WorkbenchTask } from '@/shared/types';

const MAX_CARD_MEMBER_AVATARS = 8;

const CANONICAL_ROLE_RANK = new Map<string, number>([
  ['总控', 0],
  ['工程全栈', 1],
  ['算法全栈', 2],
  ['项目验收', 3],
]);

function formatAgentNodeGroup(nodeId?: string | null, nodeName?: string | null): string {
  const normalized = normalizeNodeId(nodeId);
  const remote = isRemoteNodeId(normalized);
  const displayName = nodeName?.trim() || (remote ? normalized : '本机');
  return `${remote ? 'WIN' : 'MAC'} · ${displayName}`;
}

function compareGroupedAgents(
  a: { nodeId?: string | null; nodeName?: string | null; role?: string | null; name: string },
  b: { nodeId?: string | null; nodeName?: string | null; role?: string | null; name: string },
): number {
  const aRemote = isRemoteNodeId(normalizeNodeId(a.nodeId));
  const bRemote = isRemoteNodeId(normalizeNodeId(b.nodeId));
  if (aRemote !== bRemote) return aRemote ? 1 : -1;

  const aGroup = formatAgentNodeGroup(a.nodeId, a.nodeName);
  const bGroup = formatAgentNodeGroup(b.nodeId, b.nodeName);
  if (aGroup !== bGroup) return aGroup.localeCompare(bGroup, 'zh-CN');

  const aRole = a.role?.trim() || '';
  const bRole = b.role?.trim() || '';
  const aRank = CANONICAL_ROLE_RANK.get(aRole) ?? 99;
  const bRank = CANONICAL_ROLE_RANK.get(bRole) ?? 99;
  if (aRank !== bRank) return aRank - bRank;
  if (aRole !== bRole) return aRole.localeCompare(bRole, 'zh-CN');

  return a.name.localeCompare(b.name, 'zh-CN');
}

function readTaskAvatar(task: ExtendedWorkbenchTask): string | null {
  const raw = (task as { avatar?: string | null }).avatar;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

type KanbanColumnDropZoneProps = {
  column: BoardColumnConfig;
  count: number;
  onCreateInColumn: (status: ActiveBoardStatus) => void;
  children: React.ReactNode;
};

function KanbanColumnDropZone({
  column,
  count,
  onCreateInColumn,
  children,
}: KanbanColumnDropZoneProps) {
  const { isOver, setNodeRef } = useDroppable({
    id: column.status,
    data: { columnStatus: column.status },
  });

  return (
    <section
      ref={setNodeRef}
      data-kanban-column={column.status}
      data-drop-over={isOver ? 'true' : 'false'}
      className={`flex min-w-0 flex-col rounded-lg border p-2.5 transition-colors ${
        isOver
          ? `${column.accentBorderClass} bg-primary/5 ring-1 ring-primary/40`
          : 'border-border/70 bg-muted/20'
      }`}
    >
      <div className="mb-2.5 flex items-center justify-between gap-2 px-0.5">
        <div className="flex items-center gap-2">
          <span className={`h-2 w-2 rounded-[1px] ${column.dotClass}`} />
          <h2 className="text-xs font-semibold text-foreground">{column.title}</h2>
          <span
            data-testid={`kanban-column-count-${column.status}`}
            className="font-pixel rounded-sm bg-muted px-1.5 py-0.5 text-[9px] tabular-nums text-muted-foreground"
          >
            {count}
          </span>
        </div>
        <button
          type="button"
          title={`在「${column.title}」新建项目`}
          aria-label={`在「${column.title}」新建项目`}
          onClick={() => onCreateInColumn(column.status)}
          className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <PixelPlusIcon className="h-3.5 w-3.5" />
        </button>
      </div>

      {count === 0 ? (
        <div className="flex min-h-[120px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/70 px-3 py-6 text-center text-xs text-muted-foreground/75">
          <PixelDinoMark className="h-7 w-auto text-muted-foreground/30" />
          <span>暂无{column.title}项目</span>
        </div>
      ) : (
        <div className="space-y-2">{children}</div>
      )}
    </section>
  );
}

type DraggableKanbanCardProps = {
  task: ExtendedWorkbenchTask;
  effectiveStatus: ActiveBoardStatus;
  subtasks: ExtendedWorkbenchTask[];
  agentById: Map<string, TaskAgentRecord>;
  activeNodeId: string;
  busySessionIds: ReadonlySet<string>;
  isSelected: boolean;
  isOverlay?: boolean;
  workspaceActions: TaskWorkspaceActions;
  registerCardRef: (taskId: string, node: HTMLElement | null) => void;
  onCardClick: (taskId: string) => void;
  onSelectTaskOnly: (taskId: string) => void;
};

function DraggableKanbanCard({
  task,
  effectiveStatus,
  subtasks,
  agentById,
  activeNodeId,
  busySessionIds,
  isSelected,
  isOverlay = false,
  workspaceActions,
  registerCardRef,
  onCardClick,
  onSelectTaskOnly,
}: DraggableKanbanCardProps) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: isOverlay ? `${task.id}__overlay` : task.id,
    data: { taskId: task.id, columnStatus: effectiveStatus },
    disabled: isOverlay,
  });

  const setCombinedRef = useCallback(
    (node: HTMLElement | null) => {
      if (isOverlay) return;
      setNodeRef(node);
      registerCardRef(task.id, node);
    },
    [isOverlay, registerCardRef, setNodeRef, task.id],
  );

  const doneSubtasks = subtasks.filter((child) => normalizeBoardTaskStatus(child.status) === 'done').length;
  const activeMembers = (task.members ?? []).filter((member) => !member.unboundAt);
  const assigneeAgent = task.assigneeAgentId ? agentById.get(task.assigneeAgentId) : undefined;
  const customAvatar = readTaskAvatar(task);

  const busyIds = new Set<string>();
  for (const session of task.sessions) {
    if (busySessionIds.has(session.id)) busyIds.add(session.id);
  }
  for (const member of activeMembers) {
    const memberAgent = member.agent ?? agentById.get(member.agentId);
    if (memberAgent?.sessionId && busySessionIds.has(memberAgent.sessionId)) {
      busyIds.add(memberAgent.sessionId);
    }
  }
  for (const child of subtasks) {
    for (const session of child.sessions) {
      if (busySessionIds.has(session.id)) busyIds.add(session.id);
    }
    const childAgent = child.assigneeAgentId ? agentById.get(child.assigneeAgentId) : undefined;
    if (childAgent?.sessionId && busySessionIds.has(childAgent.sessionId)) {
      busyIds.add(childAgent.sessionId);
    }
  }
  const runningCount = busyIds.size;
  const hasMembersRow = activeMembers.length > 0 || Boolean(assigneeAgent);

  return (
    <article
      ref={isOverlay ? undefined : setCombinedRef}
      {...(isOverlay ? {} : attributes)}
      {...(isOverlay ? {} : listeners)}
      data-kanban-card={isOverlay ? undefined : task.id}
      data-kanban-drag-overlay={isOverlay ? task.id : undefined}
      data-selected={isSelected ? 'true' : 'false'}
      data-dragging={!isOverlay && isDragging ? 'true' : 'false'}
      onClick={isOverlay ? undefined : () => onCardClick(task.id)}
      className={`group flex flex-col gap-2 rounded-lg border bg-card p-3 transition-all ${
        isOverlay
          ? 'pointer-events-none cursor-grabbing border-primary shadow-2xl ring-2 ring-primary/40'
          : `friday-pixel-card-hover cursor-grab shadow-sm hover:border-primary/60 ${
              isSelected ? 'border-primary ring-1 ring-primary/30' : 'border-border/80'
            } ${isDragging ? 'pointer-events-none opacity-0' : ''}`
      }`}
    >
      {/* 1. Header: optional custom ProjectAvatar + project title + live PixelBusyMatrix */}
      <div className="flex items-start gap-2">
        {customAvatar && (
          <span data-testid={`kanban-project-avatar-${task.id}`} className="mt-0.5 shrink-0">
            <ProjectAvatar avatar={customAvatar} seed={task.id} size="xs" label={task.title} />
          </span>
        )}
        <h3
          title={task.id}
          className="line-clamp-2 min-w-0 flex-1 text-[13px] font-semibold leading-snug text-foreground"
        >
          {task.title}
        </h3>
        {runningCount > 0 && (
          <span
            data-testid={`kanban-card-busy-${task.id}`}
            title={`${runningCount} 位成员正在处理中`}
            className="mt-1 inline-flex shrink-0 items-center"
          >
            <PixelBusyMatrix className="h-2.5 w-2.5" />
          </span>
        )}
      </div>

      {/* 2. Horizontal Pokémon member avatars row (PM gold ring, hover name tooltip, click opens terminal without bubbling) */}
      {hasMembersRow && (
        <div
          data-testid={`kanban-members-${task.id}`}
          className="flex min-w-0 flex-wrap items-center gap-1.5"
        >
          {activeMembers.slice(0, MAX_CARD_MEMBER_AVATARS).map((member) => {
            const agent = member.agent ?? agentById.get(member.agentId);
            const memberName = agent?.name ?? member.agentId;
            const isPm = member.memberRole.toLowerCase() === 'pm';
            const memberSessionId = agent?.sessionId ?? null;
            const canOpenTerminal = Boolean(memberSessionId);
            const memberStatus: ParticipantLiveStatus | null =
              (memberSessionId && busySessionIds.has(memberSessionId)) || agent?.busy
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
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelectTaskOnly(task.id);
                    workspaceActions.openTaskSession(
                      {
                        provider: (agent?.provider || 'agy') as LLMProvider,
                        id: memberSessionId,
                        label: memberName,
                      },
                      task.repos[0],
                      task.id,
                      member.agentNodeId || activeNodeId,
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
                onPointerDown={(event) => event.stopPropagation()}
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
            const canOpenTerminal = Boolean(assigneeSessionId);
            const assigneeStatus: ParticipantLiveStatus | null =
              (assigneeSessionId && busySessionIds.has(assigneeSessionId)) || assigneeAgent.busy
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
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelectTaskOnly(task.id);
                    workspaceActions.openTaskSession(
                      {
                        provider: (assigneeAgent.provider || 'agy') as LLMProvider,
                        id: assigneeSessionId,
                        label: assigneeAgent.name,
                      },
                      task.repos[0],
                      task.id,
                      assigneeAgent.nodeId || activeNodeId,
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
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => event.stopPropagation()}
                className="relative inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-background/80 ring-1 ring-border/60"
              >
                {avatarEl}
              </span>
            );
          })()}
        </div>
      )}

      {/* 3. Minimalist subtask progress counter (rendered ONLY when subtasks exist) */}
      {subtasks.length > 0 && (
        <div className="flex items-center justify-end">
          <span
            data-testid={`kanban-subtask-progress-${task.id}`}
            className="font-pixel inline-flex shrink-0 items-center rounded-sm bg-muted px-1.5 py-0.5 text-[9px] tabular-nums text-muted-foreground"
          >
            {doneSubtasks}/{subtasks.length}
          </span>
        </div>
      )}
    </article>
  );
}

/** 4-column drag-and-drop Project Kanban board (todo | in_progress | in_review | done) with minimalist project cards and right detail drawer. */
export default function KanbanBoard() {
  const {
    tasks,
    activeNodeId = LOCAL_NODE_ID,
    availableRepos,
    workbenchRoot,
    selectedTaskId,
    setSelectedTaskId,
    activeRepoDrawer,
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
  const { nodes, activeNodeId: nodesActiveId, setActiveNodeId } = useNodes();
  const busySessionIds = useBusySessionIdSet();

  const orderedNodes = useMemo(() => {
    return [...nodes].sort((a, b) => {
      const aLocal = a.isLocal || normalizeNodeId(a.id) === LOCAL_NODE_ID;
      const bLocal = b.isLocal || normalizeNodeId(b.id) === LOCAL_NODE_ID;
      if (aLocal !== bLocal) return aLocal ? -1 : 1;
      return (a.displayName || a.id).localeCompare(b.displayName || b.id, 'zh-CN');
    });
  }, [nodes]);
  const selectedNodeId = normalizeNodeId(activeNodeId || nodesActiveId);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor),
  );

  // Clean single-row topbar filters: member ('all' | agentId) + search query.
  const [memberFilter, setMemberFilter] = useState<string>('all');
  const [queryText, setQueryText] = useState('');

  // Available Pokémon agents fetched via `GET /api/agents?scope=all`.
  const [availableAgents, setAvailableAgents] = useState<TaskAgentRecord[]>([]);

  // Active right-side detail drawer target task ID.
  const [drawerTaskId, setDrawerTaskId] = useState<string | null>(null);

  // Optimistic status overrides while a drag-and-drop or status request is in flight.
  const [optimisticStatuses, setOptimisticStatuses] = useState<Record<string, BoardTaskStatus>>({});
  const [activeDragId, setActiveDragId] = useState<string | null>(null);
  const [activeDragWidth, setActiveDragWidth] = useState<number | null>(null);

  // Create project modal state.
  const [modalState, setModalState] = useState<{
    defaultStatus?: BoardTaskStatus;
  } | null>(null);

  const [archivedExpanded, setArchivedExpanded] = useState(false);

  const cardRefs = useRef(new Map<string, HTMLElement>());
  const archivedSectionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchAllAgents('all')
      .then((agents) => {
        if (!cancelled) setAvailableAgents(agents);
      })
      .catch(() => {
        // Gracefully ignore in environments/tests where /api/agents isn't stubbed.
      });
    return () => {
      cancelled = true;
    };
  }, [activeNodeId]);

  useEffect(() => {
    if (!selectedTaskId) return;
    cardRefs.current.get(selectedTaskId)?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [selectedTaskId, archivedExpanded]);

  const registerCardRef = useCallback((taskId: string, node: HTMLElement | null) => {
    if (node) cardRefs.current.set(taskId, node);
    else cardRefs.current.delete(taskId);
  }, []);

  const extendedTasks = useMemo(
    () => tasks.map(asExtendedTask),
    [tasks],
  );

  const taskById = useMemo(
    () => new Map(extendedTasks.map((task) => [task.id, task])),
    [extendedTasks],
  );

  const getEffectiveStatus = useCallback(
    (task: ExtendedWorkbenchTask): BoardTaskStatus =>
      optimisticStatuses[task.id] ?? normalizeBoardTaskStatus(task.status),
    [optimisticStatuses],
  );

  const applyStatusChange = useCallback(
    async (taskId: string, targetStatus: BoardTaskStatus) => {
      setOptimisticStatuses((prev) => ({ ...prev, [taskId]: targetStatus }));
      try {
        if (typeof updateTaskStatus === 'function') {
          await updateTaskStatus(taskId, targetStatus);
        } else {
          await updateTask(taskId, { status: targetStatus });
        }
      } catch {
        // TasksContext rolls back on error; clear local override below.
      } finally {
        setOptimisticStatuses((prev) => {
          if (!(taskId in prev)) return prev;
          const next = { ...prev };
          delete next[taskId];
          return next;
        });
      }
    },
    [updateTask, updateTaskStatus],
  );

  const { topLevelProjects, childrenByParentId } = useMemo(() => {
    const nonFriday = extendedTasks.filter((task) => task.id !== '_friday');
    const byId = new Map(nonFriday.map((task) => [task.id, task]));
    const topLevel: ExtendedWorkbenchTask[] = [];
    const childrenMap = new Map<string, ExtendedWorkbenchTask[]>();

    for (const task of nonFriday) {
      const parent = task.parentId ? byId.get(task.parentId) : undefined;
      if (parent && parent.id !== task.id && !parent.parentId) {
        const list = childrenMap.get(parent.id);
        if (list) list.push(task);
        else childrenMap.set(parent.id, [task]);
      } else {
        topLevel.push(task);
      }
    }

    return { topLevelProjects: topLevel, childrenByParentId: childrenMap };
  }, [extendedTasks]);

  const activeProjects = useMemo(
    () => topLevelProjects.filter((task) => getEffectiveStatus(task) !== 'archived'),
    [getEffectiveStatus, topLevelProjects],
  );

  const agentById = useMemo(() => {
    const map = new Map<string, TaskAgentRecord>();
    for (const agent of availableAgents) {
      map.set(agent.id, agent);
    }
    return map;
  }, [availableAgents]);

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
      map.set(agent.id, {
        id: agent.id,
        name: agent.name,
        role: agent.role?.trim() || undefined,
        nodeId: agent.nodeId,
        nodeName: agent.nodeName,
        sessionId: agent.sessionId,
        avatarPokemonId: agent.avatarPokemonId,
      });
    }
    for (const task of extendedTasks) {
      for (const member of task.members ?? []) {
        if (member.unboundAt || map.has(member.agentId)) continue;
        map.set(member.agentId, {
          id: member.agentId,
          name: member.agent?.name ?? member.agentId,
          role: member.agent?.role?.trim() || undefined,
          nodeId: member.agent?.nodeId ?? member.agentNodeId,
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
        group: formatAgentNodeGroup(entry.nodeId, entry.nodeName),
        badge: entry.role,
      })),
    ];
  }, [availableAgents, extendedTasks]);

  // Always show top-level active project cards across the 4 columns.
  const filteredCards = useMemo(() => {
    const q = queryText.trim().toLowerCase();
    const matchesText = (task: ExtendedWorkbenchTask) => (
      task.title.toLowerCase().includes(q)
      || task.id.toLowerCase().includes(q)
      || (task.description?.toLowerCase().includes(q) ?? false)
      || task.repos.some((repo) => repo.toLowerCase().includes(q))
    );
    const matchesMember = (task: ExtendedWorkbenchTask) => {
      if (memberFilter === 'all') return true;
      if (task.assigneeAgentId === memberFilter) return true;
      if ((task.members ?? []).some((member) => !member.unboundAt && member.agentId === memberFilter)) return true;
      const children = childrenByParentId.get(task.id) ?? [];
      return children.some((child) => child.assigneeAgentId === memberFilter);
    };

    return activeProjects.filter((card) => {
      if (!matchesMember(card)) return false;
      if (!q) return true;
      const children = childrenByParentId.get(card.id) ?? [];
      return matchesText(card) || children.some(matchesText);
    });
  }, [activeProjects, childrenByParentId, memberFilter, queryText]);

  const cardsByColumn = useMemo(() => {
    const grouped: Record<ActiveBoardStatus, ExtendedWorkbenchTask[]> = {
      todo: [],
      in_progress: [],
      in_review: [],
      done: [],
    };
    for (const card of filteredCards) {
      const status = getEffectiveStatus(card);
      if (isActiveBoardStatus(status)) {
        grouped[status].push(card);
      }
    }
    return grouped;
  }, [filteredCards, getEffectiveStatus]);

  const archivedBoardTasks = useMemo(() => {
    const q = queryText.trim().toLowerCase();
    return topLevelProjects.filter((task) => {
      if (getEffectiveStatus(task) !== 'archived') return false;
      if (!q) return true;
      return (
        task.title.toLowerCase().includes(q)
        || task.id.toLowerCase().includes(q)
        || task.repos.some((repo) => repo.toLowerCase().includes(q))
      );
    });
  }, [getEffectiveStatus, queryText, topLevelProjects]);

  const activeAgentCount = useMemo(
    () => tasks
      .filter((task) => task.id !== '_friday')
      .reduce((count, task) => count + task.sessions.filter((s) => busySessionIds.has(s.id)).length, 0),
    [busySessionIds, tasks],
  );

  const handleToggleArchivedDrawer = () => {
    const nextOpen = !archivedExpanded;
    setArchivedExpanded(nextOpen);
    if (nextOpen && !includeArchived && typeof loadArchivedTasks === 'function') {
      void loadArchivedTasks();
    }
    if (nextOpen) {
      window.setTimeout(() => {
        archivedSectionRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
      }, 40);
    }
  };

  const handleDragStart = (event: DragStartEvent) => {
    const id = String(event.active.id);
    setActiveDragId(id);
    const cardEl = cardRefs.current.get(id);
    setActiveDragWidth(cardEl?.offsetWidth ?? null);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    setActiveDragId(null);
    setActiveDragWidth(null);
    const { active, over } = event;
    if (!over) return;
    const taskId = String(active.id);
    const overColumn = (over.data.current as { columnStatus?: unknown } | undefined)?.columnStatus ?? over.id;
    if (!isActiveBoardStatus(overColumn)) return;
    const draggedTask = taskById.get(taskId);
    if (!draggedTask) return;
    const currentStatus = getEffectiveStatus(draggedTask);
    if (currentStatus === overColumn) return;
    void applyStatusChange(taskId, overColumn);
  };

  const activeDragTask = activeDragId ? taskById.get(activeDragId) ?? null : null;
  const drawerTask = drawerTaskId ? taskById.get(drawerTaskId) ?? null : null;
  const drawerParentTask = drawerTask?.parentId ? taskById.get(drawerTask.parentId) ?? null : null;
  const drawerSubtasks = drawerTask ? (childrenByParentId.get(drawerTask.id) ?? []) : [];

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background text-foreground">
      {/* Clean Single-Row Topbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/60 px-4 py-2">
        <div className="flex flex-wrap items-center gap-2">
          {orderedNodes.length > 1 && (
            <div
              role="group"
              aria-label="切换项目节点"
              data-testid="kanban-node-switcher"
              className="inline-flex h-7 items-center rounded-md border border-input bg-background p-0.5 text-xs"
            >
              {orderedNodes.map((node) => {
                const nid = normalizeNodeId(node.id);
                const isSelected = selectedNodeId === nid;
                const isRemote = isRemoteNodeId(nid);
                const isOffline = !node.isLocal && node.status === 'offline';
                const label = node.displayName?.trim() || (isRemote ? nid : '本机');
                return (
                  <button
                    key={node.id}
                    type="button"
                    data-testid={`kanban-node-tab-${node.id}`}
                    aria-pressed={isSelected}
                    title={isOffline ? `${label}（离线）` : label}
                    onClick={() => setActiveNodeId(node.id)}
                    className={`inline-flex h-full items-center gap-1 rounded px-2 font-medium transition-colors ${
                      isSelected
                        ? 'bg-primary/15 text-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    <PixelPokeBallIcon className="h-3.5 w-3.5 shrink-0" />
                    <span className="font-pixel text-[8px] uppercase opacity-70">
                      {isRemote ? 'WIN' : 'MAC'}
                    </span>
                    <span className="max-w-[120px] truncate">{label}</span>
                    {isOffline && (
                      <span
                        aria-hidden="true"
                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-muted-foreground/50"
                      />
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

          {(archivedBoardTasks.length > 0 || typeof loadArchivedTasks === 'function') && (
            <button
              type="button"
              onClick={handleToggleArchivedDrawer}
              className={`inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs font-medium transition-colors ${
                archivedExpanded
                  ? 'border-primary/60 bg-primary/10 text-primary'
                  : 'border-border bg-background text-muted-foreground hover:text-foreground'
              }`}
            >
              <Archive className="h-3.5 w-3.5" />
              <span>已归档</span>
              {archivedBoardTasks.length > 0 && (
                <span className="font-pixel text-[9px] tabular-nums">{archivedBoardTasks.length}</span>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={() => setModalState({ defaultStatus: 'todo' })}
            className="friday-pixel-btn inline-flex h-7 items-center gap-1 bg-primary/90 px-2.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary"
          >
            <PixelPlusIcon className="h-3.5 w-3.5" />
            <span>新建项目</span>
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="shrink-0 border-b border-border bg-destructive/10 px-4 py-1.5 text-xs text-destructive">
          {error}
        </div>
      )}

      {/* Main 4-Column Drag-and-Drop Canvas */}
      <div data-testid="kanban-canvas" className="friday-pixel-grid min-h-0 flex-1 overflow-y-auto p-3.5">
        {isLoading && tasks.length === 0 ? (
          <div className="grid h-full place-items-center text-xs text-muted-foreground">加载中…</div>
        ) : (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCorners}
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
            onDragCancel={() => setActiveDragId(null)}
          >
            <div className="mx-auto grid max-w-[1600px] grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-4">
              {BOARD_COLUMNS.map((column) => {
                const columnCards = cardsByColumn[column.status];
                return (
                  <KanbanColumnDropZone
                    key={column.status}
                    column={column}
                    count={columnCards.length}
                    onCreateInColumn={(status) => setModalState({ defaultStatus: status })}
                  >
                    {columnCards.map((card) => {
                      const cardSubtasks = childrenByParentId.get(card.id) ?? [];
                      return (
                        <DraggableKanbanCard
                          key={card.id}
                          task={card}
                          effectiveStatus={column.status}
                          subtasks={cardSubtasks}
                          agentById={agentById}
                          activeNodeId={activeNodeId}
                          busySessionIds={busySessionIds}
                          isSelected={selectedTaskId === card.id || drawerTaskId === card.id}
                          workspaceActions={workspaceActions}
                          registerCardRef={registerCardRef}
                          onCardClick={(taskId) => {
                            setSelectedTaskId(taskId);
                            setDrawerTaskId(taskId);
                          }}
                          onSelectTaskOnly={setSelectedTaskId}
                        />
                      );
                    })}
                  </KanbanColumnDropZone>
                );
              })}
            </div>

            <DragOverlay dropAnimation={null}>
              {activeDragTask ? (
                <div style={activeDragWidth ? { width: `${activeDragWidth}px` } : { width: '320px' }}>
                  <DraggableKanbanCard
                    task={activeDragTask}
                    effectiveStatus={(() => {
                      const st = getEffectiveStatus(activeDragTask);
                      return isActiveBoardStatus(st) ? st : 'in_progress';
                    })()}
                    subtasks={childrenByParentId.get(activeDragTask.id) ?? []}
                    agentById={agentById}
                    activeNodeId={activeNodeId}
                    busySessionIds={busySessionIds}
                    isSelected
                    isOverlay
                    workspaceActions={workspaceActions}
                    registerCardRef={() => undefined}
                    onCardClick={() => undefined}
                    onSelectTaskOnly={() => undefined}
                  />
                </div>
              ) : null}
            </DragOverlay>
          </DndContext>
        )}

        {/* Collapsible Archived Drawer */}
        {(archivedBoardTasks.length > 0 || typeof loadArchivedTasks === 'function') && (
          <div ref={archivedSectionRef} className="mx-auto mt-5 max-w-[1600px]">
            <div aria-hidden="true" className="friday-pixel-divider mb-3" />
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
              {isLoadingArchived && <Loader2 className="h-3 w-3 animate-spin" />}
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
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                    {archivedBoardTasks.map((task) => {
                      const archivedAvatar = readTaskAvatar(task);
                      return (
                        <article
                          key={task.id}
                          data-testid={`kanban-archived-card-${task.id}`}
                          onClick={() => {
                            setSelectedTaskId(task.id);
                            setDrawerTaskId(task.id);
                          }}
                          className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-border/70 bg-card/75 p-3 opacity-85 transition-opacity hover:border-primary/40 hover:opacity-100"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            {archivedAvatar && (
                              <span className="shrink-0">
                                <ProjectAvatar avatar={archivedAvatar} seed={task.id} size="xs" label={task.title} />
                              </span>
                            )}
                            <h3 className="truncate text-xs font-semibold text-foreground/90" title={task.title}>
                              {task.title}
                            </h3>
                          </div>
                          <div
                            className="flex shrink-0 items-center gap-1"
                            onClick={(event) => event.stopPropagation()}
                          >
                            <button
                              type="button"
                              title="取消归档"
                              aria-label={`取消归档「${task.title}」`}
                              onClick={() => void applyStatusChange(task.id, 'done')}
                              className="inline-flex h-6 items-center gap-1 rounded-md border border-border/70 bg-background px-2 text-[10px] font-medium text-foreground transition-colors hover:border-primary/50 hover:text-primary"
                            >
                              <ArchiveRestore className="h-3 w-3" />
                              <span>恢复</span>
                            </button>
                            <button
                              type="button"
                              title="删除项目"
                              aria-label={`删除已归档任务「${task.title}」`}
                              onClick={() => void deleteTask(task.id)}
                              className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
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
      </div>

      {/* Right-Side Ticket / Project Detail Drawer */}
      {drawerTask && (
        <TaskDetailDrawer
          key={drawerTask.id}
          task={drawerTask}
          parentTask={drawerParentTask}
          subtasks={drawerSubtasks}
          availableAgents={availableAgents}
          availableRepos={availableRepos}
          workbenchRoot={workbenchRoot}
          activeNodeId={activeNodeId}
          activeRepoDrawer={activeRepoDrawer}
          repoGitSummaries={repoGitSummaries}
          busySessionIds={busySessionIds}
          workspaceActions={workspaceActions}
          onClose={() => setDrawerTaskId(null)}
          onSelectTask={(nextId) => {
            setSelectedTaskId(nextId);
            setDrawerTaskId(nextId);
          }}
          onToggleRepoByName={(repo) => toggleRepoByName(repo)}
          onToggleRepoDrawer={(target) => toggleRepoDrawer(target)}
          onUpdateTask={(taskId, patch) => updateTask(taskId, patch)}
          onUpdateTaskStatus={(taskId, status) => applyStatusChange(taskId, status)}
          onCreateSubtask={(input) => createTask(input)}
          onRefreshTasks={() => refreshTasks()}
        />
      )}

      {/* Create Project Modal */}
      {modalState && (
        <TaskFormModal
          initialTask={null}
          defaultStatus={modalState.defaultStatus}
          defaultParentId={null}
          parentCandidates={topLevelProjects as unknown as WorkbenchTask[]}
          hasSubtasks={false}
          availableRepos={availableRepos}
          availableAgents={availableAgents}
          nodeId={activeNodeId}
          onMembersBound={() => void refreshTasks()}
          onClose={() => setModalState(null)}
          onSubmit={async (values) => createTask(values)}
        />
      )}
    </div>
  );
}
