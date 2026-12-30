import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, Ellipsis, FileText, Pencil, Trash2 } from 'lucide-react';

import {
  PokemonAvatar,
  PokemonAvatarPickerModal,
  ProjectAvatar,
  useGroupChatOptional,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { FolderPickerModal } from '@/modules/tasks/components/FolderPickerModal';
import { TaskArtifactsSection } from '@/modules/tasks/components/TaskArtifactsSection';
import { TaskFooterActions } from '@/modules/tasks/components/TaskFooterActions';
import { TaskMembersSection } from '@/modules/tasks/components/TaskMembersSection';
import { TaskSubtasksSection } from '@/modules/tasks/components/TaskSubtasksSection';
import { openProjectGroupChatChannel } from '@/modules/tasks/projectContextMenu';
import {
  useTasks,
  type RepoGitSummary,
  type TaskDirectoryTarget,
  type TaskWorkspaceActions,
} from '@/modules/tasks/context/TasksContext';
import { resolveTaskAgentDisplaySpec } from '@/modules/tasks/utils/taskAgentAvatars';
import {
  BOARD_COLUMNS,
  PROJECT_BOARD_COLUMNS,
  bindTaskMember,
  closeWorkbenchTask,
  compareGroupedAgents,
  decodeAssigneeCompositeValue,
  fetchAllAgents,
  fetchTaskMembers,
  formatAgentNodeGroup,
  getRepoDisplayLabel,
  makeMemberCompositeKey,
  normalizeBoardTaskStatus,
  parseMemberCompositeKey,
  resolveAssigneeCompositeValue,
  resolveTaskFolders,
  unbindTaskMember,
  type BoardTaskStatus,
  type CloseTaskResult,
  type ExtendedWorkbenchTask,
  type TaskAgentRecord,
  type TaskCloseMode,
  type TaskProjectMemberRecord,
} from '@/modules/tasks/utils/taskBoardApi';
import { api, authenticatedFetch, readApiJson, subscribeAgentsSnapshot } from '@/shared/api';
import { useMegaVariantMap, useShinyVariantMap } from '@/shared/megaVariantStore';
import { useProviderProbesVersion } from '@/shared/providerProbesStore';
import {
  COORDINATOR_TASK_ID,
  isCoordinatorTaskId,
  isRemoteNode,
  normalizePathKey,
  normalizePeerId,
  withNodeApiPrefix,
} from '@/shared/nodeRouting';
import type {
  LLMProvider,
  WorkbenchRepoInfo,
  WorkbenchTaskPriority,
} from '@/shared/types';
import {
  FridaySelect,
  ImeInput,
  ImeTextarea,
  PixelBusyMatrix,
  PixelTerminalIcon,
  restoreFocusSafely,
  useOverlayLayer,
  type FridaySelectOption,
} from '@/shared/ui';

export type ProjectProgressViewState = {
  onlyIncomplete: boolean;
  newSubtaskTitle: string;
  newSubtaskAssignee: string;
  scrollTop: number;
};

type TaskDetailDrawerProps = {
  task: ExtendedWorkbenchTask;
  parentTask?: ExtendedWorkbenchTask | null;
  subtasks: ExtendedWorkbenchTask[];
  availableAgents: TaskAgentRecord[];
  availableRepos: WorkbenchRepoInfo[];
  workbenchRoot: string;
  activeNodeId: string;
  repoGitSummaries: Record<string, RepoGitSummary>;
  busySessionIds: ReadonlySet<string>;
  workspaceActions: TaskWorkspaceActions;
  onClose: () => void;
  onSelectTask: (taskId: string) => void;
  /** Initial tab when opening (e.g. `'progress'` when returning from a subtask or jumping from search). */
  initialTab?: 'overview' | 'progress' | 'artifacts' | 'members';
  /** Restored progress tab state (filter, draft new-subtask fields, scrollTop) for parent project return. */
  savedProgressState?: ProjectProgressViewState | null;
  onProgressStateChange?: (state: ProjectProgressViewState) => void;
  /** Target subtask ID to scroll into view, focus, and briefly highlight on `'progress'` tab. */
  focusedSubtaskId?: string | null;
  onFocusedSubtaskHandled?: () => void;
  /** Returns from a subtask detail directly to its parent project's `'progress'` tab (UX-01/UX-02/NAV-02). */
  onReturnToParent?: () => void;
  /** Custom top-left back button label for top-level projects opened from an external source (e.g. `'返回群聊'`). */
  backLabel?: string;
  onOpenRepoByName: (repoName: string) => void;
  onOpenDirectory: (target: TaskDirectoryTarget) => void;
  onUpdateTask: (
    taskId: string,
    patch: {
      title?: string;
      status?: BoardTaskStatus;
      priority?: WorkbenchTaskPriority;
      description?: string;
      assigneeAgentId?: string | null;
      assigneeNodeId?: string | null;
      repos?: string[];
    },
  ) => Promise<unknown>;
  onUpdateTaskStatus: (taskId: string, status: BoardTaskStatus) => Promise<unknown>;
  onCreateSubtask: (input: {
    title: string;
    parentId: string;
    status: BoardTaskStatus;
    repos: string[];
    assigneeAgentId?: string | null;
    assigneeNodeId?: string | null;
  }) => Promise<unknown>;
  onRefreshTasks: () => Promise<void>;
  onTaskClosed?: (result: CloseTaskResult) => void;
  /** When true (host Workbench tab inactive), hides the fixed full-page drawer without closing or clearing state. */
  hidden?: boolean;
};

const PRIORITY_OPTIONS: ReadonlyArray<{ value: WorkbenchTaskPriority; label: string; dotClass: string }> = [
  { value: 'high', label: '高优先级', dotClass: 'bg-rose-500' },
  { value: 'medium', label: '中优先级', dotClass: 'bg-[var(--gba-gold-fill)]' },
  { value: 'low', label: '低优先级', dotClass: 'bg-slate-400' },
];

function readTaskAvatar(task: ExtendedWorkbenchTask): string | null {
  const raw = (task as { avatar?: string | null }).avatar;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

/** Right-side 460px ticket/project detail drawer styled with FRIDAY pixel dark aesthetics. */
export default function TaskDetailDrawer({
  task,
  hidden = false,
  parentTask = null,
  subtasks,
  availableAgents,
  availableRepos,
  workbenchRoot,
  activeNodeId,
  repoGitSummaries,
  busySessionIds,
  workspaceActions,
  onClose,
  onSelectTask,
  initialTab = 'overview',
  savedProgressState = null,
  onProgressStateChange,
  focusedSubtaskId = null,
  onFocusedSubtaskHandled,
  onReturnToParent,
  backLabel,
  onOpenRepoByName,
  onOpenDirectory,
  onUpdateTask,
  onUpdateTaskStatus,
  onCreateSubtask,
  onRefreshTasks,
  onTaskClosed,
}: TaskDetailDrawerProps) {
  const groupChat = useGroupChatOptional();
  const { deleteTask } = useTasks();
  const { selfPeerId, nodes, isNodeOffline: checkNodeOffline } = useNodes();
  const megaVariantMap = useMegaVariantMap();
  const shinyVariantMap = useShinyVariantMap();
  const providerProbesVersion = useProviderProbesVersion();
  const displayAvatarOptions = useMemo(
    () => ({ megaVariantMap, shinyVariantMap, selfPeerId }),
    [megaVariantMap, selfPeerId, shinyVariantMap],
  );
  const safeStatus = normalizeBoardTaskStatus(task.status);
  const isTopLevelProject = !task.parentId;
  const isFriday = task.id === COORDINATOR_TASK_ID;
  // Always route drawer mutations by the owning canonical peerId passed from board/sidebar.
  const taskNodeId = normalizePeerId(activeNodeId, selfPeerId);
  const isNodeOffline = checkNodeOffline(taskNodeId);

  const [activeTab, setActiveTab] = useState<'overview' | 'progress' | 'artifacts' | 'members'>(
    () => (isTopLevelProject ? initialTab : 'overview'),
  );
  const [titleDraft, setTitleDraft] = useState(task.title);
  const [savingTitle, setSavingTitle] = useState(false);

  const [editingDescription, setEditingDescription] = useState(false);
  const [descriptionDraft, setDescriptionDraft] = useState(task.description ?? '');
  const [descriptionDiscardConfirm, setDescriptionDiscardConfirm] = useState(false);
  const [savingDescription, setSavingDescription] = useState(false);

  const [editingRepos, setEditingRepos] = useState(false);
  const [savingRepos, setSavingRepos] = useState(false);
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);

  const memberSourceTaskId = isTopLevelProject
    ? task.id
    : (parentTask?.id ?? task.parentId ?? null);
  const [members, setMembers] = useState<TaskProjectMemberRecord[]>(() =>
    (isTopLevelProject ? (task.members ?? []) : (parentTask?.members ?? [])).filter((m) => !m.unboundAt),
  );
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [fetchedAgents, setFetchedAgents] = useState<TaskAgentRecord[]>([]);
  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [memberActionBusy, setMemberActionBusy] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const moreMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);
  const progressScrollTopRef = useRef<number>(savedProgressState?.scrollTop ?? 0);

  const [onlyIncompleteSubtasks, setOnlyIncompleteSubtasks] = useState<boolean>(
    () => Boolean(savedProgressState?.onlyIncomplete),
  );
  const [newSubtaskTitle, setNewSubtaskTitle] = useState(
    () => savedProgressState?.newSubtaskTitle ?? '',
  );
  const [newSubtaskAssignee, setNewSubtaskAssignee] = useState(
    () => savedProgressState?.newSubtaskAssignee ?? '',
  );
  const [addingSubtask, setAddingSubtask] = useState(false);

  const [closePanelOpen, setClosePanelOpen] = useState(false);
  const [closingMode, setClosingMode] = useState<TaskCloseMode | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deletingTask, setDeletingTask] = useState(false);
  const [actionError, setActionError] = useState('');

  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const [overrideAvatar, setOverrideAvatar] = useState<string | null | undefined>(undefined);
  const [savingAvatar, setSavingAvatar] = useState(false);

  const allAgents = fetchedAgents.length > 0 ? fetchedAgents : availableAgents;
  const currentProjectAvatar = overrideAvatar !== undefined ? overrideAvatar : readTaskAvatar(task);

  useEffect(() => {
    if (typeof subscribeAgentsSnapshot !== 'function') return undefined;
    return subscribeAgentsSnapshot((liveAgents) => {
      if (Array.isArray(liveAgents) && liveAgents.length > 0) {
        setFetchedAgents(liveAgents as unknown as TaskAgentRecord[]);
      }
    });
  }, []);

  // Sync external initialTab requests (e.g. search-matched subtask click while project drawer is open).
  useEffect(() => {
    if (isTopLevelProject && initialTab && initialTab !== 'overview') {
      setActiveTab(initialTab);
    }
  }, [initialTab, isTopLevelProject]);

  // Keep parent KanbanBoard synced with this project's progress filter, unsubmitted draft, and scrollTop.
  useEffect(() => {
    if (!isTopLevelProject || !onProgressStateChange) return;
    onProgressStateChange({
      onlyIncomplete: onlyIncompleteSubtasks,
      newSubtaskTitle,
      newSubtaskAssignee,
      scrollTop: progressScrollTopRef.current,
    });
  }, [isTopLevelProject, newSubtaskAssignee, newSubtaskTitle, onProgressStateChange, onlyIncompleteSubtasks]);

  // Restore saved progress tab scroll position when returning to the parent project's progress tab.
  useLayoutEffect(() => {
    if (!isTopLevelProject || activeTab !== 'progress' || hidden) return;
    const scrollEl = bodyScrollRef.current;
    if (scrollEl && progressScrollTopRef.current > 0) {
      scrollEl.scrollTop = progressScrollTopRef.current;
    }
  }, [activeTab, hidden, isTopLevelProject]);

  useEffect(() => {
    if (hidden) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }, [hidden]);

  const handleBackAction = useCallback(() => {
    if (!isTopLevelProject) {
      if (onReturnToParent) {
        onReturnToParent();
        return;
      }
      if (parentTask) {
        onSelectTask(parentTask.id);
        return;
      }
    }
    const previousFocus = previousFocusRef.current;
    previousFocusRef.current = null;
    onClose();
    restoreFocusSafely(previousFocus);
  }, [isTopLevelProject, onClose, onReturnToParent, onSelectTask, parentTask]);

  const handleDrawerEscape = useCallback(() => {
    if (moreMenuOpen) {
      setMoreMenuOpen(false);
      restoreFocusSafely(moreMenuBtnRef.current);
      return;
    }
    if (editingDescription) {
      if (descriptionDiscardConfirm) {
        setDescriptionDiscardConfirm(false);
        return;
      }
      const hasUnsavedChanges = descriptionDraft !== (task.description ?? '');
      if (hasUnsavedChanges) {
        setDescriptionDiscardConfirm(true);
      } else {
        setEditingDescription(false);
      }
      return;
    }
    handleBackAction();
  }, [
    descriptionDiscardConfirm,
    descriptionDraft,
    editingDescription,
    handleBackAction,
    moreMenuOpen,
    task.description,
  ]);

  // Register drawer and overflow menu onto Wave 1 overlayStack for LIFO Escape & IME protection.
  // Keep `closeOnEscape: true` while gating `canClose` on `!avatarPickerOpen` so Escape stops at
  // this layer (never penetrating to underlying overlayStack layers) while legacy PokemonAvatarPickerModal's
  // own window capture listener still runs and closes only itself.
  useOverlayLayer({
    open: !hidden,
    kind: 'dialog',
    closeOnEscape: true,
    canClose: () => !avatarPickerOpen && !folderPickerOpen && !deletingTask && !closingMode,
    onClose: handleDrawerEscape,
  });

  useOverlayLayer({
    open: !hidden && moreMenuOpen,
    kind: 'popover',
    closeOnEscape: true,
    onClose: () => {
      setMoreMenuOpen(false);
      restoreFocusSafely(moreMenuBtnRef.current);
    },
  });

  // Close overflow menu on outside pointer click.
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

  // Fetch bound project members for BOTH top-level projects and subtasks (via parentTask.id) so P0-2 assignee pickers stay authoritative.
  useEffect(() => {
    if (!memberSourceTaskId || isNodeOffline) return;
    let cancelled = false;
    void fetchTaskMembers(memberSourceTaskId, taskNodeId)
      .then((fetched) => {
        if (!cancelled) {
          setMembers(fetched.filter((m) => !m.unboundAt));
          setLoadingMembers(false);
        }
      })
      .catch(() => {
        if (!cancelled) setLoadingMembers(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isNodeOffline, memberSourceTaskId, taskNodeId]);

  const ensureAgentsLoaded = useCallback(async () => {
    try {
      const fetched = await fetchAllAgents('all');
      if (fetched.length > 0) {
        setFetchedAgents(fetched);
      }
    } catch {
      // Fall back to already-known availableAgents.
    }
  }, []);

  const platformByNodeId = useMemo(() => {
    const map = new Map<string, string | undefined>();
    for (const node of nodes) {
      map.set(normalizePeerId(node.id, selfPeerId), node.platform);
    }
    return map;
  }, [nodes, selfPeerId]);

  const nodeNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of nodes) {
      const label = node.displayName?.trim() || node.name?.trim() || node.id;
      if (label) map.set(normalizePeerId(node.id, selfPeerId), label);
    }
    return map;
  }, [nodes, selfPeerId]);

  // Identify display names shared across multiple agents (e.g. peer `_friday` coordinators on different nodes)
  // so every picker option clearly distinguishes which machine each agent belongs to.
  const duplicateAgentNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const agent of allAgents) {
      if (agent.status === 'archived') continue;
      const key = agent.name.trim();
      if (!key) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const duplicates = new Set<string>();
    for (const [name, count] of counts) {
      if (count > 1) duplicates.add(name);
    }
    return duplicates;
  }, [allAgents]);

  const resolveAgentNodeLabel = useCallback(
    (nodeId: string, nodeName?: string) => {
      const normalized = normalizePeerId(nodeId, selfPeerId);
      return nodeName?.trim() || nodeNameById.get(normalized) || (isRemoteNode(normalized, selfPeerId) ? normalized : '本机');
    },
    [nodeNameById, selfPeerId],
  );

  const formatAgentOptionLabel = useCallback(
    (name: string, nodeId: string, nodeName?: string) => {
      const trimmed = name.trim();
      if (!duplicateAgentNames.has(trimmed)) return name;
      return `${name} (${resolveAgentNodeLabel(nodeId, nodeName)})`;
    },
    [duplicateAgentNames, resolveAgentNodeLabel],
  );

  const agentByCompositeKey = useMemo(() => {
    const map = new Map<string, TaskAgentRecord>();
    for (const agent of allAgents) {
      map.set(makeMemberCompositeKey(normalizePeerId(agent.nodeId, selfPeerId), agent.id), agent);
    }
    return map;
  }, [allAgents, selfPeerId]);

  const resolveSameNodeEmbeddedAgent = useCallback(
    (member: TaskProjectMemberRecord, normalizedMemberNode: string) => {
      if (!member.agent) return undefined;
      const embeddedNode = normalizePeerId(member.agent.nodeId ?? member.agentNodeId, selfPeerId);
      return embeddedNode === normalizedMemberNode ? member.agent : undefined;
    },
    [selfPeerId],
  );

  const agentById = useMemo(() => {
    const map = new Map<string, TaskAgentRecord>();
    for (const agent of allAgents) {
      if (!map.has(agent.id)) {
        map.set(agent.id, agent);
      }
    }
    return map;
  }, [allAgents]);

  const activeMembers = useMemo(
    () => members.filter((member) => !member.unboundAt),
    [members],
  );

  const boundMemberKeys = useMemo(
    () =>
      new Set(
        activeMembers.map((member) =>
          makeMemberCompositeKey(normalizePeerId(member.agentNodeId, selfPeerId), member.agentId),
        ),
      ),
    [activeMembers, selfPeerId],
  );

  const unboundAgents = useMemo(
    () =>
      allAgents
        .filter(
          (agent) =>
            agent.status !== 'archived'
            && !boundMemberKeys.has(
              makeMemberCompositeKey(normalizePeerId(agent.nodeId, selfPeerId), agent.id),
            ),
        )
        .sort(compareGroupedAgents),
    [allAgents, boundMemberKeys, selfPeerId],
  );

  // P0-2: Subtask assignee candidates MUST strictly contain ONLY active bound members of the current project,
  // preserving each binding record's normalized `nodeId`, matching metadata strictly by canonical composite key
  // (falling back only to same-node `member.agent` or `member.agentId`, NEVER cross-node `agentById`).
  const assigneeOptions = useMemo(() => {
    const collected: Array<{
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
    }> = [];
    const seen = new Set<string>();
    for (const member of activeMembers) {
      if (member.unboundAt) continue;
      const normalizedMemberNode = normalizePeerId(member.agentNodeId, selfPeerId);
      const compositeKey = makeMemberCompositeKey(normalizedMemberNode, member.agentId);
      if (seen.has(compositeKey)) continue;
      const fromPool = agentByCompositeKey.get(compositeKey);
      const sameNodeEmbedded = resolveSameNodeEmbeddedAgent(member, normalizedMemberNode);
      if (fromPool?.status === 'archived' || sameNodeEmbedded?.status === 'archived') continue;
      seen.add(compositeKey);
      collected.push({
        id: member.agentId,
        name: fromPool?.name ?? sameNodeEmbedded?.name ?? member.agentId,
        isCoordinator: fromPool?.isCoordinator ?? sameNodeEmbedded?.isCoordinator ?? false,
        nodeId: normalizedMemberNode,
        nodeName: fromPool?.nodeName ?? nodeNameById.get(normalizedMemberNode),
        provider: fromPool?.provider ?? sameNodeEmbedded?.provider ?? null,
        model: fromPool?.model ?? sameNodeEmbedded?.model ?? null,
        reasoningEffort: fromPool?.reasoningEffort ?? sameNodeEmbedded?.reasoningEffort ?? null,
        status: fromPool?.status ?? sameNodeEmbedded?.status ?? null,
        sessionId: fromPool?.sessionId ?? sameNodeEmbedded?.sessionId ?? null,
        avatarPokemonId: fromPool?.avatarPokemonId ?? sameNodeEmbedded?.avatarPokemonId ?? null,
      });
    }
    return collected.sort(compareGroupedAgents);
  }, [activeMembers, agentByCompositeKey, nodeNameById, resolveSameNodeEmbeddedAgent, selfPeerId]);

  // Also detect duplicate display names within the project's bound members so cross-node homonyms are always disambiguated.
  const duplicateAssigneeNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const opt of assigneeOptions) {
      const key = opt.name.trim();
      if (!key) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const duplicates = new Set<string>(duplicateAgentNames);
    for (const [name, count] of counts) {
      if (count > 1) duplicates.add(name);
    }
    return duplicates;
  }, [assigneeOptions, duplicateAgentNames]);

  const doneSubtasks = useMemo(
    () => subtasks.filter((child) => normalizeBoardTaskStatus(child.status) === 'done').length,
    [subtasks],
  );

  const statusSelectOptions = useMemo<FridaySelectOption[]>(() => {
    if (isTopLevelProject) {
      const projectOptions: FridaySelectOption[] = PROJECT_BOARD_COLUMNS.map((col) => ({
        value: col.status,
        label: col.title,
      }));
      if (!isFriday || safeStatus === 'archived' || safeStatus === 'done') {
        projectOptions.push({ value: 'archived', label: '已归档' });
      }
      return projectOptions;
    }
    const base: FridaySelectOption[] = BOARD_COLUMNS.map((col) => ({
      value: col.status,
      label: col.title,
    }));
    if (safeStatus === 'archived') {
      base.push({ value: 'archived', label: '已归档' });
    }
    return base;
  }, [isFriday, isTopLevelProject, safeStatus]);

  const effectiveDrawerStatus: BoardTaskStatus =
    isTopLevelProject && safeStatus === 'done' ? 'archived' : safeStatus;

  const subtaskStatusOptions = useMemo<FridaySelectOption[]>(
    () => BOARD_COLUMNS.map((col) => ({ value: col.status, label: col.title })),
    [],
  );

  const prioritySelectOptions = useMemo<FridaySelectOption[]>(
    () => PRIORITY_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label })),
    [],
  );

  const baseAssigneeSelectOptions = useMemo<FridaySelectOption[]>(
    () =>
      assigneeOptions.map((opt) => {
        const normalizedOptNode = normalizePeerId(opt.nodeId, selfPeerId);
        const resolvedNodeName = opt.nodeName?.trim() || nodeNameById.get(normalizedOptNode);
        const displayName = duplicateAssigneeNames.has(opt.name.trim())
          ? `${opt.name} (${resolveAgentNodeLabel(normalizedOptNode, resolvedNodeName)})`
          : opt.name;
        return {
          value: makeMemberCompositeKey(normalizedOptNode, opt.id),
          label: displayName,
          icon: (
            <PokemonAvatar
              taskId={opt.id}
              nodeId={normalizedOptNode}
              sessionId={opt.sessionId}
              label={opt.name}
              spec={resolveTaskAgentDisplaySpec(opt, displayAvatarOptions)}
              size="xs"
              boxClassName="h-5 w-5"
            />
          ),
          group: formatAgentNodeGroup(
            normalizedOptNode,
            resolvedNodeName,
            platformByNodeId.get(normalizedOptNode),
          ),
          badge: opt.isCoordinator ? '总控' : undefined,
        };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [assigneeOptions, displayAvatarOptions, duplicateAssigneeNames, nodeNameById, platformByNodeId, providerProbesVersion, resolveAgentNodeLabel, selfPeerId],
  );

  const taskAssigneeSelectOptions = useMemo<FridaySelectOption[]>(
    () => [{ value: '', label: '未指派' }, ...baseAssigneeSelectOptions],
    [baseAssigneeSelectOptions],
  );

  const newSubtaskAssigneeOptions = useMemo<FridaySelectOption[]>(
    () => [{ value: '', label: '负责人' }, ...baseAssigneeSelectOptions],
    [baseAssigneeSelectOptions],
  );

  const unboundAgentOptions = useMemo<FridaySelectOption[]>(
    () =>
      unboundAgents.map((agent) => {
        const normalizedAgentNode = normalizePeerId(agent.nodeId, selfPeerId);
        const resolvedNodeName = agent.nodeName?.trim() || nodeNameById.get(normalizedAgentNode);
        return {
          value: makeMemberCompositeKey(normalizedAgentNode, agent.id),
          label: formatAgentOptionLabel(agent.name, normalizedAgentNode, resolvedNodeName),
          icon: (
            <PokemonAvatar
              taskId={agent.id}
              nodeId={normalizedAgentNode}
              sessionId={agent.sessionId}
              label={agent.name}
              spec={resolveTaskAgentDisplaySpec(agent, displayAvatarOptions)}
              size="xs"
              boxClassName="h-4 w-4"
            />
          ),
          group: formatAgentNodeGroup(
            normalizedAgentNode,
            resolvedNodeName,
            platformByNodeId.get(normalizedAgentNode),
          ),
          badge: agent.isCoordinator ? '总控' : undefined,
        };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [displayAvatarOptions, formatAgentOptionLabel, nodeNameById, platformByNodeId, providerProbesVersion, selfPeerId, unboundAgents],
  );

  const handleCommitTitle = async () => {
    if (isNodeOffline) {
      setTitleDraft(task.title);
      return;
    }
    const trimmed = titleDraft.trim();
    if (!trimmed) {
      setTitleDraft(task.title);
      return;
    }
    if (trimmed === task.title || savingTitle) return;
    setSavingTitle(true);
    setActionError('');
    try {
      await onUpdateTask(task.id, { title: trimmed });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '标题保存失败');
      setTitleDraft(task.title);
    } finally {
      setSavingTitle(false);
    }
  };

  const handleSaveDescription = async () => {
    if (savingDescription) return;
    setSavingDescription(true);
    setActionError('');
    try {
      await onUpdateTask(task.id, { description: descriptionDraft });
      setDescriptionDiscardConfirm(false);
      setEditingDescription(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '描述保存失败');
    } finally {
      setSavingDescription(false);
    }
  };

  const handleOpenAddMember = () => {
    const nextOpen = !addMemberOpen;
    setAddMemberOpen(nextOpen);
    if (nextOpen) {
      void ensureAgentsLoaded();
    }
  };

  const handleBindMember = async (targetSelectionKey: string) => {
    if (!targetSelectionKey || memberActionBusy) return;
    const parsed = parseMemberCompositeKey(targetSelectionKey);
    const normalizedParsedNode = parsed.nodeId ? normalizePeerId(parsed.nodeId, selfPeerId) : undefined;
    const chosenAgent = normalizedParsedNode
      ? agentByCompositeKey.get(makeMemberCompositeKey(normalizedParsedNode, parsed.agentId))
      : agentById.get(parsed.agentId);
    const resolvedAgentId = chosenAgent?.id ?? parsed.agentId;
    const resolvedAgentNodeId = normalizedParsedNode ?? chosenAgent?.nodeId;
    setMemberActionBusy(true);
    setActionError('');
    try {
      const result = await bindTaskMember(
        task.id,
        {
          agentId: resolvedAgentId,
          agentNodeId: resolvedAgentNodeId,
          memberRole: 'member',
        },
        taskNodeId,
      );
      const boundKey = makeMemberCompositeKey(result.member.agentNodeId, result.member.agentId);
      setMembers((prev) => {
        const filtered = prev.filter(
          (item) => makeMemberCompositeKey(item.agentNodeId, item.agentId) !== boundKey,
        );
        return [...filtered, result.member];
      });
      setAddMemberOpen(false);
      void onRefreshTasks();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '添加成员失败');
    } finally {
      setMemberActionBusy(false);
    }
  };

  const handleToggleMemberPm = async (targetMember: TaskProjectMemberRecord) => {
    if (memberActionBusy) return;
    const isCurrentlyPm = targetMember.memberRole.toLowerCase() === 'pm';
    const targetKey = makeMemberCompositeKey(targetMember.agentNodeId, targetMember.agentId);
    setMemberActionBusy(true);
    setActionError('');
    try {
      if (isCurrentlyPm) {
        await bindTaskMember(
          task.id,
          {
            agentId: targetMember.agentId,
            agentNodeId: targetMember.agentNodeId,
            memberRole: 'member',
          },
          taskNodeId,
        );
      } else {
        await bindTaskMember(
          task.id,
          {
            agentId: targetMember.agentId,
            agentNodeId: targetMember.agentNodeId,
            memberRole: 'pm',
          },
          taskNodeId,
        );
        const previousPms = activeMembers.filter(
          (item) =>
            makeMemberCompositeKey(item.agentNodeId, item.agentId) !== targetKey
            && item.memberRole.toLowerCase() === 'pm',
        );
        if (previousPms.length > 0) {
          await Promise.all(
            previousPms.map((prevPm) =>
              bindTaskMember(
                task.id,
                {
                  agentId: prevPm.agentId,
                  agentNodeId: prevPm.agentNodeId,
                  memberRole: 'member',
                },
                taskNodeId,
              ),
            ),
          );
        }
      }
      try {
        const latest = await fetchTaskMembers(task.id, taskNodeId);
        setMembers(latest.filter((item) => !item.unboundAt));
      } catch {
        setMembers((prev) =>
          prev.map((item) => {
            if (makeMemberCompositeKey(item.agentNodeId, item.agentId) === targetKey) {
              return { ...item, memberRole: isCurrentlyPm ? 'member' : 'pm' };
            }
            if (!isCurrentlyPm && item.memberRole.toLowerCase() === 'pm') {
              return { ...item, memberRole: 'member' };
            }
            return item;
          }),
        );
      }
      void onRefreshTasks();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '更新项目 PM 失败');
    } finally {
      setMemberActionBusy(false);
    }
  };

  const handleUnbindMember = async (targetMember: TaskProjectMemberRecord) => {
    if (memberActionBusy) return;
    const targetKey = makeMemberCompositeKey(targetMember.agentNodeId, targetMember.agentId);
    setMemberActionBusy(true);
    setActionError('');
    try {
      const result = await unbindTaskMember(
        task.id,
        targetMember.agentId,
        taskNodeId,
        targetMember.agentNodeId,
      );
      if (Array.isArray(result.task?.members)) {
        setMembers(result.task.members.filter((item) => !item.unboundAt));
      } else {
        try {
          const latest = await fetchTaskMembers(task.id, taskNodeId);
          setMembers(latest.filter((item) => !item.unboundAt));
        } catch {
          setMembers((prev) =>
            prev.filter((item) => makeMemberCompositeKey(item.agentNodeId, item.agentId) !== targetKey),
          );
        }
      }
      void onRefreshTasks();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '解绑成员失败');
    } finally {
      setMemberActionBusy(false);
    }
  };

  const handleOpenMemberTerminal = (member: TaskProjectMemberRecord) => {
    const normalizedNode = normalizePeerId(member.agentNodeId, selfPeerId);
    const compositeKey = makeMemberCompositeKey(normalizedNode, member.agentId);
    const agent = agentByCompositeKey.get(compositeKey) ?? resolveSameNodeEmbeddedAgent(member, normalizedNode);
    if (!agent?.sessionId) return;
    const preferredRepo = task.repos[0];
    workspaceActions.openTaskSession(
      {
        provider: (agent.provider || 'agy') as LLMProvider,
        id: agent.sessionId,
        label: agent.name,
      },
      preferredRepo,
      task.id,
      member.agentNodeId || activeNodeId,
    );
  };

  const handleStartMemberDm = async (member: TaskProjectMemberRecord) => {
    if (!groupChat) return;
    const normalizedNode = normalizePeerId(member.agentNodeId, selfPeerId);
    const compositeKey = makeMemberCompositeKey(normalizedNode, member.agentId);
    const agent = agentByCompositeKey.get(compositeKey) ?? resolveSameNodeEmbeddedAgent(member, normalizedNode);
    const channel = await groupChat.startDmChannel({
      toTaskId: task.id,
      toNodeId: member.agentNodeId || activeNodeId,
      toAgentId: member.agentId,
      toSessionId: agent?.sessionId ?? undefined,
    });
    if (channel) {
      groupChat.openGroupChat(channel.id);
    } else {
      groupChat.openGroupChat();
    }
  };

  const handleCreateSubtask = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = newSubtaskTitle.trim();
    if (!trimmed || addingSubtask) return;
    setAddingSubtask(true);
    setActionError('');
    try {
      const { assigneeAgentId, assigneeNodeId } = decodeAssigneeCompositeValue(newSubtaskAssignee);
      await onCreateSubtask({
        title: trimmed,
        parentId: task.id,
        status: 'todo',
        repos: task.repos,
        assigneeAgentId,
        assigneeNodeId,
      });
      setNewSubtaskTitle('');
      setNewSubtaskAssignee('');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '创建子任务失败');
    } finally {
      setAddingSubtask(false);
    }
  };

  const handleSelectProjectAvatar = async (avatar: string) => {
    if (savingAvatar) return;
    setSavingAvatar(true);
    setActionError('');
    try {
      const response = await authenticatedFetch(
        withNodeApiPrefix(`/api/tasks/${encodeURIComponent(task.id)}`, taskNodeId),
        {
          method: 'PATCH',
          body: JSON.stringify({ avatar }),
        },
      );
      await readApiJson(response);
      setOverrideAvatar(avatar);
      setAvatarPickerOpen(false);
      await onRefreshTasks();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '更换项目头像失败');
    } finally {
      setSavingAvatar(false);
    }
  };

  const handleToggleLinkedRepo = async (repoName: string) => {
    if (savingRepos) return;
    const exists = task.repos.includes(repoName);
    const nextRepos = exists
      ? task.repos.filter((item) => item !== repoName)
      : [...task.repos, repoName];
    setSavingRepos(true);
    setActionError('');
    try {
      await onUpdateTask(task.id, { repos: nextRepos });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '更新关联文件夹失败');
    } finally {
      setSavingRepos(false);
    }
  };

  const resolvedLinkedFolders = useMemo(
    () => resolveTaskFolders(task, availableRepos, workbenchRoot),
    [availableRepos, task, workbenchRoot],
  );

  const handleAddFolderPath = async (folderPath: string) => {
    const trimmed = folderPath.trim();
    if (!trimmed) return;
    const norm = (value: string) => {
      const clean = value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
      return /^[a-z]:|^\/\//i.test(clean) ? clean.toLowerCase() : clean;
    };
    const normTarget = norm(trimmed);
    const alreadyExists = resolvedLinkedFolders.some(
      (folder) => norm(folder.path) === normTarget || norm(folder.repoValue) === normTarget,
    );
    if (alreadyExists) {
      throw new Error('该文件夹已关联至当前项目');
    }
    const nextRepos = [...task.repos, trimmed];
    setSavingRepos(true);
    setActionError('');
    try {
      await onUpdateTask(task.id, { repos: nextRepos });
    } finally {
      setSavingRepos(false);
    }
  };

  const handleRemoveFolderValue = async (repoValue: string) => {
    if (savingRepos) return;
    const nextRepos = task.repos.filter((item) => item !== repoValue);
    setSavingRepos(true);
    setActionError('');
    try {
      await onUpdateTask(task.id, { repos: nextRepos });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '移除关联文件夹失败');
    } finally {
      setSavingRepos(false);
    }
  };

  const handleDeleteCurrentTask = async () => {
    if (deletingTask) return;
    setDeletingTask(true);
    setActionError('');
    try {
      await deleteTask(task.id, taskNodeId);
      onClose();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '删除失败');
    } finally {
      setDeletingTask(false);
    }
  };

  const handleCloseProject = async (mode: TaskCloseMode) => {
    if (closingMode) return;
    setClosingMode(mode);
    setActionError('');
    try {
      const result = await closeWorkbenchTask(task.id, mode, taskNodeId);
      await onRefreshTasks();
      onTaskClosed?.(result);
      onClose();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '结项归档失败');
    } finally {
      setClosingMode(null);
    }
  };

  const nodeLabel = nodeNameById.get(taskNodeId) || (isRemoteNode(taskNodeId, selfPeerId) ? taskNodeId : '本机');
  const effectiveActiveTab =
    !isTopLevelProject && (activeTab === 'progress' || activeTab === 'members')
      ? 'overview'
      : activeTab;

  const statusDisplayLabel = useMemo(() => {
    const matched = statusSelectOptions.find((opt) => opt.value === effectiveDrawerStatus);
    return matched?.label ?? (effectiveDrawerStatus === 'archived' ? '已归档' : '进行中');
  }, [effectiveDrawerStatus, statusSelectOptions]);

  const statusPillClass =
    effectiveDrawerStatus === 'in_progress'
      ? 'bg-[color-mix(in_srgb,var(--gba-blue)_15%,transparent)] text-primary dark:text-[var(--gba-blue)]'
      : effectiveDrawerStatus === 'in_review'
        ? 'bg-[var(--gba-warm)] text-[var(--gba-gold-text)]'
        : effectiveDrawerStatus === 'done'
          ? 'bg-emerald-500/15 text-[var(--gba-green)]'
          : 'bg-[var(--surface-active)] text-muted-foreground';

  const leadMember = useMemo(() => {
    const pm = activeMembers.find((m) => m.memberRole.toLowerCase() === 'pm');
    const chosen = pm ?? activeMembers[0] ?? null;
    if (!chosen) return null;
    const normalizedNode = normalizePeerId(chosen.agentNodeId, selfPeerId);
    const key = makeMemberCompositeKey(normalizedNode, chosen.agentId);
    const poolAgent = agentByCompositeKey.get(key) ?? resolveSameNodeEmbeddedAgent(chosen, normalizedNode);
    return {
      agentId: chosen.agentId,
      nodeId: normalizedNode,
      name: poolAgent?.name ?? chosen.agentId,
      sessionId: poolAgent?.sessionId ?? null,
      avatarPokemonId: poolAgent?.avatarPokemonId ?? null,
      agent: poolAgent ?? null,
    };
  }, [activeMembers, agentByCompositeKey, resolveSameNodeEmbeddedAgent, selfPeerId]);

  // Replicated summaries omit filesystem paths. Fetch only the open drawer's owner, never every peer.
  const needsRemoteDocs = isTopLevelProject && !isFriday && !task.taskDir
    && isRemoteNode(taskNodeId, selfPeerId) && !isNodeOffline && !hidden;
  // Retain only the owner's document metadata, without overwriting live task fields with a late response.
  const [remoteDocs, setRemoteDocs] = useState<Pick<ExtendedWorkbenchTask, 'id' | 'nodeId' | 'taskDir' | 'files'> | null>(null);
  useEffect(() => {
    if (!needsRemoteDocs) return;
    let cancelled = false;
    void api.tasks.get(task.id, taskNodeId)
      .then((response) => readApiJson<{ task: ExtendedWorkbenchTask }>(response))
      .then(({ task: owner }) => {
        if (cancelled || owner?.id !== task.id || owner.nodeId !== taskNodeId || owner.parentId
          || !owner.taskDir || !Array.isArray(owner.files)) return;
        setRemoteDocs({ id: owner.id, nodeId: owner.nodeId, taskDir: owner.taskDir, files: owner.files });
      })
      .catch(() => {
        // The peer may have disconnected. Never guess a local path for a remote document.
        if (!cancelled) setRemoteDocs(null);
      });
    return () => { cancelled = true; };
  }, [needsRemoteDocs, task.id, taskNodeId]);

  const documents = needsRemoteDocs && remoteDocs?.id === task.id && remoteDocs.nodeId === taskNodeId
    ? remoteDocs : task;
  const rootDocFiles = useMemo(() => {
    const isCoordinator = isCoordinatorTaskId(task.id);
    const seenPaths = new Set<string>();
    const filtered = (documents.files ?? []).filter((file) => {
      const normalizedRel = (file.relativePath || file.name || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '');
      if (!normalizedRel || normalizedRel.includes('/')) return false;
      const lowerName = (file.name || normalizedRel).toLowerCase();
      if (lowerName === 'task.yaml') return false;
      if (!isCoordinator && lowerName === 'agents.md') return false;
      const pathKey = /^[a-z]:[\\/]/i.test(file.path) ? normalizePathKey(file.path) : file.path;
      if (!pathKey || seenPaths.has(pathKey)) return false;
      seenPaths.add(pathKey);
      return true;
    });
    const getRank = (name: string) => {
      const lower = name.toLowerCase();
      if (lower === 'readme.md') return 0;
      if (name === 'memory.md') return 1;
      if (lower === 'summary.md') return 2;
      return 3;
    };
    return filtered.sort((a, b) => getRank(a.name) - getRank(b.name) || a.name.localeCompare(b.name, 'zh-CN'));
  }, [documents.files, task.id]);

  const subtaskTerminalTarget = useMemo(() => {
    if (isTopLevelProject) return null;
    const assigneeKey = resolveAssigneeCompositeValue(
      task.assigneeAgentId,
      task.assigneeNodeId,
      taskNodeId,
      selfPeerId,
    );
    const assignedAgent = assigneeKey ? agentByCompositeKey.get(assigneeKey) : undefined;
    if (assignedAgent?.sessionId) {
      return {
        kind: 'open' as const,
        session: {
          provider: (assignedAgent.provider || 'agy') as LLMProvider,
          id: assignedAgent.sessionId,
          label: assignedAgent.name,
        },
        nodeId: assignedAgent.nodeId || taskNodeId,
      };
    }
    if (task.sessions[0]) {
      return {
        kind: 'open' as const,
        session: task.sessions[0],
        nodeId: taskNodeId,
      };
    }
    if (assignedAgent) {
      return {
        kind: 'launch' as const,
        agent: assignedAgent,
        nodeId: assignedAgent.nodeId || taskNodeId,
      };
    }
    return null;
  }, [agentByCompositeKey, isTopLevelProject, selfPeerId, task.assigneeAgentId, task.assigneeNodeId, task.sessions, taskNodeId]);

  // Count bound members excluding the leading empty ("未指派") option so up to 6 members (7 total rows + group header)
  // pass `menuMaxHeight={420}` to FridaySelect (never overriding max-height via `!max-h-*`), letting FridaySelect
  // flip upward and clamp strictly to real viewport space on short viewports like 1280×720 / 1280×600.
  const subtaskAssigneeMenuClass =
    'p-3.5 [&_[role=option]]:min-h-[42px] [&_[role=option]]:text-[14px] [&_[role=option]]:pl-7';
  const subtaskAssigneeMenuMaxHeight = assigneeOptions.length <= 6 ? 420 : 360;

  const descriptionLines = useMemo(() => {
    const raw = (task.description ?? '').trim();
    if (!raw) return { proseLines: [] as string[], checklist: [] as Array<{ checked: boolean; text: string }> };
    const proseLines: string[] = [];
    const checklist: Array<{ checked: boolean; text: string }> = [];
    for (const line of raw.split(/\r?\n/)) {
      const match = /^\s*[-*]\s+\[([ xX])\]\s+(.+)$/.exec(line);
      if (match) {
        checklist.push({ checked: match[1].toLowerCase() === 'x', text: match[2].trim() });
      } else {
        proseLines.push(line);
      }
    }
    return { proseLines, checklist };
  }, [task.description]);

  const projectGroupTargetId = isTopLevelProject ? task.id : (parentTask?.id ?? task.id);

  if (hidden) {
    return null;
  }

  return (
    <div
      data-escape-layer
      data-overlay-managed="true"
      data-overlay-kind="dialog"
      data-testid="task-detail-drawer-backdrop"
      className="fixed top-0 left-0 z-[9400] flex flex-col bg-[var(--surface-chat)] text-foreground md:left-[44px]"
      style={{
        bottom: 'var(--friday-companion-inset-bottom, 0px)',
        right: 'var(--friday-companion-inset-right, 0px)',
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`任务详情：${task.title}`}
        data-testid="task-detail-drawer"
        data-summary-page="project"
        className="flex h-full w-full flex-col overflow-hidden"
      >
        {/* Full-Page Top Bar (`66px` matching 033 / 042) */}
        <header className="flex h-[66px] shrink-0 items-center justify-between gap-4 border-b border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-[26px]">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <button
              type="button"
              data-testid="task-detail-back-btn"
              aria-label="返回"
              onClick={handleBackAction}
              className="inline-flex shrink-0 items-center gap-1.5 text-[14px] font-medium text-primary transition-opacity hover:opacity-80"
            >
              <ArrowLeft className="h-4 w-4 shrink-0" />
              <span>{isTopLevelProject ? (backLabel || '工作台') : '项目进度'}</span>
            </button>

            <span aria-hidden="true" className="text-muted-foreground/50">/</span>

            {parentTask && (
              <div className="flex shrink-0 items-center gap-1.5 text-[14px] text-muted-foreground">
                <button
                  type="button"
                  data-testid="task-detail-parent-breadcrumb"
                  onClick={() => (onReturnToParent ? onReturnToParent() : onSelectTask(parentTask.id))}
                  className="max-w-[180px] truncate rounded-sm px-1 py-0.5 text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
                >
                  {parentTask.title}
                </button>
                <span aria-hidden="true" className="opacity-50">/</span>
              </div>
            )}

            <ImeInput
              type="text"
              aria-label="编辑任务标题"
              disabled={isNodeOffline}
              value={titleDraft}
              onValueChange={setTitleDraft}
              onBlur={() => void handleCommitTitle()}
              onEnter={(event) => {
                event.currentTarget.blur();
              }}
              className="min-w-0 flex-1 rounded-sm border border-transparent bg-transparent px-1.5 py-0.5 text-[15px] font-semibold text-foreground transition-colors hover:bg-[var(--surface-hover)] focus:border-primary/60 focus:bg-[var(--surface-bubble)] focus:outline-none disabled:cursor-default disabled:hover:bg-transparent"
            />
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            {isTopLevelProject && (
              <>
                <FridaySelect
                  ariaLabel="切换详情状态"
                  data-testid="drawer-status-select"
                  size="sm"
                  disabled={isNodeOffline}
                  value={effectiveDrawerStatus}
                  options={statusSelectOptions}
                  onChange={(nextValue) => void onUpdateTaskStatus(task.id, nextValue as BoardTaskStatus)}
                />

                <FridaySelect
                  ariaLabel="切换优先级"
                  data-testid="drawer-priority-select"
                  size="sm"
                  disabled={isNodeOffline}
                  value={task.priority}
                  options={prioritySelectOptions}
                  onChange={(nextValue) =>
                    void onUpdateTask(task.id, { priority: nextValue as WorkbenchTaskPriority })
                  }
                />
              </>
            )}

            {!isTopLevelProject && subtaskTerminalTarget && (
              <button
                type="button"
                data-testid="drawer-subtask-companion-terminal"
                disabled={isNodeOffline}
                onClick={() => {
                  const preferredRepo = task.repos[0] ?? parentTask?.repos[0];
                  if (subtaskTerminalTarget.kind === 'open') {
                    workspaceActions.openTaskSession(
                      subtaskTerminalTarget.session,
                      preferredRepo,
                      task.id,
                      subtaskTerminalTarget.nodeId,
                    );
                  } else {
                    workspaceActions.launchTaskTerminal({
                      taskId: task.id,
                      ...(preferredRepo ? { repoName: preferredRepo } : {}),
                      provider: (subtaskTerminalTarget.agent.provider || 'agy') as LLMProvider,
                      nodeId: subtaskTerminalTarget.nodeId,
                      agentId: subtaskTerminalTarget.agent.id,
                      cwd: subtaskTerminalTarget.agent.workspaceDir,
                      label: subtaskTerminalTarget.agent.name,
                    });
                  }
                }}
                className="friday-gba-btn-secondary inline-flex h-9 items-center gap-1.5 px-3.5 text-[14px] font-medium disabled:opacity-45"
              >
                <PixelTerminalIcon className="h-3.5 w-3.5" />
                <span>查看终端</span>
              </button>
            )}

            {!isFriday && (
              <div ref={moreMenuRef} className="relative">
                <button
                  ref={moreMenuBtnRef}
                  type="button"
                  data-testid="task-detail-more-btn"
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
                    data-overlay-managed="true"
                    data-overlay-kind="popover"
                    data-testid="task-detail-more-menu"
                    className="friday-gba-menu friday-gba-step-enter absolute right-0 top-full z-[9500] mt-1.5 min-w-[168px] p-2.5"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="drawer-delete-task-btn"
                      disabled={isNodeOffline}
                      title={isNodeOffline ? '离线只读' : undefined}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setClosePanelOpen(false);
                        setDeleteConfirmOpen(true);
                      }}
                      className="flex min-h-[38px] w-full items-center gap-2 rounded-sm px-3 text-left text-[14px] font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      <Trash2 className="h-3.5 w-3.5 shrink-0" />
                      <span>{isTopLevelProject ? '删除项目' : '删除子任务'}</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </header>

        {isNodeOffline && (
          <div
            data-testid="drawer-offline-readonly-banner"
            className="shrink-0 border-b border-[var(--gba-gold-fill)] bg-[var(--gba-warm)] px-6 py-1.5 text-[12px] font-medium text-[var(--gba-gold-text)]"
          >
            离线只读 · 该项目所属机器当前离线，可浏览本地镜像与成员/子任务，上线后恢复编辑。
          </div>
        )}

        {actionError && (
          <div role="alert" className="shrink-0 border-b border-[var(--surface-hairline)] bg-destructive/10 px-6 py-1.5 text-xs text-destructive">
            {actionError}
          </div>
        )}

        {/* Full-Page 2-Column GBA Summary Body: 1240px centered, 320px left card + 62px gap + 858px right column */}
        <div
          ref={bodyScrollRef}
          onScroll={(event) => {
            if (isTopLevelProject && effectiveActiveTab === 'progress') {
              const nextTop = event.currentTarget.scrollTop;
              progressScrollTopRef.current = nextTop;
              onProgressStateChange?.({
                onlyIncomplete: onlyIncompleteSubtasks,
                newSubtaskTitle,
                newSubtaskAssignee,
                scrollTop: nextTop,
              });
            }
          }}
          className="min-h-0 flex-1 overflow-y-auto px-6 py-9"
        >
          <div className="mx-auto grid w-full max-w-[1240px] grid-cols-1 gap-[62px] lg:grid-cols-[320px_minmax(0,1fr)]">
            {/* Left Fixed Identity Card (320px, 26px padding) */}
            <aside className="friday-gba-card flex flex-col self-start p-[26px]">
              {isTopLevelProject ? (
                <>
                  {/* 033: Team preview / Project emblem trigger */}
                  <div className="flex items-start">
                    <button
                      type="button"
                      data-testid="task-detail-change-avatar"
                      aria-label="更换项目头像"
                      title={isNodeOffline ? '离线只读' : '点击更换项目/项目群头像'}
                      disabled={savingAvatar || isNodeOffline}
                      onClick={() => {
                        if (isNodeOffline) return;
                        setActionError('');
                        setAvatarPickerOpen(true);
                      }}
                      className="group/avatar relative inline-flex shrink-0 cursor-pointer items-center justify-center rounded-sm transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 disabled:cursor-wait disabled:opacity-70"
                    >
                      {activeMembers.length > 0 && !currentProjectAvatar ? (
                        <div className="grid grid-cols-2 gap-0.5">
                          {activeMembers.slice(0, 4).map((member) => {
                            const normalizedNode = normalizePeerId(member.agentNodeId, selfPeerId);
                            const mKey = makeMemberCompositeKey(normalizedNode, member.agentId);
                            const mAgent =
                              agentByCompositeKey.get(mKey) ?? resolveSameNodeEmbeddedAgent(member, normalizedNode);
                            return (
                              <PokemonAvatar
                                key={`${member.agentNodeId}:${member.agentId}`}
                                taskId={member.agentId}
                                nodeId={member.agentNodeId}
                                sessionId={mAgent?.sessionId}
                                label={mAgent?.name ?? member.agentId}
                                spec={resolveTaskAgentDisplaySpec(mAgent, displayAvatarOptions)}
                                size="xs"
                                boxClassName="h-5 w-5"
                              />
                            );
                          })}
                        </div>
                      ) : (
                        <ProjectAvatar
                          avatar={currentProjectAvatar}
                          seed={task.id}
                          size="md"
                          label={task.title}
                        />
                      )}
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute -bottom-1 -right-1 flex h-4 w-4 items-center justify-center rounded-sm border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] text-muted-foreground opacity-0 shadow-sm transition-opacity group-hover/avatar:opacity-100 group-focus-visible/avatar:opacity-100"
                      >
                        {savingAvatar ? (
                          <PixelBusyMatrix className="h-2.5 w-2.5" />
                        ) : (
                          <Pencil className="h-2.5 w-2.5" />
                        )}
                      </span>
                    </button>
                  </div>

                  {/* Chinese Project Title */}
                  <h2 className="mt-3 text-[20px] font-semibold leading-snug text-foreground">
                    {task.title}
                  </h2>

                  {/* Status chip + Node name */}
                  <div className="mt-2 flex items-center gap-2.5">
                    <span className={`inline-flex items-center rounded-sm px-2 py-0.5 text-[12px] font-medium leading-none ${statusPillClass}`}>
                      {statusDisplayLabel}
                    </span>
                    <span className="truncate text-[13px] text-muted-foreground" title={nodeLabel}>
                      {nodeLabel}
                    </span>
                  </div>

                  {/* Structured Meta Rows: 负责人 / 仓库 / 已完成 */}
                  <div className="mt-4 divide-y divide-[var(--surface-hairline)] text-[14px]">
                    <div className="flex min-h-[42px] items-center justify-between gap-2 py-1.5">
                      <span className="text-muted-foreground">负责人</span>
                      {leadMember ? (
                        <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                          <PokemonAvatar
                            taskId={leadMember.agentId}
                            nodeId={leadMember.nodeId}
                            sessionId={leadMember.sessionId}
                            label={leadMember.name}
                            spec={resolveTaskAgentDisplaySpec(leadMember.agent, displayAvatarOptions)}
                            size="xs"
                            boxClassName="h-6 w-6"
                          />
                          <span className="truncate">{leadMember.name}</span>
                        </span>
                      ) : (
                        <span className="text-muted-foreground">未指定</span>
                      )}
                    </div>

                    <div className="flex min-h-[42px] items-center justify-between gap-2 py-1.5">
                      <span className="shrink-0 text-muted-foreground">文件夹</span>
                      <button
                        type="button"
                        data-testid="drawer-meta-folders-btn"
                        onClick={() => setActiveTab('artifacts')}
                        className="min-w-0 truncate font-mono text-[13px] text-foreground transition-colors hover:text-primary"
                        title={
                          resolvedLinkedFolders.length > 0
                            ? resolvedLinkedFolders.map((folder) => folder.path).join('\n')
                            : '未关联文件夹'
                        }
                      >
                        {resolvedLinkedFolders.length > 0
                          ? resolvedLinkedFolders.map((folder) => folder.name || getRepoDisplayLabel(folder.repoValue)).join(', ')
                          : '—'}
                      </button>
                    </div>

                    <div className="flex min-h-[42px] items-center justify-between gap-2 py-1.5">
                      <span className="text-muted-foreground">已完成</span>
                      <span className="font-pixel text-[13px] tabular-nums text-[var(--gba-gold-text)]">
                        {subtasks.length > 0 ? `${doneSubtasks} / ${subtasks.length}` : '—'}
                      </span>
                    </div>
                  </div>

                  {/* Primary + Edit side-by-side (2 cols) */}
                  <div className="mt-5 grid grid-cols-2 gap-2.5">
                    {groupChat && (
                      <button
                        type="button"
                        data-testid="drawer-open-project-group"
                        onClick={() => {
                          void openProjectGroupChatChannel(groupChat, projectGroupTargetId, taskNodeId);
                          onClose();
                        }}
                        className="friday-gba-btn-primary inline-flex h-10 items-center justify-center text-[14px] font-medium"
                      >
                        项目群
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="drawer-edit-project-btn"
                      disabled={isNodeOffline}
                      onClick={() => {
                        setActiveTab('overview');
                        setEditingDescription(true);
                      }}
                      className={`friday-gba-btn-secondary inline-flex h-10 items-center justify-center text-[14px] font-medium disabled:cursor-not-allowed disabled:opacity-45 ${
                        groupChat ? '' : 'col-span-2'
                      }`}
                    >
                      编辑
                    </button>
                  </div>

                  {/* Standalone Archive / Restore + Delete Confirm (triggered from ⋯ menu) */}
                  {!isFriday && (
                    <div className="mt-2">
                      <TaskFooterActions
                        taskId={task.id}
                        taskTitle={task.title}
                        isTopLevelProject={isTopLevelProject}
                        safeStatus={safeStatus}
                        deleteConfirmOpen={deleteConfirmOpen}
                        deletingTask={deletingTask}
                        closePanelOpen={closePanelOpen}
                        closingMode={closingMode}
                        readOnly={isNodeOffline}
                        onOpenDeleteConfirm={() => {
                          setClosePanelOpen(false);
                          setDeleteConfirmOpen(true);
                        }}
                        onCancelDeleteConfirm={() => setDeleteConfirmOpen(false)}
                        onConfirmDelete={() => void handleDeleteCurrentTask()}
                        onOpenClosePanel={() => {
                          setDeleteConfirmOpen(false);
                          setClosePanelOpen(true);
                        }}
                        onCancelClosePanel={() => setClosePanelOpen(false)}
                        onCloseProject={(mode) => void handleCloseProject(mode)}
                        onRestoreArchived={(id) => void onUpdateTaskStatus(id, 'in_progress')}
                      />
                    </div>
                  )}
                </>
              ) : (
                <>
                  {/* 042: Subtask Identity Card */}
                  <div className="font-pixel text-[14px] uppercase tracking-wider text-[var(--gba-gold-text)]">
                    TASK
                  </div>
                  <h2 className="mt-2 text-[20px] font-semibold leading-snug text-foreground">
                    {task.title}
                  </h2>

                  <div className="mt-4 divide-y divide-[var(--surface-hairline)] text-[14px]">
                    <div className="flex min-h-[42px] items-center justify-between gap-2 py-1.5">
                      <span className="shrink-0 text-muted-foreground">状态</span>
                      <FridaySelect
                        ariaLabel="切换详情状态"
                        data-testid="drawer-status-select"
                        size="sm"
                        disabled={isNodeOffline}
                        value={effectiveDrawerStatus}
                        options={statusSelectOptions}
                        onChange={(nextValue) => void onUpdateTaskStatus(task.id, nextValue as BoardTaskStatus)}
                      />
                    </div>

                    <div className="flex min-h-[42px] items-center justify-between gap-2 py-1.5">
                      <span className="shrink-0 text-muted-foreground">优先级</span>
                      <FridaySelect
                        ariaLabel="切换优先级"
                        data-testid="drawer-priority-select"
                        size="sm"
                        disabled={isNodeOffline}
                        value={task.priority}
                        options={prioritySelectOptions}
                        onChange={(nextValue) =>
                          void onUpdateTask(task.id, { priority: nextValue as WorkbenchTaskPriority })
                        }
                      />
                    </div>

                    <div className="flex min-h-[42px] items-center justify-between gap-2 py-1.5">
                      <span className="shrink-0 text-muted-foreground">负责人</span>
                      <FridaySelect
                        ariaLabel="指派当前子任务负责人"
                        data-testid="drawer-task-assignee-select"
                        size="sm"
                        disabled={isNodeOffline}
                        value={resolveAssigneeCompositeValue(
                          task.assigneeAgentId,
                          task.assigneeNodeId,
                          taskNodeId,
                          selfPeerId,
                        )}
                        options={taskAssigneeSelectOptions}
                        menuMaxHeight={subtaskAssigneeMenuMaxHeight}
                        menuClassName={subtaskAssigneeMenuClass}
                        onChange={(nextValue) =>
                          void onUpdateTask(task.id, decodeAssigneeCompositeValue(nextValue))
                        }
                      />
                    </div>

                    {parentTask && (
                      <div className="flex min-h-[42px] items-center justify-between gap-2 py-1.5">
                        <span className="shrink-0 text-muted-foreground">所属项目</span>
                        <button
                          type="button"
                          data-testid="task-detail-parent-link"
                          onClick={() => (onReturnToParent ? onReturnToParent() : onSelectTask(parentTask.id))}
                          className="inline-flex min-w-0 items-center gap-1 text-[13px] font-medium text-foreground transition-colors hover:text-primary"
                        >
                          <span className="truncate">{parentTask.title}</span>
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="mt-5 grid grid-cols-2 gap-2.5">
                    {groupChat && (
                      <button
                        type="button"
                        data-testid="drawer-open-project-group"
                        onClick={() => {
                          void openProjectGroupChatChannel(groupChat, projectGroupTargetId, taskNodeId);
                          onClose();
                        }}
                        className="friday-gba-btn-primary inline-flex h-10 items-center justify-center text-[14px] font-medium"
                      >
                        项目群
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="drawer-edit-project-btn"
                      disabled={isNodeOffline}
                      onClick={() => {
                        setActiveTab('overview');
                        setEditingDescription(true);
                      }}
                      className={`friday-gba-btn-secondary inline-flex h-10 items-center justify-center text-[14px] font-medium disabled:cursor-not-allowed disabled:opacity-45 ${
                        groupChat ? '' : 'col-span-2'
                      }`}
                    >
                      编辑
                    </button>
                  </div>

                  {deleteConfirmOpen && (
                    <div className="mt-3">
                      <TaskFooterActions
                        taskId={task.id}
                        taskTitle={task.title}
                        isTopLevelProject={false}
                        safeStatus={safeStatus}
                        deleteConfirmOpen={deleteConfirmOpen}
                        deletingTask={deletingTask}
                        closePanelOpen={false}
                        closingMode={null}
                        readOnly={isNodeOffline}
                        onOpenDeleteConfirm={() => setDeleteConfirmOpen(true)}
                        onCancelDeleteConfirm={() => setDeleteConfirmOpen(false)}
                        onConfirmDelete={() => void handleDeleteCurrentTask()}
                        onOpenClosePanel={() => undefined}
                        onCancelClosePanel={() => undefined}
                        onCloseProject={() => undefined}
                        onRestoreArchived={() => undefined}
                      />
                    </div>
                  )}
                </>
              )}
            </aside>

            {/* Right 4-Tab Content Area (858px): 说明 | 进度 | 产物 | 成员 */}
            <div className="flex min-w-0 flex-col">
              <div
                role="tablist"
                aria-label="项目详情页签"
                className="flex min-h-[51px] items-center gap-[26px] border-b border-[var(--surface-divider)]"
              >
                {(
                  [
                    { id: 'overview', label: '说明', show: true },
                    {
                      id: 'progress',
                      label: '进度',
                      badge: subtasks.length > 0 ? `${doneSubtasks}/${subtasks.length}` : undefined,
                      gold: true,
                      show: isTopLevelProject,
                    },
                    { id: 'artifacts', label: '产物', show: true },
                    {
                      id: 'members',
                      label: '成员',
                      badge: activeMembers.length > 0 ? String(activeMembers.length) : undefined,
                      gold: false,
                      show: isTopLevelProject,
                    },
                  ] as const
                )
                  .filter((tab) => tab.show)
                  .map((tab) => {
                    const isActive = effectiveActiveTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        data-testid={`task-summary-tab-${tab.id}`}
                        onClick={() => setActiveTab(tab.id)}
                        className={`relative inline-flex h-[51px] items-center gap-1.5 text-[15px] transition-colors ${
                          isActive
                            ? 'font-semibold text-foreground after:absolute after:bottom-0 after:left-0 after:right-0 after:h-[3px] after:bg-primary'
                            : 'font-normal text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        <span>{tab.label}</span>
                        {'badge' in tab && tab.badge && (
                          <span
                            className={
                              tab.gold
                                ? 'font-pixel text-[11px] tabular-nums text-[var(--gba-gold-text)]'
                                : 'text-[12px] tabular-nums text-muted-foreground'
                            }
                          >
                            {tab.badge}
                          </span>
                        )}
                      </button>
                    );
                  })}
              </div>

              <div className="py-5">
                {/* Tab 1: 说明 */}
                {effectiveActiveTab === 'overview' && (
                  <div className="space-y-5">
                    <section data-testid="drawer-description-section" className="space-y-2.5">
                      <h3 className="text-[18px] font-semibold text-foreground">工作目标</h3>

                      {editingDescription ? (
                        <div className="space-y-2.5">
                          <ImeTextarea
                            aria-label="编辑任务描述"
                            rows={6}
                            autoFocus
                            value={descriptionDraft}
                            onValueChange={(nextValue) => {
                              setDescriptionDraft(nextValue);
                              if (descriptionDiscardConfirm) setDescriptionDiscardConfirm(false);
                            }}
                            placeholder="添加描述…"
                            className="friday-gba-input w-full px-3.5 py-2.5 text-[15px] leading-[1.8]"
                          />
                          {descriptionDiscardConfirm && (
                            <div
                              data-testid="drawer-description-discard-confirm"
                              role="alert"
                              className="flex flex-wrap items-center justify-between gap-2 rounded-sm bg-[var(--gba-warm)] px-3 py-2 text-[12px] text-[var(--gba-gold-text)]"
                            >
                              <span>有未保存的说明修改，确认放弃吗？</span>
                              <div className="flex shrink-0 items-center gap-1.5">
                                <button
                                  type="button"
                                  data-testid="drawer-description-keep-editing"
                                  onClick={() => setDescriptionDiscardConfirm(false)}
                                  className="friday-gba-btn-secondary h-7 px-2.5 text-[12px]"
                                >
                                  继续编辑
                                </button>
                                <button
                                  type="button"
                                  data-testid="drawer-description-confirm-discard"
                                  onClick={() => {
                                    setDescriptionDiscardConfirm(false);
                                    setDescriptionDraft(task.description ?? '');
                                    setEditingDescription(false);
                                  }}
                                  className="inline-flex h-7 items-center rounded-sm bg-destructive px-2.5 text-[12px] font-medium text-destructive-foreground hover:opacity-90"
                                >
                                  放弃修改
                                </button>
                              </div>
                            </div>
                          )}
                          <div className="flex justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setDescriptionDiscardConfirm(false);
                                setDescriptionDraft(task.description ?? '');
                                setEditingDescription(false);
                              }}
                              className="friday-gba-btn-secondary h-9 px-4 text-[14px]"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              disabled={savingDescription}
                              onClick={() => void handleSaveDescription()}
                              className="friday-gba-btn-primary h-9 px-4 text-[14px] font-medium disabled:opacity-50"
                            >
                              {savingDescription ? '保存中…' : '保存'}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={isNodeOffline}
                          onClick={() => {
                            if (!isNodeOffline) setEditingDescription(true);
                          }}
                          className="block w-full rounded-sm py-1 text-left text-[15px] leading-[1.8] text-foreground/90 transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-default disabled:hover:bg-transparent"
                        >
                          {task.description?.trim() ? (
                            <span className="whitespace-pre-wrap">
                              {descriptionLines.proseLines.join('\n').trim() || task.description.trim()}
                            </span>
                          ) : (
                            <span className="text-muted-foreground/70">添加描述…</span>
                          )}
                        </button>
                      )}
                    </section>

                    {!editingDescription && descriptionLines.checklist.length > 0 && (
                      <section className="space-y-1.5">
                        <h4 className="text-[16px] font-semibold text-foreground">验收要点</h4>
                        <div className="divide-y divide-[var(--surface-hairline)]">
                          {descriptionLines.checklist.map((item, idx) => (
                            <div
                              key={`${idx}-${item.text}`}
                              className="flex min-h-[44px] items-center gap-2.5 text-[14.5px] text-foreground/90"
                            >
                              <span
                                aria-hidden="true"
                                className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[2px] border text-[11px] ${
                                  item.checked
                                    ? 'border-primary bg-primary/15 text-primary'
                                    : 'border-muted-foreground/45 text-transparent'
                                }`}
                              >
                                ✓
                              </span>
                              <span className={item.checked ? 'text-muted-foreground line-through' : ''}>
                                {item.text}
                              </span>
                            </div>
                          ))}
                        </div>
                      </section>
                    )}

                    {rootDocFiles.length > 0 && (
                      <section data-testid="drawer-overview-docs" className="space-y-1 pt-2">
                        <h4 className="min-h-[36px] text-[18px] font-semibold leading-9 text-foreground">
                          项目文档
                        </h4>
                        <div className="divide-y divide-[var(--surface-hairline)]">
                          {rootDocFiles.map((file) => (
                            <button
                              key={file.path}
                              type="button"
                              disabled={isNodeOffline}
                              title={isNodeOffline ? '节点离线，暂不支持打开远端文件' : file.relativePath || file.name}
                              onClick={() => workspaceActions.openTaskFile(file.path, taskNodeId)}
                              className="flex min-h-[49px] w-full items-center justify-between gap-3 px-1.5 text-left text-[14.5px] text-foreground transition-colors hover:bg-[var(--surface-hover)]"
                            >
                              <span className="inline-flex min-w-0 items-center gap-2.5">
                                <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                                <span className="truncate font-mono">{file.name}</span>
                              </span>
                              <span className="inline-flex shrink-0 items-center gap-1 text-[13px] text-muted-foreground">
                                <span>打开</span>
                                <ChevronRight className="h-4 w-4" />
                              </span>
                            </button>
                          ))}
                        </div>
                      </section>
                    )}
                  </div>
                )}

                {/* Tab 2: 进度 */}
                {effectiveActiveTab === 'progress' && isTopLevelProject && (
                  <TaskSubtasksSection
                    parentRepos={task.repos}
                    subtasks={subtasks}
                    doneSubtasks={doneSubtasks}
                    activeNodeId={taskNodeId}
                    selfPeerId={selfPeerId}
                    agentByCompositeKey={agentByCompositeKey}
                    agentById={agentById}
                    subtaskStatusOptions={subtaskStatusOptions}
                    subtaskAssigneeSelectOptions={taskAssigneeSelectOptions}
                    newSubtaskAssigneeOptions={newSubtaskAssigneeOptions}
                    newSubtaskTitle={newSubtaskTitle}
                    newSubtaskAssignee={newSubtaskAssignee}
                    addingSubtask={addingSubtask}
                    readOnly={isNodeOffline}
                    onlyIncomplete={onlyIncompleteSubtasks}
                    onOnlyIncompleteChange={setOnlyIncompleteSubtasks}
                    focusedSubtaskId={focusedSubtaskId}
                    onFocusedSubtaskHandled={onFocusedSubtaskHandled}
                    workspaceActions={workspaceActions}
                    onSelectTask={onSelectTask}
                    onUpdateTaskStatus={onUpdateTaskStatus}
                    onUpdateSubtaskAssignee={(childId, assignee) => onUpdateTask(childId, assignee)}
                    onNewSubtaskTitleChange={setNewSubtaskTitle}
                    onNewSubtaskAssigneeChange={setNewSubtaskAssignee}
                    onCreateSubtask={(event) => void handleCreateSubtask(event)}
                  />
                )}

                {/* Tab 3: 产物 */}
                {effectiveActiveTab === 'artifacts' && (
                  <TaskArtifactsSection
                    task={documents === task ? task : { ...task, taskDir: documents.taskDir }}
                    rootDocFiles={rootDocFiles}
                    taskNodeId={taskNodeId}
                    isTopLevelProject={isTopLevelProject}
                    availableRepos={availableRepos}
                    workbenchRoot={workbenchRoot}
                    repoGitSummaries={repoGitSummaries}
                    editingRepos={editingRepos}
                    savingRepos={savingRepos}
                    readOnly={isNodeOffline}
                    workspaceActions={workspaceActions}
                    onToggleEditRepos={() => setEditingRepos((prev) => !prev)}
                    onToggleLinkedRepo={(repoName) => void handleToggleLinkedRepo(repoName)}
                    onOpenAddFolder={() => setFolderPickerOpen(true)}
                    onRemoveFolder={(repoValue) => void handleRemoveFolderValue(repoValue)}
                    onOpenRepoByName={(repoName) => {
                      onOpenRepoByName(repoName);
                      onClose();
                    }}
                    onOpenDirectory={(target) => {
                      onOpenDirectory(target);
                      onClose();
                    }}
                  />
                )}

                {/* Tab 4: 成员 */}
                {effectiveActiveTab === 'members' && isTopLevelProject && (
                  <TaskMembersSection
                    activeMembers={activeMembers}
                    loadingMembers={loadingMembers}
                    addMemberOpen={addMemberOpen}
                    memberActionBusy={memberActionBusy}
                    unboundAgentsCount={unboundAgents.length}
                    unboundAgentOptions={unboundAgentOptions}
                    agentByCompositeKey={agentByCompositeKey}
                    agentById={agentById}
                    nodeNameById={nodeNameById}
                    selfPeerId={selfPeerId}
                    isNodeOffline={checkNodeOffline}
                    busySessionIds={busySessionIds}
                    canStartDm={Boolean(groupChat)}
                    readOnly={isNodeOffline}
                    onToggleAddMember={handleOpenAddMember}
                    onBindMember={(key) => void handleBindMember(key)}
                    onToggleMemberPm={(member) => void handleToggleMemberPm(member)}
                    onOpenMemberTerminal={handleOpenMemberTerminal}
                    onStartMemberDm={(member) => void handleStartMemberDm(member)}
                    onUnbindMember={(member) => void handleUnbindMember(member)}
                  />
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {folderPickerOpen && (
        <FolderPickerModal
          mode="attach"
          nodeId={taskNodeId}
          nodeLabel={nodes.length > 1 ? nodeLabel : undefined}
          selfPeerId={selfPeerId}
          existingPaths={resolvedLinkedFolders.map((folder) => folder.path)}
          onClose={() => setFolderPickerOpen(false)}
          onConfirm={async ({ folderPath }) => {
            await handleAddFolderPath(folderPath);
          }}
        />
      )}

      {isTopLevelProject && (
        <PokemonAvatarPickerModal
          open={avatarPickerOpen}
          title={`更换项目「${task.title}」的头像`}
          mode="project"
          currentProjectAvatar={currentProjectAvatar}
          projectSeed={task.id}
          onSelectProjectAvatar={handleSelectProjectAvatar}
          onClose={() => setAvatarPickerOpen(false)}
        />
      )}
    </div>
  );
}
