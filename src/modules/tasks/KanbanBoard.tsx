import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Trash2,
} from 'lucide-react';

import {
  PixelBusyMatrix,
  PokemonAvatar,
  useGroupChatOptional,
  type ParticipantLiveStatus,
} from '@/modules/group-chat';
import { isNodeOnline, NodePillSwitcher, useNodes } from '@/modules/nodes';
import {
  FirstRunGuideCard,
  readFirstRunGuideDismissed,
} from '@/modules/tasks/components/FirstRunGuideCard';
import { FolderPickerModal } from '@/modules/tasks/components/FolderPickerModal';
import { requestRevealWorkspaceDirectory } from '@/shared/filesWorkspaceNav';
import { useTasks, type TaskWorkspaceActions } from '@/modules/tasks/context/TasksContext';
import {
  buildProjectContextMenuItems,
  openProjectGroupChatChannel,
  ProjectActionConfirmModal,
  type ProjectContextTarget,
  type ProjectPendingConfirmAction,
} from '@/modules/tasks/projectContextMenu';
import TaskDetailDrawer, { type ProjectProgressViewState } from '@/modules/tasks/TaskDetailDrawer';
import TaskFormModal from '@/modules/tasks/TaskFormModal';
import { resolveTaskAgentDisplaySpec } from '@/modules/tasks/utils/taskAgentAvatars';
import {
  asExtendedTask,
  compareGroupedAgents,
  fetchAllAgents,
  formatAgentNodeGroup,
  normalizeBoardTaskStatus,
  type BoardTaskStatus,
  type ExtendedWorkbenchTask,
  type ProjectBoardStatus,
  type TaskAgentRecord,
} from '@/modules/tasks/utils/taskBoardApi';
import { api, readApiJson, subscribeAgentsSnapshot } from '@/shared/api';
import { useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';
import { matchesAnyFuzzyField } from '@/shared/fuzzySearch';
import {
  useMegaVariantMap,
  useShinyVariantMap,
  type MegaVariantMap,
  type ShinyVariantMap,
} from '@/shared/megaVariantStore';
import { useProviderProbesVersion } from '@/shared/providerProbesStore';
import {
  COORDINATOR_TASK_ID,
  isLocalNode,
  isRemoteNode,
  normalizePeerId,
} from '@/shared/nodeRouting';
import type { LLMProvider, WorkbenchTask } from '@/shared/types';
import {
  AppContextMenu,
  FridaySelect,
  PixelPlusIcon,
  PixelSearchIcon,
  useContextMenu,
  type FridaySelectOption,
} from '@/shared/ui';

const MAX_CARD_MEMBER_AVATARS = 8;

const PROJECT_STATUS_META: Record<
  ProjectBoardStatus,
  { title: string; textClass: string; order: number }
> = {
  in_progress: {
    title: '进行中',
    textClass: 'text-[var(--gba-blue)]',
    order: 0,
  },
  in_review: {
    title: '待验收',
    textClass: 'text-[var(--gba-gold-text)]',
    order: 1,
  },
  todo: {
    title: '待办',
    textClass: 'text-muted-foreground',
    order: 2,
  },
};

function readTaskNodeId(task: ExtendedWorkbenchTask, fallbackNodeId: string): string {
  const raw = (task as { nodeId?: string | null }).nodeId;
  return normalizePeerId(raw, fallbackNodeId);
}

function makeScopedTaskKey(nodeId: string, taskId: string): string {
  return `${normalizePeerId(nodeId)}:${taskId}`;
}

type DrawerTargetState = {
  taskId: string;
  nodeId: string;
  initialTab?: 'overview' | 'progress' | 'artifacts' | 'members';
  focusSubtaskId?: string | null;
  parentReturnProject?: { taskId: string; nodeId: string; focusSubtaskId: string } | null;
};

type ProjectCapsuleCardProps = {
  task: ExtendedWorkbenchTask;
  effectiveStatus: ProjectBoardStatus;
  subtasks: ExtendedWorkbenchTask[];
  /** UX-15: Subtasks matching the current search query, surfaced inline below the card title. */
  matchedSubtasks?: ExtendedWorkbenchTask[];
  lookupAgent: (agentId: string, nodeId?: string | null) => TaskAgentRecord | undefined;
  taskNodeId: string;
  isNodeOffline?: boolean;
  busySessionIds: ReadonlySet<string>;
  isSelected: boolean;
  workspaceActions: TaskWorkspaceActions;
  onCardClick: (taskId: string, nodeId: string) => void;
  onMatchedSubtaskClick?: (projectId: string, nodeId: string, subtaskId: string) => void;
  onSelectTaskOnly: (taskId: string, nodeId: string) => void;
  onCardContextMenu?: (event: ReactMouseEvent<HTMLElement>) => void;
};

function ProjectCapsuleCard({
  task,
  effectiveStatus,
  subtasks,
  matchedSubtasks = [],
  lookupAgent,
  taskNodeId,
  isNodeOffline = false,
  busySessionIds,
  isSelected,
  workspaceActions,
  onCardClick,
  onMatchedSubtaskClick,
  onSelectTaskOnly,
  onCardContextMenu,
}: ProjectCapsuleCardProps) {
  const { selfPeerId, isNodeOffline: checkPeerOffline } = useNodes();
  const [memberHintText, setMemberHintText] = useState<string | null>(null);
  const memberHintTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (memberHintTimerRef.current !== null) {
        window.clearTimeout(memberHintTimerRef.current);
      }
    },
    [],
  );

  const showMemberHint = (message: string) => {
    setMemberHintText(message);
    if (memberHintTimerRef.current !== null) {
      window.clearTimeout(memberHintTimerRef.current);
    }
    memberHintTimerRef.current = window.setTimeout(() => {
      setMemberHintText(null);
      memberHintTimerRef.current = null;
    }, 2600);
  };
  const doneSubtasks = subtasks.filter((child) => normalizeBoardTaskStatus(child.status) === 'done').length;
  const activeMembers = (task.members ?? []).filter((member) => !member.unboundAt);
  const assigneeAgent = task.assigneeAgentId
    ? lookupAgent(task.assigneeAgentId, task.assigneeNodeId || taskNodeId)
    : undefined;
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
  const megaVariantMap = useMegaVariantMap();
  const shinyVariantMap = useShinyVariantMap();
  useProviderProbesVersion();
  const displayAvatarOptions = { megaVariantMap, shinyVariantMap, selfPeerId };
  const hasMembersRow = activeMembers.length > 0 || Boolean(assigneeAgent);

  return (
    <article
      data-kanban-card={task.id}
      data-project-status={effectiveStatus}
      data-selected={isSelected ? 'true' : 'false'}
      tabIndex={0}
      aria-label={`项目：${task.title}`}
      onClick={() => onCardClick(task.id, taskNodeId)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onCardClick(task.id, taskNodeId);
        }
      }}
      onContextMenu={onCardContextMenu}
      className="friday-gba-card group flex min-h-[152px] cursor-pointer flex-col justify-between px-[27px] pb-[20px] pt-[23px] text-left transition-colors focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1.5px_var(--gba-gold)]"
    >
      {/* 1. Upper lineup band (~558×63px): 36px Pokémon sprites + light text status */}
      <div
        className="flex min-h-[63px] items-center justify-between gap-3 bg-[var(--gba-band-bg)] px-4 py-3 dark:bg-[color-mix(in_srgb,#2563EB_8%,#1E2026)]"
        style={{ clipPath: 'var(--gba-cut-sm)' }}
      >
        {hasMembersRow ? (
          <div
            data-testid={`kanban-members-${task.id}`}
            className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5"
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
                ? null
                : (memberIsLocal && memberSessionId && busySessionIds.has(memberSessionId)) || agent?.busy
                  ? 'busy'
                  : agent?.alive
                    ? 'idle'
                    : null;
              const memberHintReason = memberOffline
                ? `${memberName} 所属节点离线，暂无法打开终端`
                : `${memberName} 暂无活跃终端会话`;
              const memberTitle = `${memberName}${isPm ? ' (PM)' : ''} · ${
                canOpenTerminal
                  ? '点击打开终端'
                  : memberOffline
                    ? '节点离线，暂无法打开终端'
                    : '暂无活跃终端会话'
              }`;
              const spriteWrapClass = `relative inline-flex h-9 w-9 shrink-0 items-center justify-center transition-transform ${
                memberOffline ? 'opacity-75 saturate-[0.35]' : ''
              }`;
              const avatarEl = (
                <PokemonAvatar
                  taskId={member.agentId}
                  nodeId={member.agentNodeId}
                  sessionId={memberSessionId}
                  label={memberName}
                  spec={resolveTaskAgentDisplaySpec(agent, displayAvatarOptions)}
                  size="md"
                  boxClassName="h-9 w-9 bg-transparent"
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
                    className={`${spriteWrapClass} cursor-pointer hover:scale-105`}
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
                  data-session-inactive="true"
                  title={memberTitle}
                  onClick={(event) => {
                    event.stopPropagation();
                    showMemberHint(memberHintReason);
                  }}
                  className={`${spriteWrapClass} cursor-help opacity-85 hover:opacity-100`}
                >
                  {avatarEl}
                </span>
              );
            })}

            {activeMembers.length > MAX_CARD_MEMBER_AVATARS && (
              <span
                data-testid={`kanban-member-overflow-${task.id}`}
                title={`还有 ${activeMembers.length - MAX_CARD_MEMBER_AVATARS} 位项目成员`}
                className="font-pixel inline-flex h-7 min-w-7 shrink-0 items-center justify-center rounded-sm bg-[var(--surface-active)] px-1.5 text-[11px] tabular-nums text-muted-foreground"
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
                ? null
                : (assigneeIsLocal && assigneeSessionId && busySessionIds.has(assigneeSessionId)) || assigneeAgent.busy
                  ? 'busy'
                  : assigneeAgent.alive
                    ? 'idle'
                    : null;
              const assigneeHintReason = assigneeOffline
                ? `${assigneeAgent.name} 所属节点离线，暂无法打开终端`
                : `${assigneeAgent.name} 暂无活跃终端会话`;
              const assigneeTitle = `${assigneeAgent.name} · ${
                canOpenTerminal
                  ? '点击打开终端'
                  : assigneeOffline
                    ? '节点离线，暂无法打开终端'
                    : '暂无活跃终端会话'
              }`;
              const avatarEl = (
                <PokemonAvatar
                  taskId={assigneeAgent.id}
                  nodeId={assigneeAgent.nodeId}
                  sessionId={assigneeSessionId}
                  label={assigneeAgent.name}
                  spec={resolveTaskAgentDisplaySpec(assigneeAgent, displayAvatarOptions)}
                  size="md"
                  boxClassName="h-9 w-9 bg-transparent"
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
                    className={`relative inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center transition-transform hover:scale-105 ${
                      assigneeOffline ? 'opacity-75 saturate-[0.35]' : ''
                    }`}
                  >
                    {avatarEl}
                  </button>
                );
              }

              return (
                <span
                  data-testid={`kanban-assignee-badge-${task.id}`}
                  data-session-inactive="true"
                  title={assigneeTitle}
                  onClick={(event) => {
                    event.stopPropagation();
                    showMemberHint(assigneeHintReason);
                  }}
                  className={`relative inline-flex h-9 w-9 shrink-0 cursor-help items-center justify-center opacity-85 hover:opacity-100 ${
                    assigneeOffline ? 'opacity-75 saturate-[0.35]' : ''
                  }`}
                >
                  {avatarEl}
                </span>
              );
            })()}
          </div>
        ) : (
          <span />
        )}

        <div className="flex shrink-0 items-center gap-2">
          {isNodeOffline && (
            <span
              data-testid={`kanban-card-offline-badge-${task.id}`}
              className="rounded-sm bg-[var(--surface-active)] px-1.5 py-0.5 text-[11px] font-medium leading-none text-muted-foreground"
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
              <PixelBusyMatrix className="h-3 w-3" />
            </span>
          )}
          <span
            data-testid={`kanban-card-status-${task.id}`}
            className={`inline-flex shrink-0 items-center text-[13px] font-medium leading-none ${statusMeta.textClass}`}
          >
            <span>{statusMeta.title}</span>
          </span>
        </div>
      </div>

      {/* 2. Bottom row: project title + right-aligned pixel progress counter */}
      <div className="flex items-center justify-between gap-4 pt-4">
        <h3
          title={task.id}
          className="line-clamp-2 min-w-0 flex-1 text-[15px] font-semibold leading-snug text-foreground"
        >
          {task.title}
        </h3>
        {subtasks.length > 0 && (
          <span
            data-testid={`kanban-subtask-progress-${task.id}`}
            className={`font-pixel inline-flex shrink-0 items-center text-[13px] tabular-nums ${
              isSelected
                ? 'text-[var(--gba-gold-text)]'
                : 'text-foreground/85'
            }`}
          >
            {doneSubtasks}/{subtasks.length}
          </span>
        )}
      </div>

      {/* UX-06: Non-intrusive inline feedback when clicking a member avatar without an active session */}
      {memberHintText && (
        <div
          role="status"
          data-testid={`kanban-member-hint-${task.id}`}
          onClick={(event) => event.stopPropagation()}
          className="mt-2 rounded-[2px] bg-[var(--surface-bubble)] px-2.5 py-1 text-[11.5px] text-muted-foreground"
        >
          {memberHintText}
        </div>
      )}

      {/* UX-15: Search-matched subtask rows shown beneath parent card; clicking jumps straight to Progress row */}
      {matchedSubtasks.length > 0 && (
        <div
          data-testid={`kanban-matched-subtasks-${task.id}`}
          onClick={(event) => event.stopPropagation()}
          className="mt-2.5 space-y-1 border-t border-[var(--surface-hairline)] pt-2"
        >
          {matchedSubtasks.slice(0, 3).map((child) => {
            const childStatus = normalizeBoardTaskStatus(child.status);
            return (
              <button
                key={child.id}
                type="button"
                data-testid={`kanban-matched-subtask-${child.id}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onMatchedSubtaskClick?.(task.id, taskNodeId, child.id);
                }}
                className="flex w-full items-center justify-between gap-2 rounded-[2px] px-1.5 py-1 text-left text-[12px] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
              >
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <span className="shrink-0 text-[10.5px] opacity-75">↳</span>
                  <span className={`truncate ${childStatus === 'done' ? 'line-through opacity-75' : 'text-foreground/90'}`}>
                    {child.title}
                  </span>
                </span>
                <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-65" />
              </button>
            );
          })}
          {matchedSubtasks.length > 3 && (
            <div className="px-1.5 text-[11px] text-muted-foreground">
              还有 {matchedSubtasks.length - 3} 项匹配子任务
            </div>
          )}
        </div>
      )}
    </article>
  );
}

export type KanbanBoardProps = {
  /** When embedded inside the unified Workbench page, drops independent scroll container and top filter bar. */
  embedded?: boolean;
  /** When embedded inside a tabbed Workbench host that hoists the action button, hides the embedded section header. */
  hideEmbeddedHeader?: boolean;
  /** External search query controlled by the unified Workbench topbar. */
  externalSearchQuery?: string;
  /** External node filter list controlled by the unified Workbench topbar (empty = current/all). */
  externalSelectedNodeIds?: string[];
  /** True when the hosting Workbench Dockview panel is hidden (e.g. navigated to Files/Chat); hides full-page detail drawer while preserving context. */
  hostHidden?: boolean;
};

/** Compact flat project capsule grid with full-page TaskDetailDrawer and collapsible archived section. */
export default function KanbanBoard({
  embedded = false,
  hideEmbeddedHeader = false,
  externalSearchQuery,
  externalSelectedNodeIds,
  hostHidden = false,
}: KanbanBoardProps = {}) {
  const {
    tasks,
    activeNodeId = '',
    getNodeSnapshot,
    availableRepos,
    workbenchRoot,
    isLegacyWorkbench = true,
    setSelectedTaskId,
    setFocusedTask,
    openRepoByName,
    repoGitSummaries,
    isLoading,
    isLoadingArchived,
    includeArchived,
    error,
    refreshTasks,
    loadArchivedTasks,
    createTask,
    openFolder,
    updateTask,
    updateTaskStatus,
    deleteTask,
    workspaceActions,
  } = useTasks();
  const groupChat = useGroupChatOptional();
  const { selfPeerId, nodes, mirroredNodes = [], activeNodeId: nodesActiveId, setActiveNodeId } = useNodes();
  const busySessionIds = useBusySessionIdSet();
  const megaVariantMap = useMegaVariantMap();
  const shinyVariantMap = useShinyVariantMap();
  const providerProbesVersion = useProviderProbesVersion();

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
  const [drawerTarget, setDrawerTarget] = useState<DrawerTargetState | null>(null);
  const progressStateByProjectKeyRef = useRef<Map<string, ProjectProgressViewState>>(new Map());
  const [modalState, setModalState] = useState<{
    mode: 'create' | 'edit';
    defaultStatus: BoardTaskStatus;
    task?: ExtendedWorkbenchTask;
    defaultParentId?: string | null;
    nodeId?: string;
  } | null>(null);
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const [guideDismissed, setGuideDismissed] = useState<boolean>(() => readFirstRunGuideDismissed());
  const [openFolderNotice, setOpenFolderNotice] = useState<string | null>(null);
  const [optimisticStatuses, setOptimisticStatuses] = useState<Record<string, BoardTaskStatus>>({});
  const [availableAgents, setAvailableAgents] = useState<TaskAgentRecord[]>([]);
  const [pendingConfirmAction, setPendingConfirmAction] = useState<ProjectPendingConfirmAction | null>(null);
  const contextMenu = useContextMenu<ProjectContextTarget>();

  const rootRef = useRef<HTMLDivElement | null>(null);
  const [toolbarPortalTarget, setToolbarPortalTarget] = useState<HTMLElement | null>(null);
  const [isActiveWorkbenchTab, setIsActiveWorkbenchTab] = useState(true);
  const archivedSectionRef = useRef<HTMLDivElement | null>(null);
  const externalReturnToRef = useRef<unknown>(null);
  const openedViaExternalNavRef = useRef(false);
  const [externalReturnPanel, setExternalReturnPanel] = useState<string | null>(null);

  useLayoutEffect(() => {
    if (!embedded || hideEmbeddedHeader || typeof document === 'undefined') {
      setToolbarPortalTarget(null);
      return undefined;
    }
    const syncPortalState = () => {
      const slot = document.getElementById('friday-workbench-toolbar-actions');
      setToolbarPortalTarget((prev) => (prev === slot ? prev : slot));
      const sectionEl = rootRef.current?.closest('[data-testid="workbench-projects-board-section"]');
      const nextActive = !sectionEl || sectionEl.getAttribute('data-active') !== 'false';
      setIsActiveWorkbenchTab((prev) => (prev === nextActive ? prev : nextActive));
    };
    syncPortalState();
    const sectionEl = rootRef.current?.closest('[data-testid="workbench-projects-board-section"]');
    let sectionObserver: MutationObserver | null = null;
    if (sectionEl) {
      sectionObserver = new MutationObserver(syncPortalState);
      sectionObserver.observe(sectionEl, {
        attributes: true,
        attributeFilter: ['data-active'],
      });
    }
    const rafId = typeof window !== 'undefined' && !document.getElementById('friday-workbench-toolbar-actions')
      ? window.requestAnimationFrame(syncPortalState)
      : null;
    return () => {
      sectionObserver?.disconnect();
      if (rafId !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [embedded, hideEmbeddedHeader]);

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

  // Open full-page Project Summary when triggered from chat, TeamBoard, or AgentDetailDrawer via `friday:open-workbench-detail`.
  useEffect(() => {
    const handleOpenDetail = (event: Event) => {
      const detail = (
        event as CustomEvent<{ kind?: string; id?: string; nodeId?: string; returnTo?: unknown }>
      ).detail;
      if (detail?.kind !== 'project' || !detail.id) return;
      const targetNode = normalizePeerId(detail.nodeId ?? selectedNodeId, selfPeerId);
      const hasExternalReturn = Boolean(detail.returnTo);
      openedViaExternalNavRef.current = hasExternalReturn;
      externalReturnToRef.current = detail.returnTo ?? null;
      const returnPanel =
        detail.returnTo && typeof detail.returnTo === 'object' && 'panel' in detail.returnTo
          ? (detail.returnTo as { panel?: unknown }).panel
          : null;
      setExternalReturnPanel(typeof returnPanel === 'string' ? returnPanel : null);
      setDrawerTarget({ taskId: detail.id, nodeId: targetNode });
      // If the jumped-to project is archived and archived tasks aren't loaded yet, fetch them so drawer resolves cleanly.
      if (!includeArchived && typeof loadArchivedTasks === 'function') {
        const key = makeScopedTaskKey(targetNode, detail.id);
        const alreadyKnown = tasks.some(
          (item) => makeScopedTaskKey(readTaskNodeId(asExtendedTask(item), selectedNodeId), item.id) === key,
        );
        if (!alreadyKnown) {
          void loadArchivedTasks(targetNode);
        }
      }
    };
    window.addEventListener('friday:open-workbench-detail', handleOpenDetail);
    return () => window.removeEventListener('friday:open-workbench-detail', handleOpenDetail);
  }, [includeArchived, loadArchivedTasks, selectedNodeId, selfPeerId, tasks]);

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
        isCoordinator: boolean;
        nodeId: string;
        nodeName?: string;
        provider?: string | null;
        model?: string | null;
        reasoningEffort?: string | null;
        status?: string | null;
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
        isCoordinator: agent.isCoordinator,
        nodeId: agentNode,
        nodeName: agent.nodeName,
        provider: agent.provider,
        model: agent.model,
        reasoningEffort: agent.reasoningEffort,
        status: agent.status,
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
          isCoordinator: member.agent?.isCoordinator ?? false,
          nodeId: memberNode,
          provider: member.agent?.provider,
          model: member.agent?.model,
          reasoningEffort: member.agent?.reasoningEffort,
          status: member.agent?.status,
          sessionId: member.agent?.sessionId ?? null,
          avatarPokemonId: member.agent?.avatarPokemonId ?? null,
        });
      }
    }
    const sorted = [...map.values()].sort(compareGroupedAgents);
    const avatarOptions: { megaVariantMap: MegaVariantMap; shinyVariantMap: ShinyVariantMap; selfPeerId: string } = {
      megaVariantMap,
      shinyVariantMap,
      selfPeerId,
    };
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
            spec={resolveTaskAgentDisplaySpec(entry, avatarOptions)}
            size="xs"
            boxClassName="h-4 w-4"
          />
        ),
        group: formatAgentNodeGroup(
          entry.nodeId,
          entry.nodeName,
          nodes.find((node) => node.id === entry.nodeId)?.platform,
        ),
        badge: entry.isCoordinator ? '总控' : undefined,
      })),
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [availableAgents, extendedTasks, megaVariantMap, nodes, providerProbesVersion, selfPeerId, shinyVariantMap]);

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

  const drawerTask = useMemo(() => {
    if (!drawerTarget) return null;
    const targetKey = makeScopedTaskKey(drawerTarget.nodeId, drawerTarget.taskId);
    const direct = taskByKey.get(targetKey);
    if (direct) return direct;
    // Fallback to owning node snapshot when jumping across nodes from TeamBoard / AgentDetailDrawer before node filter switches.
    const snapTasks = typeof getNodeSnapshot === 'function' ? (getNodeSnapshot(drawerTarget.nodeId)?.tasks ?? []) : [];
    const fromSnap = snapTasks.find((item) => item.id === drawerTarget.taskId);
    if (fromSnap) {
      return { ...asExtendedTask(fromSnap), nodeId: drawerTarget.nodeId };
    }
    return null;
  }, [drawerTarget, getNodeSnapshot, taskByKey]);
  const drawerTaskNodeId = drawerTask
    ? readTaskNodeId(drawerTask, drawerTarget?.nodeId ?? selectedNodeId)
    : (drawerTarget?.nodeId ?? selectedNodeId);
  const drawerSnapshot = typeof getNodeSnapshot === 'function' ? getNodeSnapshot(drawerTaskNodeId) : null;
  const resolveDrawerNodeTask = useCallback(
    (taskId: string): ExtendedWorkbenchTask | null => {
      const direct = taskByKey.get(makeScopedTaskKey(drawerTaskNodeId, taskId));
      if (direct) return direct;
      const snapTasks = drawerSnapshot?.tasks ?? [];
      const fromSnap = snapTasks.find((item) => item.id === taskId);
      return fromSnap ? { ...asExtendedTask(fromSnap), nodeId: drawerTaskNodeId } : null;
    },
    [drawerSnapshot?.tasks, drawerTaskNodeId, taskByKey],
  );
  const drawerParentTask = drawerTask?.parentId ? resolveDrawerNodeTask(drawerTask.parentId) : null;
  const drawerSubtasks = useMemo(() => {
    if (!drawerTask) return [];
    const direct = childrenByParentKey.get(makeScopedTaskKey(drawerTaskNodeId, drawerTask.id));
    if (direct) return direct;
    const snapTasks = drawerSnapshot?.tasks ?? [];
    return snapTasks
      .map((item) => ({ ...asExtendedTask(item), nodeId: drawerTaskNodeId }))
      .filter((item) => item.parentId === drawerTask.id);
  }, [childrenByParentKey, drawerSnapshot?.tasks, drawerTask, drawerTaskNodeId]);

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
        requestRevealWorkspaceDirectory({
          name: task.title,
          path: task.taskDir,
          nodeId: normalizePeerId(nodeId, selfPeerId),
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
  }, [contextMenu.state, getNodeSnapshot, groupChat, nodes, selfPeerId, workspaceActions]);

  const hasFilterActive = effectiveQuery.trim().length > 0 || (!embedded && memberFilter !== 'all');

  const createModalNodeLabel = useMemo(() => {
    const matched = orderedPairedNodes.find((n) => n.id === createModalNodeId);
    if (matched) return matched.displayName?.trim() || matched.name?.trim() || matched.id;
    return createModalNodeId;
  }, [createModalNodeId, orderedPairedNodes]);

  const handleOpenFolderConfirm = useCallback(
    async ({ folderPath, title }: { folderPath: string; title?: string }) => {
      const payload = { folderPath, ...(title ? { title } : {}) };
      const result = typeof openFolder === 'function'
        ? await openFolder(payload, createModalNodeId)
        : await readApiJson<{ ok: boolean; created: boolean; task: WorkbenchTask }>(
            await api.tasks.openFolder(payload, createModalNodeId),
          );
      if (result?.task?.id) {
        const taskNode = normalizePeerId(result.task.nodeId ?? createModalNodeId, selfPeerId);
        if (typeof setFocusedTask === 'function') {
          setFocusedTask(result.task.id, taskNode);
        } else {
          setSelectedTaskId(result.task.id);
        }
        setDrawerTarget({ taskId: result.task.id, nodeId: taskNode });
        if (result.created === false) {
          setOpenFolderNotice(`该文件夹已有对应项目「${result.task.title}」，已为你打开`);
        } else {
          setOpenFolderNotice(null);
        }
      }
    },
    [createModalNodeId, openFolder, selfPeerId, setFocusedTask, setSelectedTaskId],
  );

  const showFirstRunGuide =
    !guideDismissed
    && !isLoading
    && !hasFilterActive
    && activeProjects.length === 0
    && (isLegacyWorkbench === false || archivedBoardTasks.length === 0);

  const projectActionButtons = (
    <div className="inline-flex items-center gap-2">
      <button
        type="button"
        data-testid="kanban-open-folder-btn"
        disabled={isCreateTargetOffline}
        title={isCreateTargetOffline ? '当前机器离线，仅支持只读浏览' : '打开任意本地文件夹作为项目开工'}
        onClick={() => {
          setDrawerTarget(null);
          setOpenFolderNotice(null);
          setFolderPickerOpen(true);
        }}
        className="friday-gba-btn-primary inline-flex h-10 items-center justify-center gap-1.5 px-4 text-[14px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
      >
        <FolderOpen className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>打开文件夹</span>
      </button>
      <button
        type="button"
        data-testid="kanban-create-empty-project-btn"
        disabled={isCreateTargetOffline}
        title={isCreateTargetOffline ? '当前机器离线，仅支持只读浏览' : '不绑定文件夹，新建空白项目'}
        onClick={() => {
          setDrawerTarget(null);
          setOpenFolderNotice(null);
          setModalState({ mode: 'create', defaultStatus: 'todo', nodeId: createModalNodeId });
        }}
        className="friday-gba-btn-secondary inline-flex h-10 items-center justify-center gap-1.5 px-3.5 text-[13.5px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
      >
        <PixelPlusIcon className="h-3.5 w-3.5" />
        <span>创建空项目</span>
      </button>
    </div>
  );

  const gridAndArchivedContent = (
    <div className="mx-auto w-full max-w-[1240px] pt-4">
      {showFirstRunGuide && (
        <FirstRunGuideCard
          nodeId={createModalNodeId}
          selfPeerId={selfPeerId}
          disabled={isCreateTargetOffline}
          onOpenFolder={() => {
            setDrawerTarget(null);
            setOpenFolderNotice(null);
            setFolderPickerOpen(true);
          }}
          onCreateEmptyProject={() => {
            setDrawerTarget(null);
            setOpenFolderNotice(null);
            setModalState({ mode: 'create', defaultStatus: 'todo', nodeId: createModalNodeId });
          }}
          onOpenGroupChat={groupChat ? () => groupChat.openGroupChat?.() : undefined}
          onDismiss={() => setGuideDismissed(true)}
        />
      )}

      {openFolderNotice && (
        <div
          role="status"
          data-testid="kanban-open-folder-notice"
          className="mb-3 flex items-center justify-between gap-2 rounded-sm bg-[color-mix(in_srgb,var(--gba-blue)_12%,transparent)] px-3.5 py-2 text-xs text-foreground"
        >
          <span>{openFolderNotice}</span>
          <button
            type="button"
            onClick={() => setOpenFolderNotice(null)}
            className="shrink-0 text-[11px] text-muted-foreground hover:text-foreground"
          >
            知道了
          </button>
        </div>
      )}

      {/* Section Header: 未归档项目 N (UX-14) */}
      <div
        data-testid="kanban-embedded-header"
        className="mb-3 flex min-h-[36px] items-center justify-between gap-2"
      >
        <div className="flex items-baseline gap-2.5">
          <h2 className="text-[18px] font-semibold leading-9 tracking-tight text-foreground">
            未归档项目
          </h2>
          <span className="text-[13px] font-normal tabular-nums text-muted-foreground">
            <span data-testid="kanban-embedded-count">{filteredCards.length}</span>
          </span>
        </div>
        {embedded && !hideEmbeddedHeader && !toolbarPortalTarget && projectActionButtons}
      </div>

      {isLoading && extendedTasks.length === 0 ? (
        <div className="grid min-h-[120px] place-items-center text-xs text-muted-foreground">加载中…</div>
      ) : filteredCards.length === 0 ? (
        <div className="friday-gba-card flex min-h-[112px] flex-col items-center justify-center gap-2.5 px-4 py-7 text-center text-sm text-muted-foreground/75">
          <span>{hasFilterActive ? '没有符合筛选条件的项目' : '暂无活跃项目'}</span>
          {!hasFilterActive && !showFirstRunGuide && !isCreateTargetOffline && (
            <button
              type="button"
              data-testid="kanban-empty-open-folder-btn"
              onClick={() => {
                setDrawerTarget(null);
                setOpenFolderNotice(null);
                setFolderPickerOpen(true);
              }}
              className="friday-gba-btn-primary inline-flex h-8 items-center gap-1.5 px-3.5 text-xs font-medium"
            >
              <FolderOpen className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>打开文件夹</span>
            </button>
          )}
        </div>
      ) : (
        <div
          data-testid="kanban-project-grid"
          className="grid grid-cols-1 gap-4 lg:grid-cols-2"
        >
          {filteredCards.map((card) => {
            const cardNodeId = readTaskNodeId(card, selectedNodeId);
            const cardSubtasks = childrenByParentKey.get(makeScopedTaskKey(cardNodeId, card.id)) ?? [];
            const trimmedSearch = effectiveQuery.trim();
            const matchedSubtasks = trimmedSearch
              ? cardSubtasks.filter((child) =>
                  matchesAnyFuzzyField([child.title, child.id, child.description, ...child.repos], trimmedSearch),
                )
              : [];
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
                matchedSubtasks={matchedSubtasks}
                lookupAgent={lookupAgent}
                taskNodeId={cardNodeId}
                isNodeOffline={offlineNodeIdSet.has(cardNodeId)}
                busySessionIds={busySessionIds}
                isSelected={isDrawerSelected}
                workspaceActions={workspaceActions}
                onCardClick={(taskId, nodeId) => {
                  openedViaExternalNavRef.current = false;
                  externalReturnToRef.current = null;
                  setExternalReturnPanel(null);
                  if (typeof setFocusedTask === 'function') {
                    setFocusedTask(taskId, nodeId);
                  } else {
                    setSelectedTaskId(taskId);
                  }
                  setDrawerTarget({ taskId, nodeId });
                }}
                onMatchedSubtaskClick={(projectId, nodeId, subtaskId) => {
                  openedViaExternalNavRef.current = false;
                  externalReturnToRef.current = null;
                  setExternalReturnPanel(null);
                  const projectKey = makeScopedTaskKey(nodeId, projectId);
                  const existing = progressStateByProjectKeyRef.current.get(projectKey);
                  if (existing?.onlyIncomplete) {
                    progressStateByProjectKeyRef.current.set(projectKey, {
                      ...existing,
                      onlyIncomplete: false,
                    });
                  }
                  if (typeof setFocusedTask === 'function') {
                    setFocusedTask(projectId, nodeId);
                  } else {
                    setSelectedTaskId(projectId);
                  }
                  setDrawerTarget({
                    taskId: projectId,
                    nodeId,
                    initialTab: 'progress',
                    focusSubtaskId: subtaskId,
                  });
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

      {/* Collapsible Archived Drawer (`已归档 N 项` with right-aligned chevron) */}
      {(archivedBoardTasks.length > 0 || (!includeArchived && typeof loadArchivedTasks === 'function')) && (
        <div ref={archivedSectionRef} className="mt-6">
          <button
            type="button"
            data-testid="kanban-archived-toggle"
            aria-expanded={archivedExpanded}
            onClick={handleToggleArchivedDrawer}
            className="flex min-h-[44px] w-full items-center justify-between gap-2 px-0.5 text-left transition-colors hover:bg-[var(--surface-hover)]"
          >
            <span className="inline-flex items-baseline gap-2.5">
              <span className="text-[18px] font-semibold leading-9 text-foreground">已归档</span>
              {archivedBoardTasks.length > 0 && (
                <span className="text-[13px] font-normal tabular-nums text-muted-foreground">
                  {archivedBoardTasks.length} 项
                </span>
              )}
              {isLoadingArchived && <PixelBusyMatrix className="h-3 w-3" />}
            </span>
            {archivedExpanded ? (
              <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
            )}
          </button>

          {archivedExpanded && (
            <div data-testid="kanban-archived-section" className="mt-3">
              {isLoadingArchived && archivedBoardTasks.length === 0 ? (
                <div className="friday-gba-card px-3 py-5 text-center text-xs text-muted-foreground">
                  正在加载已归档项目…
                </div>
              ) : archivedBoardTasks.length === 0 ? (
                <div className="friday-gba-card px-3 py-5 text-center text-xs text-muted-foreground/80">
                  暂无已归档项目
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                  {archivedBoardTasks.map((task) => {
                    const archivedNodeId = readTaskNodeId(task, selectedNodeId);
                    return (
                      <article
                        key={`${archivedNodeId}:${task.id}`}
                        data-testid={`kanban-archived-card-${task.id}`}
                        tabIndex={0}
                        onClick={() => {
                          if (typeof setFocusedTask === 'function') {
                            setFocusedTask(task.id, archivedNodeId);
                          } else {
                            setSelectedTaskId(task.id);
                          }
                          setDrawerTarget({ taskId: task.id, nodeId: archivedNodeId });
                        }}
                        onKeyDown={(event) => {
                          if (event.target !== event.currentTarget) return;
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            if (typeof setFocusedTask === 'function') {
                              setFocusedTask(task.id, archivedNodeId);
                            } else {
                              setSelectedTaskId(task.id);
                            }
                            setDrawerTarget({ taskId: task.id, nodeId: archivedNodeId });
                          }
                        }}
                        onContextMenu={(event) =>
                          contextMenu.open(event, {
                            task: task as unknown as WorkbenchTask,
                            nodeId: archivedNodeId,
                            isArchived: true,
                          })
                        }
                        className="friday-gba-card group flex min-h-[56px] cursor-pointer items-center justify-between gap-2 px-5 py-3.5 opacity-80 transition-all hover:opacity-100 focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1.5px_var(--gba-gold)]"
                      >
                        <h3 className="min-w-0 flex-1 truncate text-[14.5px] font-semibold text-foreground/85" title={task.title}>
                          {task.title}
                        </h3>
                        <div
                          className="flex shrink-0 items-center gap-1.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100"
                          onClick={(event) => event.stopPropagation()}
                        >
                          <button
                            type="button"
                            disabled={offlineNodeIdSet.has(archivedNodeId)}
                            title={offlineNodeIdSet.has(archivedNodeId) ? '离线只读' : '取消归档'}
                            aria-label={`取消归档「${task.title}」`}
                            onClick={() => void applyStatusChange(task.id, 'in_progress', archivedNodeId)}
                            className="friday-gba-btn-secondary inline-flex h-7 items-center gap-1 px-2.5 text-[12px] font-medium disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <ArchiveRestore className="h-3.5 w-3.5" />
                            <span>恢复</span>
                          </button>
                          <button
                            type="button"
                            disabled={offlineNodeIdSet.has(archivedNodeId)}
                            title={offlineNodeIdSet.has(archivedNodeId) ? '离线只读' : '删除项目'}
                            aria-label={`删除已归档任务「${task.title}」`}
                            onClick={() =>
                              setPendingConfirmAction({
                                kind: 'delete',
                                task: task as unknown as WorkbenchTask,
                                nodeId: archivedNodeId,
                              })
                            }
                            className="rounded-sm p-1.5 text-muted-foreground hover:bg-destructive/15 hover:text-destructive disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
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
  );

  return (
    <div
      ref={rootRef}
      data-testid="kanban-board"
      data-embedded={embedded ? 'true' : 'false'}
      className={
        embedded
          ? 'flex w-full flex-col text-foreground'
          : 'flex h-full w-full flex-col overflow-hidden bg-[var(--surface-chat)] text-foreground'
      }
    >
      {embedded ? (
        !hideEmbeddedHeader && toolbarPortalTarget && isActiveWorkbenchTab
          ? createPortal(projectActionButtons, toolbarPortalTarget)
          : null
      ) : (
        <div className="flex min-h-[66px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-[26px] py-2">
          <div className="flex flex-wrap items-center gap-2">
            <NodePillSwitcher
              selectedNodeId={selectedNodeId}
              onSelectNode={setActiveNodeId}
              ariaLabel="切换项目节点"
              containerTestId="kanban-node-switcher"
              testIdPrefix="kanban-node-tab"
            />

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
              <span className="inline-flex items-center gap-1.5 rounded-sm bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                <PixelBusyMatrix className="h-2.5 w-2.5" />
                <span className="tabular-nums">{activeAgentCount}</span>
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <PixelSearchIcon className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/65" />
              <input
                type="text"
                value={queryText}
                onChange={(event) => setQueryText(event.target.value)}
                placeholder="搜索项目…"
                className="friday-gba-input h-10 w-52 pl-9 pr-3 text-[14px] sm:w-[244px]"
              />
            </div>

            {projectActionButtons}
          </div>
        </div>
      )}

      {error && (
        <div role="alert" className="mx-auto mb-3 w-full max-w-[1240px] shrink-0 rounded-sm bg-destructive/10 px-4 py-1.5 text-xs text-destructive">
          {error}
        </div>
      )}

      {embedded ? (
        <div data-testid="kanban-canvas">{gridAndArchivedContent}</div>
      ) : (
        <div data-testid="kanban-canvas" className="min-h-0 flex-1 overflow-y-auto bg-[var(--surface-chat)] px-6 py-6">
          {gridAndArchivedContent}
        </div>
      )}

      {/* Right-Side Ticket / Project Detail Drawer */}
      {drawerTask && (() => {
        const drawerProjectKey = makeScopedTaskKey(drawerTaskNodeId, drawerTask.id);
        const returnParentTarget = drawerTask.parentId
          ? (drawerTarget?.parentReturnProject ?? {
              taskId: drawerParentTask?.id ?? drawerTask.parentId,
              nodeId: drawerTaskNodeId,
              focusSubtaskId: drawerTask.id,
            })
          : null;
        return (
          <TaskDetailDrawer
            key={`${drawerTaskNodeId}:${drawerTask.id}`}
            task={drawerTask}
            hidden={hostHidden}
            parentTask={drawerParentTask}
            subtasks={drawerSubtasks}
            availableAgents={availableAgents}
            availableRepos={drawerSnapshot?.availableRepos ?? availableRepos}
            workbenchRoot={drawerSnapshot?.workbenchRoot ?? workbenchRoot}
            activeNodeId={drawerTaskNodeId}
            repoGitSummaries={drawerSnapshot?.repoGitSummaries ?? repoGitSummaries}
            busySessionIds={busySessionIds}
            workspaceActions={workspaceActions}
            initialTab={drawerTarget?.initialTab ?? 'overview'}
            savedProgressState={
              !drawerTask.parentId
                ? (progressStateByProjectKeyRef.current.get(drawerProjectKey) ?? null)
                : null
            }
            onProgressStateChange={
              !drawerTask.parentId
                ? (nextState) => {
                    progressStateByProjectKeyRef.current.set(drawerProjectKey, nextState);
                  }
                : undefined
            }
            focusedSubtaskId={!drawerTask.parentId ? (drawerTarget?.focusSubtaskId ?? null) : null}
            backLabel={externalReturnPanel === 'chat' ? '返回群聊' : undefined}
            onFocusedSubtaskHandled={() => {
              setDrawerTarget((prev) =>
                prev && prev.focusSubtaskId ? { ...prev, focusSubtaskId: null } : prev,
              );
            }}
            onReturnToParent={
              returnParentTarget
                ? () => {
                    if (typeof setFocusedTask === 'function') {
                      setFocusedTask(returnParentTarget.taskId, returnParentTarget.nodeId);
                    } else {
                      setSelectedTaskId(returnParentTarget.taskId);
                    }
                    setDrawerTarget({
                      taskId: returnParentTarget.taskId,
                      nodeId: returnParentTarget.nodeId,
                      initialTab: 'progress',
                      focusSubtaskId: returnParentTarget.focusSubtaskId,
                      parentReturnProject: null,
                    });
                  }
                : undefined
            }
            onClose={() => {
              if (!drawerTask.parentId) {
                progressStateByProjectKeyRef.current.delete(drawerProjectKey);
              }
              setDrawerTarget(null);
              const wasExternal = openedViaExternalNavRef.current;
              const returnTo = externalReturnToRef.current;
              openedViaExternalNavRef.current = false;
              externalReturnToRef.current = null;
              setExternalReturnPanel(null);
              if (wasExternal && returnTo) {
                window.dispatchEvent(
                  new CustomEvent('friday:workbench-detail-return', {
                    detail: { returnTo },
                  }),
                );
              }
            }}
            onSelectTask={(nextId) => {
              if (typeof setFocusedTask === 'function') {
                setFocusedTask(nextId, drawerTaskNodeId);
              } else {
                setSelectedTaskId(nextId);
              }
              const nextTask = resolveDrawerNodeTask(nextId);
              if (!drawerTask.parentId && nextTask?.parentId === drawerTask.id) {
                setDrawerTarget({
                  taskId: nextId,
                  nodeId: drawerTaskNodeId,
                  parentReturnProject: {
                    taskId: drawerTask.id,
                    nodeId: drawerTaskNodeId,
                    focusSubtaskId: nextId,
                  },
                });
              } else if (drawerTask.parentId && nextId === drawerTask.parentId) {
                setDrawerTarget({
                  taskId: nextId,
                  nodeId: drawerTaskNodeId,
                  initialTab: 'progress',
                  focusSubtaskId: drawerTask.id,
                  parentReturnProject: null,
                });
              } else {
                setDrawerTarget({ taskId: nextId, nodeId: drawerTaskNodeId });
              }
            }}
            onOpenRepoByName={(repo) => {
              openedViaExternalNavRef.current = false;
              externalReturnToRef.current = null;
              setExternalReturnPanel(null);
              openRepoByName(repo, drawerTaskNodeId);
            }}
            onOpenDirectory={(target) => {
              openedViaExternalNavRef.current = false;
              externalReturnToRef.current = null;
              setExternalReturnPanel(null);
              requestRevealWorkspaceDirectory({
                name: target.name,
                path: target.path,
                nodeId: target.nodeId ?? drawerTaskNodeId,
              });
            }}
            onUpdateTask={(taskId, patch) => updateTask(taskId, patch, drawerTaskNodeId)}
            onUpdateTaskStatus={(taskId, status) => applyStatusChange(taskId, status, drawerTaskNodeId)}
            onCreateSubtask={(input) => createTask(input, drawerTaskNodeId)}
            onRefreshTasks={() => refreshTasks(drawerTaskNodeId)}
          />
        );
      })()}

      {folderPickerOpen && (
        <FolderPickerModal
          mode="open-project"
          nodeId={createModalNodeId}
          nodeLabel={orderedPairedNodes.length > 1 ? createModalNodeLabel : undefined}
          selfPeerId={selfPeerId}
          onClose={() => setFolderPickerOpen(false)}
          onConfirm={handleOpenFolderConfirm}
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
