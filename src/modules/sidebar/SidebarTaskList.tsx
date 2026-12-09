import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Archive,
  ArchiveRestore,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Inbox,
  Link2,
  Loader2,
  MessageCircle,
  Pencil,
  RefreshCw,
  Trash2,
  UserPlus,
  WifiOff,
} from 'lucide-react';

import {
  AgentCreateModal,
  ProjectMembersPopover,
  useAgentsOptional,
} from '@/modules/agents';
import {
  PixelBusyMatrix,
  PokemonAvatar,
  resolveParticipantStatus,
  useGroupChatOptional,
  type ParticipantLiveStatus,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { api, readApiJson } from '@/shared/api';
import { useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';
import { TaskFormModal, useTasks } from '@/modules/tasks';
import {
  useActiveDockPanel,
  type ActiveDockPanelState,
} from '@/shared/hooks/useActiveDockPanel';
import { matchesAnyFuzzyField } from '@/shared/fuzzySearch';
import {
  COORDINATOR_TASK_ID,
  isRemoteNodeId,
  LOCAL_NODE_ID,
  normalizeNodeId,
} from '@/shared/nodeRouting';
import {
  LLMProviderLogo,
  PixelChatIcon,
  PixelCloseIcon,
  PixelKanbanIcon,
  PixelPlusIcon,
} from '@/shared/ui';
import { getSessionTitle } from '@/shared/utils';
import type {
  GroupChannelSummary,
  Project,
  ProjectSession,
  SessionWithProvider,
  WorkbenchTask,
  WorkbenchTaskStatus,
} from '@/shared/types';
import { getAllSessions } from '@/modules/sidebar/utils/sidebarProjectFormatting';

type SidebarTaskListProps = {
  projects: Project[];
  selectedSession: ProjectSession | null;
  activeDockPanel?: ActiveDockPanelState | null;
  searchFilter: string;
  onDeleteSession?: (sessionId: string, sessionTitle: string) => void;
  /** Optional action pinned to the right edge of the bottom Inbox footer bar (e.g. collapse sidebar). */
  footerRightAction?: ReactNode;
  /** When true, omits the redundant inner "任务 + 看板 + 新建" bar because the desktop drawer header owns it. */
  hideSectionHeader?: boolean;
  /** Incrementing nonce triggered by the desktop drawer header "+ 新建" button to open the create-task modal. */
  createTaskRequestNonce?: number;
};

const STATUS_LABEL: Record<WorkbenchTaskStatus, string> = {
  in_progress: '进行中',
  done: '已完成',
  archived: '已归档',
};

function normalizeTaskStatus(status: unknown): WorkbenchTaskStatus {
  if (status === 'done') return 'done';
  if (status === 'archived') return 'archived';
  return 'in_progress';
}

function inferRepoNameFromProject(project: Project, availableRepoNames: Set<string>): string | undefined {
  const fullPath = (project.fullPath || project.path || '').replace(/\\/g, '/').replace(/\/$/, '');
  const base = fullPath.split('/').pop() || '';
  if (availableRepoNames.has(base)) return base;
  return undefined;
}

function formatFridayPillLabel(raw: string): string {
  const stripped = raw
    .trim()
    .replace(/^星期五[\s\-_·:：]*/u, '')
    .trim();
  if (!stripped) return '默认';
  if (/^medium$/i.test(stripped)) return 'med';
  return stripped.length > 8 ? `${stripped.slice(0, 7)}…` : stripped;
}

/** Single-column task tree with sessions nested directly under each task, on-demand repo file triggers and an unbound Inbox. */
export default function SidebarTaskList({
  projects,
  selectedSession: _selectedSession,
  activeDockPanel: controlledActiveDockPanel,
  searchFilter,
  onDeleteSession,
  footerRightAction,
  hideSectionHeader = false,
  createTaskRequestNonce = 0,
}: SidebarTaskListProps) {
  const {
    activeNodeId,
    activeNode,
    setActiveNodeId,
    refreshNodes,
  } = useNodes();
  const groupChat = useGroupChatOptional();
  const agentsCtx = useAgentsOptional();
  const resolveSessionAvatarStatus = (
    taskId: string,
    nodeId: string,
    sessionId: string,
  ): ParticipantLiveStatus | null => {
    if (busySessionIds.has(sessionId)) return 'busy';
    if (!groupChat?.members) return null;
    return resolveParticipantStatus(
      {
        key: `session:${nodeId}:${taskId}:${sessionId}`,
        kind: 'session',
        nodeId,
        taskId,
        sessionId,
        label: '',
      },
      groupChat.members,
    );
  };
  const {
    tasks,
    localFridayTask,
    availableRepos,
    selectedTaskId,
    setSelectedTaskId,
    setFocusedTask,
    isLoading,
    isLoadingArchived,
    includeArchived,
    isActiveNodeOffline,
    error: tasksError,
    refreshTasks,
    loadArchivedTasks,
    createTask,
    updateTask,
    bindSession,
    workspaceActions,
  } = useTasks();
  const busySessionIds = useBusySessionIdSet();
  const isRemoteActiveNode = isRemoteNodeId(activeNodeId);
  const resolvedActiveDockPanel = useActiveDockPanel(controlledActiveDockPanel);

  const activeDockComponent = resolvedActiveDockPanel?.component ?? null;
  const activeTerminalSessionId =
    activeDockComponent === 'terminal' ? (resolvedActiveDockPanel?.sessionId ?? null) : null;
  const activeTerminalNodeId =
    activeDockComponent === 'terminal' ? normalizeNodeId(resolvedActiveDockPanel?.nodeId) : null;

  const isTerminalSessionActive = (sessionId: string, nodeId: string): boolean =>
    Boolean(
      activeTerminalSessionId
      && activeTerminalSessionId === sessionId
      && activeTerminalNodeId === normalizeNodeId(nodeId),
    );

  // Controls create/edit task modal opened from the sidebar (optionally prefilled with a parent task ID).
  const [modalState, setModalState] = useState<{
    mode: 'create' | 'edit';
    task?: WorkbenchTask;
    defaultParentId?: string | null;
  } | null>(null);
  // Tracks manual expansion of the bottom "已归档" section (collapsed by default).
  const [archivedSectionExpanded, setArchivedSectionExpanded] = useState(false);
  // Tracks the last selected task ID so actively switching to a done task (e.g. from Kanban) reveals "已归档",
  // while marking the currently selected task as done lets it tuck quietly into the collapsed archive.
  const [trackedSelectedId, setTrackedSelectedId] = useState<string | null>(selectedTaskId);
  // Toggles the compact corner popover for unbound sessions so they stay out of the main sidebar flow.
  const [inboxOpen, setInboxOpen] = useState(false);
  // Controls which project row currently has its ProjectMembersPopover open.
  const [membersPopoverTaskId, setMembersPopoverTaskId] = useState<string | null>(null);
  // Controls AgentCreateModal when triggered from a project's "+ 成员" -> "+ 新建人员" shortcut.
  const [createAgentTarget, setCreateAgentTarget] = useState<{
    projectId: string;
    projectNodeId?: string;
  } | null>(null);
  // Tracks which project row is currently opening/creating its dedicated project group chat.
  const [openingGroupChatTaskId, setOpeningGroupChatTaskId] = useState<string | null>(null);
  // Tracks tasks currently toggling in_progress <-> done to prevent duplicate rapid clicks.
  const [pendingStatusTaskIds, setPendingStatusTaskIds] = useState<Set<string>>(() => new Set());
  const pendingStatusTaskIdsRef = useRef(new Set<string>());
  const inboxContainerRef = useRef<HTMLDivElement>(null);
  const taskCardRefs = useRef(new Map<string, HTMLDivElement>());
  const prevCreateNonceRef = useRef(createTaskRequestNonce);

  useEffect(() => {
    if (createTaskRequestNonce > prevCreateNonceRef.current && !isActiveNodeOffline) {
      setModalState({ mode: 'create' });
    }
    prevCreateNonceRef.current = createTaskRequestNonce;
  }, [createTaskRequestNonce, isActiveNodeOffline]);

  const { topLevelTasks, childrenByParentId, effectiveParentById } = useMemo(() => {
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const topLevel: WorkbenchTask[] = [];
    const childrenMap = new Map<string, WorkbenchTask[]>();
    const parentMap = new Map<string, string>();

    for (const task of tasks) {
      const parentCandidate = task.parentId && task.id !== COORDINATOR_TASK_ID ? byId.get(task.parentId) : undefined;
      const validParent = parentCandidate
        && parentCandidate.id !== task.id
        && parentCandidate.id !== COORDINATOR_TASK_ID
        && !parentCandidate.parentId
        ? parentCandidate
        : undefined;

      if (validParent) {
        parentMap.set(task.id, validParent.id);
        const list = childrenMap.get(validParent.id);
        if (list) list.push(task);
        else childrenMap.set(validParent.id, [task]);
      } else {
        topLevel.push(task);
      }
    }

    return {
      topLevelTasks: topLevel,
      childrenByParentId: childrenMap,
      effectiveParentById: parentMap,
    };
  }, [tasks]);

  if (trackedSelectedId !== selectedTaskId) {
    setTrackedSelectedId(selectedTaskId);
    const newlySelected = tasks.find((task) => task.id === selectedTaskId);
    if (newlySelected && newlySelected.id !== COORDINATOR_TASK_ID) {
      const parentId = effectiveParentById.get(newlySelected.id);
      const parentTask = parentId ? tasks.find((task) => task.id === parentId) : undefined;
      if (parentTask) {
        if (normalizeTaskStatus(parentTask.status) !== 'in_progress') {
          setArchivedSectionExpanded(true);
        }
      } else if (normalizeTaskStatus(newlySelected.status) !== 'in_progress') {
        setArchivedSectionExpanded(true);
      }
    }
  }

  useEffect(() => {
    if (!selectedTaskId) return;
    taskCardRefs.current.get(selectedTaskId)?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [selectedTaskId, archivedSectionExpanded]);

  useEffect(() => {
    if (!inboxOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (!inboxContainerRef.current?.contains(event.target as Node)) {
        setInboxOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setInboxOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [inboxOpen]);

  const selectedTask = useMemo(
    () => tasks.find((task) => task.id === selectedTaskId) ?? tasks[0] ?? null,
    [selectedTaskId, tasks],
  );

  const availableRepoNames = useMemo(
    () => new Set(availableRepos.map((repo) => repo.name)),
    [availableRepos],
  );

  const normalizedQuery = searchFilter.trim();
  const hasSearchQuery = normalizedQuery.length > 0;

  const filteredTopLevelTasks = useMemo(() => {
    const matchesTask = (task: WorkbenchTask): boolean =>
      matchesAnyFuzzyField(
        [
          task.title,
          task.id,
          ...task.repos,
          ...task.sessions.map((s) => s.label || s.id),
        ],
        normalizedQuery,
      );

    if (!normalizedQuery) {
      return topLevelTasks;
    }

    const matchedTop: WorkbenchTask[] = [];
    for (const parent of topLevelTasks) {
      const children = childrenByParentId.get(parent.id) ?? [];
      if (matchesTask(parent) || children.some(matchesTask)) {
        matchedTop.push(parent);
      }
    }
    return matchedTop;
  }, [childrenByParentId, normalizedQuery, topLevelTasks]);

  const sessionTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projects) {
      for (const session of getAllSessions(project)) {
        const title = getSessionTitle(session).trim();
        if (title) map.set(session.id, title);
      }
    }
    return map;
  }, [projects]);

  const boundSessionKeys = useMemo(() => {
    const set = new Set<string>();
    for (const task of tasks) {
      for (const s of task.sessions) {
        set.add(`${s.provider}:${s.id}`);
        set.add(s.id);
      }
    }
    return set;
  }, [tasks]);

  const inboxSessions = useMemo(() => {
    const items: Array<{ project: Project; session: SessionWithProvider }> = [];
    for (const project of projects) {
      for (const session of getAllSessions(project)) {
        const provider = session.__provider;
        if (boundSessionKeys.has(`${provider}:${session.id}`) || boundSessionKeys.has(session.id)) {
          continue;
        }
        items.push({ project, session });
      }
    }
    items.sort((a, b) => {
      const aBusy = Number(busySessionIds.has(a.session.id));
      const bBusy = Number(busySessionIds.has(b.session.id));
      if (aBusy !== bBusy) return bBusy - aBusy;
      const ta = Date.parse(String(a.session.lastActivity || a.session.updated_at || a.session.created_at || 0)) || 0;
      const tb = Date.parse(String(b.session.lastActivity || b.session.updated_at || b.session.created_at || 0)) || 0;
      return tb - ta;
    });
    const q = searchFilter.trim();
    const filtered = q
      ? items.filter(({ project, session }) =>
          matchesAnyFuzzyField([getSessionTitle(session), project.displayName], q))
      : items;
    return filtered.slice(0, 20);
  }, [boundSessionKeys, busySessionIds, projects, searchFilter]);

  const pinnedFridayTask = useMemo(() => {
    const fromActiveTasks = tasks.find((task) => task.id === COORDINATOR_TASK_ID) ?? null;
    const candidate = fromActiveTasks ?? (!isRemoteActiveNode ? (localFridayTask ?? null) : null);
    if (!candidate) return null;
    if (!hasSearchQuery) return candidate;
    const matches = matchesAnyFuzzyField(
      [
        candidate.title,
        candidate.id,
        ...candidate.repos,
        ...candidate.sessions.map((s) => s.label || s.id),
      ],
      normalizedQuery,
    );
    return matches ? candidate : null;
  }, [hasSearchQuery, isRemoteActiveNode, localFridayTask, normalizedQuery, tasks]);

  const selectTaskOnNode = (taskId: string, nodeId?: string) => {
    const targetNode = normalizeNodeId(nodeId ?? activeNodeId);
    if (setFocusedTask) {
      setFocusedTask(taskId, targetNode);
    } else {
      setSelectedTaskId(taskId);
    }
  };

  const activeTasks = useMemo(
    () => filteredTopLevelTasks.filter((task) => task.id !== COORDINATOR_TASK_ID && normalizeTaskStatus(task.status) === 'in_progress'),
    [filteredTopLevelTasks],
  );

  const archivedTasks = useMemo(
    () => filteredTopLevelTasks.filter((task) => task.id !== COORDINATOR_TASK_ID && normalizeTaskStatus(task.status) !== 'in_progress'),
    [filteredTopLevelTasks],
  );

  const parentCandidates = useMemo(
    () => topLevelTasks.filter((task) => task.id !== COORDINATOR_TASK_ID),
    [topLevelTasks],
  );

  const isArchivedSectionOpen = (hasSearchQuery && archivedTasks.length > 0) || archivedSectionExpanded;

  const handleToggleTaskStatus = async (targetTask: WorkbenchTask) => {
    if (targetTask.id === COORDINATOR_TASK_ID) return;
    if (pendingStatusTaskIdsRef.current.has(targetTask.id)) return;
    const nextStatus: WorkbenchTaskStatus = normalizeTaskStatus(targetTask.status) === 'done'
      ? 'in_progress'
      : 'done';
    pendingStatusTaskIdsRef.current.add(targetTask.id);
    setPendingStatusTaskIds((prev) => {
      const next = new Set(prev);
      next.add(targetTask.id);
      return next;
    });
    try {
      await updateTask(targetTask.id, { status: nextStatus });
    } catch {
      // TasksContext.updateTask rolls back optimistic state on failure.
    } finally {
      pendingStatusTaskIdsRef.current.delete(targetTask.id);
      setPendingStatusTaskIds((prev) => {
        if (!prev.has(targetTask.id)) return prev;
        const next = new Set(prev);
        next.delete(targetTask.id);
        return next;
      });
    }
  };

  const renderFridayCompactRow = (task: WorkbenchTask) => {
    const fridayNodeId = normalizeNodeId(activeNodeId);
    const hasActiveFridaySession = task.sessions.some((s) => isTerminalSessionActive(s.id, fridayNodeId));
    const isFridaySelected = hasActiveFridaySession;
    const fallbackRepo = task.repos[0];
    const fridayAvatarStatus: ParticipantLiveStatus | null = task.sessions.some((s) => busySessionIds.has(s.id))
      ? 'busy'
      : groupChat?.members
        ? resolveParticipantStatus(
          {
            key: `task:${fridayNodeId}:_friday`,
            kind: 'owner',
            nodeId: fridayNodeId,
            taskId: COORDINATOR_TASK_ID,
            label: task.title,
          },
          groupChat.members,
        )
        : null;

    return (
      <div
        key={task.id}
        ref={(node) => {
          if (node) taskCardRefs.current.set(task.id, node);
          else taskCardRefs.current.delete(task.id);
        }}
        data-testid="sidebar-friday-row"
        data-selected={isFridaySelected ? 'true' : 'false'}
        className={`group flex items-center gap-1.5 rounded-md px-1.5 py-1 transition-colors ${
          isFridaySelected
            ? 'bg-primary/10'
            : 'hover:bg-accent/50'
        }`}
      >
        <button
          type="button"
          title={`${task.title}（统筹助手 · 置顶）`}
          onClick={() => {
            selectTaskOnNode(COORDINATOR_TASK_ID, fridayNodeId);
            const firstSession = task.sessions[0];
            if (firstSession) {
              const fallbackTitle = sessionTitleById.get(firstSession.id) || firstSession.id.slice(0, 12);
              const displayLabel = firstSession.label || fallbackTitle;
              const sessionPayload = displayLabel !== firstSession.id.slice(0, 12)
                ? { ...firstSession, label: displayLabel }
                : firstSession;
              workspaceActions.openTaskSession(sessionPayload, fallbackRepo, COORDINATOR_TASK_ID, fridayNodeId);
            }
          }}
          className="flex shrink-0 items-center gap-1.5 text-left"
        >
          <span aria-hidden="true" className="shrink-0">
            <PokemonAvatar
              taskId="_friday"
              nodeId={fridayNodeId}
              label={task.title}
              size="xs"
              boxClassName="h-[18px] w-[18px]"
              status={fridayAvatarStatus}
            />
          </span>
          <span className="text-xs font-medium text-foreground">
            {task.title}
          </span>
        </button>

        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {task.sessions.map((session) => {
            const isBusy = busySessionIds.has(session.id);
            const isSessionActive = isTerminalSessionActive(session.id, fridayNodeId);
            const fallbackTitle = sessionTitleById.get(session.id) || session.id.slice(0, 12);
            const baseTitle = session.label || sessionTitleById.get(session.id) || session.id;
            const displayLabel = session.label || fallbackTitle;
            const pillLabel = formatFridayPillLabel(displayLabel);
            return (
              <button
                key={`${session.provider}:${session.id}`}
                type="button"
                data-testid={`friday-session-pill-${session.id}`}
                aria-pressed={isSessionActive}
                title={`${baseTitle} · ${session.provider.toUpperCase()}`}
                onClick={(event) => {
                  event.stopPropagation();
                  selectTaskOnNode(COORDINATOR_TASK_ID, fridayNodeId);
                  const sessionPayload = displayLabel !== session.id.slice(0, 12)
                    ? { ...session, label: displayLabel }
                    : session;
                  workspaceActions.openTaskSession(sessionPayload, fallbackRepo, COORDINATOR_TASK_ID, fridayNodeId);
                }}
                className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] leading-tight transition-colors ${
                  isSessionActive
                    ? 'bg-primary/15 font-medium text-primary'
                    : 'bg-muted/70 text-muted-foreground hover:bg-accent hover:text-foreground'
                }`}
              >
                {isBusy && (
                  <span
                    data-running-indicator={`session:${session.id}`}
                    className="inline-flex shrink-0 items-center justify-center"
                  >
                    <PixelBusyMatrix className="h-2 w-2" />
                  </span>
                )}
                <span className={/^[A-Za-z0-9._-]+$/.test(pillLabel) ? 'font-pixel text-[9px]' : ''}>
                  {pillLabel}
                </span>
              </button>
            );
          })}
        </div>

        {groupChat && (
          <div
            data-task-actions="_friday"
            className="hidden shrink-0 items-center gap-0.5 group-focus-within:flex group-hover:flex"
          >
            <button
              type="button"
              title="与星期五私聊"
              aria-label="与星期五发起私聊"
              data-testid="sidebar-friday-dm-button"
              onClick={(event) => {
                event.stopPropagation();
                void groupChat
                  .startDmChannel({
                    toTaskId: COORDINATOR_TASK_ID,
                    toNodeId: fridayNodeId,
                  })
                  .then((channel) => {
                    if (channel) groupChat.openGroupChat(channel.id);
                  });
              }}
              className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary"
            >
              <MessageCircle className="h-3 w-3" />
            </button>
          </div>
        )}
      </div>
    );
  };

  const handleOpenProjectGroupChat = async (task: WorkbenchTask, nodeId: string) => {
    if (!groupChat || openingGroupChatTaskId === task.id) return;
    setOpeningGroupChatTaskId(task.id);
    try {
      const response = await api.tasks.openProjectGroupChat(
        task.id,
        isRemoteNodeId(nodeId) ? nodeId : undefined,
      );
      const payload = await readApiJson<{ ok?: boolean; channel?: GroupChannelSummary }>(response);
      const channelId = payload.channel?.id?.trim();
      await groupChat.refreshChannels();
      if (channelId) {
        groupChat.openGroupChat(channelId);
      } else {
        groupChat.openGroupChat();
      }
    } catch {
      // Non-fatal while backend restarts or node is temporarily unreachable.
    } finally {
      setOpeningGroupChatTaskId((current) => (current === task.id ? null : current));
    }
  };

  const renderTaskCard = (task: WorkbenchTask) => {
    const cardNodeId = activeNodeId;
    const safeStatus = normalizeTaskStatus(task.status);
    const allSubtasks = childrenByParentId.get(task.id) ?? [];
    const hasActiveTaskSession =
      task.sessions.some((s) => isTerminalSessionActive(s.id, cardNodeId))
      || allSubtasks.some((child) => child.sessions.some((s) => isTerminalSessionActive(s.id, cardNodeId)));
    const isSelected = activeDockComponent === 'kanban' ? selectedTaskId === task.id : hasActiveTaskSession;
    const doneSubtaskCount = allSubtasks.filter((child) => normalizeTaskStatus(child.status) === 'done').length;
    const isMembersPopoverOpen = membersPopoverTaskId === task.id;
    const hasRunning = task.sessions.some((s) => resolveSessionAvatarStatus(task.id, cardNodeId, s.id) === 'busy')
      || allSubtasks.some((child) => child.sessions.some((s) => resolveSessionAvatarStatus(child.id, cardNodeId, s.id) === 'busy'));

    return (
      <div
        key={task.id}
        ref={(node) => {
          if (node) taskCardRefs.current.set(task.id, node);
          else taskCardRefs.current.delete(task.id);
        }}
        data-testid={`sidebar-task-card-${task.id}`}
        data-selected={isSelected ? 'true' : 'false'}
        className={`relative rounded-md transition-colors ${
          isSelected ? 'bg-primary/10' : ''
        }`}
      >
        <div className="group flex items-center gap-1 rounded-md px-2 py-1 hover:bg-accent/50">
          {safeStatus === 'done' && (
            <button
              type="button"
              data-task-status-toggle={task.id}
              disabled={pendingStatusTaskIds.has(task.id)}
              aria-pressed
              aria-label={`将「${task.title}」恢复为进行中`}
              title="点击恢复为进行中"
              onClick={(event) => {
                event.stopPropagation();
                void handleToggleTaskStatus(task);
              }}
              className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded transition-colors hover:bg-accent disabled:opacity-50"
            >
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
            </button>
          )}
          <button
            type="button"
            title={`${task.title} (${STATUS_LABEL[safeStatus]}) · 点击在看板中查看`}
            onClick={() => {
              selectTaskOnNode(task.id, cardNodeId);
              workspaceActions.openKanban();
            }}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            <span
              className={`min-w-0 flex-1 truncate text-xs ${
                safeStatus !== 'in_progress' && !isSelected
                  ? 'font-medium text-muted-foreground'
                  : 'font-medium text-foreground'
              }`}
            >
              {task.title}
            </span>
            {safeStatus === 'archived' && (
              <span
                data-testid={`sidebar-task-archived-badge-${task.id}`}
                className="shrink-0 rounded-[2px] border border-border/80 bg-muted/85 px-1 py-0.5 text-[9px] font-medium leading-none text-muted-foreground"
              >
                已结项
              </span>
            )}
            {allSubtasks.length > 0 && (
              <span
                title={`子任务 ${doneSubtaskCount}/${allSubtasks.length}`}
                className="font-pixel shrink-0 text-[9px] tabular-nums text-muted-foreground/75"
              >
                {doneSubtaskCount}/{allSubtasks.length}
              </span>
            )}
            {hasRunning && (
              <span
                data-running-indicator={`task:${task.id}`}
                className="inline-flex shrink-0 items-center justify-center"
              >
                <PixelBusyMatrix className="h-2.5 w-2.5" />
              </span>
            )}
          </button>

          <div
            data-task-actions={task.id}
            className="hidden shrink-0 items-center gap-0.5 group-focus-within:flex group-hover:flex"
          >
            {groupChat && !task.parentId && (
              <button
                type="button"
                data-testid={`project-group-chat-trigger-${task.id}`}
                aria-label={`打开「${task.title}」项目群`}
                title="项目专属群聊"
                disabled={openingGroupChatTaskId === task.id || isActiveNodeOffline}
                onClick={(event) => {
                  event.stopPropagation();
                  void handleOpenProjectGroupChat(task, cardNodeId);
                }}
                className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary disabled:opacity-45"
              >
                <PixelChatIcon className="h-3 w-3" />
              </button>
            )}
            {agentsCtx && (
              <button
                type="button"
                data-testid={`project-members-trigger-${task.id}`}
                aria-label={`管理「${task.title}」成员`}
                aria-expanded={isMembersPopoverOpen}
                title="管理项目成员 (+ 成员)"
                onClick={(event) => {
                  event.stopPropagation();
                  setMembersPopoverTaskId((prev) => (prev === task.id ? null : task.id));
                }}
                className={`rounded p-0.5 transition-colors ${
                  isMembersPopoverOpen
                    ? 'bg-primary/15 text-primary'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                }`}
              >
                <UserPlus className="h-3 w-3" />
              </button>
            )}
            {safeStatus !== 'done' && (
              <button
                type="button"
                data-task-status-toggle={task.id}
                disabled={pendingStatusTaskIds.has(task.id)}
                aria-pressed={false}
                aria-label={`将「${task.title}」标记为已完成`}
                title="点击标记为已完成"
                onClick={(event) => {
                  event.stopPropagation();
                  void handleToggleTaskStatus(task);
                }}
                className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-emerald-500 disabled:opacity-50"
              >
                <Check className="h-3 w-3" />
              </button>
            )}
            <button
              type="button"
              title="新建子任务"
              aria-label={`为「${task.title}」新建子任务`}
              onClick={() => {
                setSelectedTaskId(task.id);
                setModalState({ mode: 'create', defaultParentId: task.id });
              }}
              className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <PixelPlusIcon className="h-3 w-3" />
            </button>
            {safeStatus === 'done' && (
              <button
                type="button"
                title="归档任务"
                aria-label={`归档「${task.title}」`}
                onClick={() => void updateTask(task.id, { status: 'archived' })}
                className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <Archive className="h-3 w-3" />
              </button>
            )}
            {safeStatus === 'archived' && (
              <button
                type="button"
                title="取消归档"
                aria-label={`取消归档「${task.title}」`}
                onClick={() => void updateTask(task.id, { status: 'done' })}
                className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <ArchiveRestore className="h-3 w-3" />
              </button>
            )}
            <button
              type="button"
              title="编辑"
              onClick={() => {
                setSelectedTaskId(task.id);
                setModalState({ mode: 'edit', task });
              }}
              className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Pencil className="h-3 w-3" />
            </button>
          </div>
        </div>

        {isMembersPopoverOpen && (
          <ProjectMembersPopover
            projectId={task.id}
            projectTitle={task.title}
            projectNodeId={cardNodeId}
            open={isMembersPopoverOpen}
            onClose={() => setMembersPopoverTaskId(null)}
            onOpenCreateAgent={(projId, projNodeId) => {
              setCreateAgentTarget({ projectId: projId, projectNodeId: projNodeId });
            }}
          />
        )}
      </div>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {pinnedFridayTask && (
        <div className="shrink-0 px-1.5 pb-0.5 pt-2">
          {renderFridayCompactRow(pinnedFridayTask)}
        </div>
      )}

      <div className={`min-h-0 flex-1 overflow-y-auto px-1.5 pb-2 ${hideSectionHeader ? 'pt-2' : 'pt-2.5'}`}>
        {!hideSectionHeader && (
          <div
            data-testid="sidebar-tasks-section-header"
            className="mb-1 flex items-center justify-between gap-1 px-1.5"
          >
            <span className="text-[11px] font-medium text-muted-foreground/80">项目</span>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                title="任务看板"
                aria-label="看板"
                onClick={() => workspaceActions.openKanban()}
                className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <PixelKanbanIcon className="h-3 w-3" />
              </button>
              <button
                type="button"
                title="新建项目"
                aria-label="新建项目"
                disabled={isActiveNodeOffline}
                onClick={() => setModalState({ mode: 'create' })}
                className="inline-flex h-5 items-center gap-0.5 rounded px-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-45"
              >
                <PixelPlusIcon className="h-3 w-3" />
                <span>新建</span>
              </button>
            </div>
          </div>
        )}

        {isRemoteActiveNode && isActiveNodeOffline ? (
          <div
            data-testid="remote-node-offline"
            className="mx-1 mt-2 space-y-2 rounded-lg border border-border/80 bg-muted/35 p-3 text-center"
          >
            <WifiOff className="mx-auto h-5 w-5 text-muted-foreground" />
            <div className="space-y-0.5">
              <p className="text-xs font-medium text-foreground">远程机器离线</p>
              <p className="truncate text-[11px] text-muted-foreground">
                无法连接「{activeNode.displayName}」{tasksError ? `：${tasksError}` : ''}
              </p>
            </div>
            <div className="flex items-center justify-center gap-1.5 pt-1">
              <button
                type="button"
                onClick={() => {
                  void refreshNodes();
                  void refreshTasks?.(activeNodeId);
                }}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
              >
                <RefreshCw className="h-3 w-3" />
                刷新重试
              </button>
              <button
                type="button"
                onClick={() => setActiveNodeId(LOCAL_NODE_ID)}
                className="rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:opacity-90"
              >
                切回本机
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="space-y-0.5">
              {isLoading && tasks.length === 0 && (
                <p className="px-2 py-4 text-center text-xs text-muted-foreground">加载中…</p>
              )}
              {!isLoading && !pinnedFridayTask && activeTasks.length === 0 && archivedTasks.length === 0 && (
                <p className="px-2 py-4 text-center text-xs text-muted-foreground">暂无任务</p>
              )}
              {activeTasks.map((task) => renderTaskCard(task))}
            </div>

            {(archivedTasks.length > 0 || typeof loadArchivedTasks === 'function') && (
              <div className={activeTasks.length > 0 ? 'mt-3 pt-0.5' : 'pt-0.5'}>
                <button
                  type="button"
                  onClick={() => {
                    const nextOpen = !archivedSectionExpanded;
                    setArchivedSectionExpanded(nextOpen);
                    if (nextOpen && !includeArchived && typeof loadArchivedTasks === 'function') {
                      void loadArchivedTasks(activeNodeId);
                    }
                  }}
                  aria-expanded={isArchivedSectionOpen}
                  className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
                >
                  {isArchivedSectionOpen
                    ? <ChevronDown className="h-3 w-3 shrink-0" />
                    : <ChevronRight className="h-3 w-3 shrink-0" />}
                  <Archive className="h-3 w-3 shrink-0 opacity-80" />
                  <span className="truncate">已归档</span>
                  {archivedTasks.length > 0 && (
                    <span className="rounded bg-muted px-1 font-mono text-[10px] tabular-nums text-muted-foreground">
                      {archivedTasks.length}
                    </span>
                  )}
                  {isLoadingArchived && <Loader2 className="h-3 w-3 animate-spin" />}
                </button>
                {isArchivedSectionOpen && (
                  <div className="mt-1 space-y-0.5">
                    {archivedTasks.length === 0 ? (
                      <p className="px-2 py-2 text-[11px] text-muted-foreground/75">
                        {isLoadingArchived ? '正在加载已归档任务…' : '暂无已归档任务'}
                      </p>
                    ) : (
                      archivedTasks.map((task) => renderTaskCard(task))
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>

      <div
        ref={inboxContainerRef}
        data-testid="sidebar-tasks-footer"
        className="relative flex shrink-0 items-center justify-between gap-2 border-t border-border/50 px-2 py-1.5"
      >
        <button
          type="button"
          onClick={() => setInboxOpen((prev) => !prev)}
          aria-expanded={inboxOpen}
          title="查看未归类会话"
          className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] transition-colors ${
            inboxOpen
              ? 'bg-accent text-foreground'
              : 'text-muted-foreground/80 hover:bg-accent/60 hover:text-foreground'
          }`}
        >
          <Inbox className="h-3 w-3 shrink-0" />
          <span>未归类</span>
          {inboxSessions.length > 0 && (
            <span className="rounded bg-muted px-1 font-mono text-[10px] tabular-nums text-muted-foreground">
              {inboxSessions.length}
            </span>
          )}
        </button>

        {footerRightAction}

        {inboxOpen && (
          <div
            role="dialog"
            aria-label="未归类会话"
            className="absolute bottom-full left-2 right-2 z-40 mb-1.5 flex max-h-72 flex-col overflow-hidden rounded-lg border border-border bg-popover shadow-lg"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-border/70 px-2.5 py-1.5">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-foreground">
                <Inbox className="h-3 w-3 text-muted-foreground" />
                未归类会话
                <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                  ({inboxSessions.length})
                </span>
              </span>
              <button
                type="button"
                onClick={() => setInboxOpen(false)}
                aria-label="关闭未归类会话"
                className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <PixelCloseIcon className="h-3 w-3" />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
              {inboxSessions.length === 0 ? (
                <p className="px-2 py-4 text-center text-[11px] text-muted-foreground/70">暂无未归类会话</p>
              ) : (
                <div className="space-y-0.5">
                  {inboxSessions.map(({ project, session }) => {
                    const title = getSessionTitle(session);
                    const isBusy = busySessionIds.has(session.id);
                    const isSessionActive = isTerminalSessionActive(session.id, activeNodeId);
                    const repoName = inferRepoNameFromProject(project, availableRepoNames);
                    return (
                      <div
                        key={`${session.__provider}:${session.id}`}
                        data-testid={`inbox-session-row-${session.id}`}
                        data-active={isSessionActive ? 'true' : 'false'}
                        className={`group flex items-center gap-1 rounded-md px-1.5 py-1 transition-colors ${
                          isSessionActive ? 'bg-primary/15 text-foreground' : 'hover:bg-accent/60'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            workspaceActions.openTaskSession(
                              { provider: session.__provider, id: session.id, label: title },
                              repoName,
                            );
                            setInboxOpen(false);
                          }}
                          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                          title={title}
                        >
                          <LLMProviderLogo provider={session.__provider} className="h-3.5 w-3.5 shrink-0" />
                          <span className="min-w-0 flex-1 truncate text-[11px] text-foreground/90">{title}</span>
                          {isBusy && (
                          <Loader2
                            data-running-indicator={`session:${session.id}`}
                            className="h-3 w-3 shrink-0 animate-spin text-emerald-500"
                          />
                        )}
                        </button>

                        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                          {selectedTask && (
                            <button
                              type="button"
                              title={`归入「${selectedTask.title}」`}
                              onClick={() => void bindSession(selectedTask.id, {
                                provider: session.__provider,
                                id: session.id,
                                label: title,
                              })}
                              className="rounded p-0.5 text-muted-foreground hover:bg-primary/15 hover:text-primary"
                            >
                              <Link2 className="h-3 w-3" />
                            </button>
                          )}
                          <button
                            type="button"
                            title="转为任务"
                            onClick={() => {
                              void createTask({
                                title: title.slice(0, 60),
                                status: 'in_progress',
                                repos: repoName ? [repoName] : [],
                                sessions: [{ provider: session.__provider, id: session.id, label: title }],
                              });
                              setInboxOpen(false);
                            }}
                            className="rounded p-0.5 text-muted-foreground hover:bg-primary/15 hover:text-primary"
                          >
                            <PixelPlusIcon className="h-3 w-3" />
                          </button>
                          {onDeleteSession && !isBusy && (
                            <button
                              type="button"
                              title="删除会话"
                              onClick={() => onDeleteSession(session.id, title)}
                              className="rounded p-0.5 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {modalState && (
        <TaskFormModal
          initialTask={modalState.mode === 'edit' ? modalState.task : null}
          defaultParentId={modalState.mode === 'create' ? modalState.defaultParentId ?? null : null}
          parentCandidates={parentCandidates}
          hasSubtasks={Boolean(
            modalState.mode === 'edit'
            && modalState.task
            && (childrenByParentId.get(modalState.task.id)?.length ?? 0) > 0,
          )}
          availableRepos={availableRepos}
          onClose={() => setModalState(null)}
          onSubmit={async (values) => {
            if (modalState.mode === 'edit' && modalState.task) {
              await updateTask(modalState.task.id, {
                title: values.title,
                parentId: values.parentId,
                status: values.status,
                repos: values.repos,
              });
            } else {
              await createTask(values);
            }
          }}
        />
      )}

      {createAgentTarget && (
        <AgentCreateModal
          open
          defaultProjectId={createAgentTarget.projectId}
          defaultProjectNodeId={createAgentTarget.projectNodeId}
          onClose={() => setCreateAgentTarget(null)}
        />
      )}
    </div>
  );
}
