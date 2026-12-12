import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowLeft, MessageSquare, Pencil } from 'lucide-react';

import {
  PokemonAvatar,
  PokemonAvatarPickerModal,
  ProjectAvatar,
  useGroupChatOptional,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { TaskArtifactsSection } from '@/modules/tasks/components/TaskArtifactsSection';
import { TaskFooterActions } from '@/modules/tasks/components/TaskFooterActions';
import { TaskMembersSection } from '@/modules/tasks/components/TaskMembersSection';
import { TaskSubtasksSection } from '@/modules/tasks/components/TaskSubtasksSection';
import { openProjectGroupChatChannel } from '@/modules/tasks/projectContextMenu';
import {
  useTasks,
  type RepoGitSummary,
  type TaskRepoDrawerTarget,
  type TaskWorkspaceActions,
} from '@/modules/tasks/context/TasksContext';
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
  makeMemberCompositeKey,
  normalizeBoardTaskStatus,
  parseMemberCompositeKey,
  resolveAssigneeCompositeValue,
  resolvePokemonSpecById,
  unbindTaskMember,
  type BoardTaskStatus,
  type CloseTaskResult,
  type ExtendedWorkbenchTask,
  type TaskAgentRecord,
  type TaskCloseMode,
  type TaskProjectMemberRecord,
} from '@/modules/tasks/utils/taskBoardApi';
import { authenticatedFetch, readApiJson, subscribeAgentsSnapshot } from '@/shared/api';
import {
  COORDINATOR_TASK_ID,
  formatPlatformBadge,
  isRemoteNode,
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
  PixelBusyMatrix,
  type FridaySelectOption,
} from '@/shared/ui';

type TaskDetailDrawerProps = {
  task: ExtendedWorkbenchTask;
  parentTask?: ExtendedWorkbenchTask | null;
  subtasks: ExtendedWorkbenchTask[];
  availableAgents: TaskAgentRecord[];
  availableRepos: WorkbenchRepoInfo[];
  workbenchRoot: string;
  activeNodeId: string;
  activeRepoDrawer: TaskRepoDrawerTarget | null;
  repoGitSummaries: Record<string, RepoGitSummary>;
  busySessionIds: ReadonlySet<string>;
  workspaceActions: TaskWorkspaceActions;
  onClose: () => void;
  onSelectTask: (taskId: string) => void;
  onToggleRepoByName: (repoName: string) => void;
  onToggleRepoDrawer: (target: TaskRepoDrawerTarget) => void;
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
};

const PRIORITY_OPTIONS: ReadonlyArray<{ value: WorkbenchTaskPriority; label: string; dotClass: string }> = [
  { value: 'high', label: '高优先级', dotClass: 'bg-rose-500' },
  { value: 'medium', label: '中优先级', dotClass: 'bg-amber-500' },
  { value: 'low', label: '低优先级', dotClass: 'bg-slate-400' },
];

function readTaskAvatar(task: ExtendedWorkbenchTask): string | null {
  const raw = (task as { avatar?: string | null }).avatar;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

/** Right-side 460px ticket/project detail drawer styled with FRIDAY pixel dark aesthetics. */
export default function TaskDetailDrawer({
  task,
  parentTask = null,
  subtasks,
  availableAgents,
  availableRepos,
  workbenchRoot,
  activeNodeId,
  activeRepoDrawer,
  repoGitSummaries,
  busySessionIds,
  workspaceActions,
  onClose,
  onSelectTask,
  onToggleRepoByName,
  onToggleRepoDrawer,
  onUpdateTask,
  onUpdateTaskStatus,
  onCreateSubtask,
  onRefreshTasks,
  onTaskClosed,
}: TaskDetailDrawerProps) {
  const groupChat = useGroupChatOptional();
  const { deleteTask } = useTasks();
  const { selfPeerId, nodes, isNodeOffline: checkNodeOffline } = useNodes();
  const safeStatus = normalizeBoardTaskStatus(task.status);
  const isTopLevelProject = !task.parentId;
  const isFriday = task.id === COORDINATOR_TASK_ID;
  // Always route drawer mutations by the owning canonical peerId passed from board/sidebar.
  const taskNodeId = normalizePeerId(activeNodeId, selfPeerId);
  const isNodeOffline = checkNodeOffline(taskNodeId);

  const [activeTab, setActiveTab] = useState<'overview' | 'progress' | 'artifacts' | 'members'>('overview');
  const [titleDraft, setTitleDraft] = useState(task.title);
  const [savingTitle, setSavingTitle] = useState(false);

  const [editingDescription, setEditingDescription] = useState(false);
  const [descriptionDraft, setDescriptionDraft] = useState(task.description ?? '');
  const [savingDescription, setSavingDescription] = useState(false);

  const [editingRepos, setEditingRepos] = useState(false);
  const [savingRepos, setSavingRepos] = useState(false);

  const [members, setMembers] = useState<TaskProjectMemberRecord[]>(() => task.members ?? []);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [fetchedAgents, setFetchedAgents] = useState<TaskAgentRecord[]>([]);
  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [memberActionBusy, setMemberActionBusy] = useState(false);

  const [newSubtaskTitle, setNewSubtaskTitle] = useState('');
  const [newSubtaskAssignee, setNewSubtaskAssignee] = useState('');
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

  // Close drawer on Escape key (yield to nested avatar picker modal when open).
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !avatarPickerOpen) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [avatarPickerOpen, onClose]);

  useEffect(() => {
    if (!isTopLevelProject || isNodeOffline) return;
    let cancelled = false;
    void fetchTaskMembers(task.id, taskNodeId)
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
  }, [isNodeOffline, isTopLevelProject, task.id, taskNodeId]);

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
      map.set(makeMemberCompositeKey(agent.nodeId, agent.id), agent);
    }
    return map;
  }, [allAgents]);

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
    () => new Set(activeMembers.map((member) => makeMemberCompositeKey(member.agentNodeId, member.agentId))),
    [activeMembers],
  );

  const unboundAgents = useMemo(
    () =>
      allAgents
        .filter(
          (agent) =>
            agent.status !== 'archived'
            && !boundMemberKeys.has(makeMemberCompositeKey(agent.nodeId, agent.id)),
        )
        .sort(compareGroupedAgents),
    [allAgents, boundMemberKeys],
  );

  // Candidates for subtask assignee dropdown: active agents + bound members, grouped by node and sorted by role.
  const assigneeOptions = useMemo(() => {
    const collected: Array<{
      id: string;
      name: string;
      role: string;
      nodeId: string;
      nodeName?: string;
      sessionId: string | null;
      avatarPokemonId: number | null;
    }> = [];
    const seen = new Set<string>();
    const sourceMembers = isTopLevelProject ? activeMembers : (parentTask?.members ?? []);
    for (const member of sourceMembers) {
      const compositeKey = makeMemberCompositeKey(member.agentNodeId, member.agentId);
      if (member.unboundAt || seen.has(compositeKey)) continue;
      seen.add(compositeKey);
      const fromPool = agentByCompositeKey.get(compositeKey) ?? agentById.get(member.agentId);
      collected.push({
        id: member.agentId,
        name: fromPool?.name ?? member.agent?.name ?? member.agentId,
        role: fromPool?.role?.trim() || member.agent?.role?.trim() || '成员',
        nodeId: fromPool?.nodeId ?? member.agent?.nodeId ?? member.agentNodeId,
        nodeName: fromPool?.nodeName,
        sessionId: fromPool?.sessionId ?? member.agent?.sessionId ?? null,
        avatarPokemonId: fromPool?.avatarPokemonId ?? member.agent?.avatarPokemonId ?? null,
      });
    }
    for (const agent of allAgents) {
      const compositeKey = makeMemberCompositeKey(agent.nodeId, agent.id);
      if (agent.status === 'archived' || seen.has(compositeKey)) continue;
      seen.add(compositeKey);
      collected.push({
        id: agent.id,
        name: agent.name,
        role: agent.role?.trim() || '成员',
        nodeId: agent.nodeId,
        nodeName: agent.nodeName,
        sessionId: agent.sessionId,
        avatarPokemonId: agent.avatarPokemonId,
      });
    }
    return collected.sort(compareGroupedAgents);
  }, [activeMembers, agentByCompositeKey, agentById, allAgents, isTopLevelProject, parentTask?.members]);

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
        return {
          value: makeMemberCompositeKey(normalizedOptNode, opt.id),
          label: formatAgentOptionLabel(opt.name, normalizedOptNode, resolvedNodeName),
          icon: (
            <PokemonAvatar
              taskId={opt.id}
              nodeId={normalizedOptNode}
              sessionId={opt.sessionId}
              label={opt.name}
              spec={resolvePokemonSpecById(opt.avatarPokemonId)}
              size="xs"
              boxClassName="h-4 w-4"
            />
          ),
          group: formatAgentNodeGroup(
            normalizedOptNode,
            resolvedNodeName,
            platformByNodeId.get(normalizedOptNode),
          ),
          badge: opt.role || undefined,
        };
      }),
    [assigneeOptions, formatAgentOptionLabel, nodeNameById, platformByNodeId, selfPeerId],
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
              spec={resolvePokemonSpecById(agent.avatarPokemonId)}
              size="xs"
              boxClassName="h-4 w-4"
            />
          ),
          group: formatAgentNodeGroup(
            normalizedAgentNode,
            resolvedNodeName,
            platformByNodeId.get(normalizedAgentNode),
          ),
          badge: agent.role?.trim() || '成员',
        };
      }),
    [formatAgentOptionLabel, nodeNameById, platformByNodeId, selfPeerId, unboundAgents],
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
    const chosenAgent =
      agentByCompositeKey.get(targetSelectionKey)
      ?? (parsed.nodeId ? agentByCompositeKey.get(makeMemberCompositeKey(parsed.nodeId, parsed.agentId)) : undefined)
      ?? agentById.get(parsed.agentId);
    const resolvedAgentId = chosenAgent?.id ?? parsed.agentId;
    const resolvedAgentNodeId = chosenAgent?.nodeId ?? parsed.nodeId;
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
    const compositeKey = makeMemberCompositeKey(member.agentNodeId, member.agentId);
    const agent = agentByCompositeKey.get(compositeKey) ?? member.agent ?? agentById.get(member.agentId);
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
    const compositeKey = makeMemberCompositeKey(member.agentNodeId, member.agentId);
    const agent = agentByCompositeKey.get(compositeKey) ?? member.agent ?? agentById.get(member.agentId);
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
      setActionError(err instanceof Error ? err.message : '更新关联仓库失败');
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
  const nodePlatformBadge = formatPlatformBadge(
    platformByNodeId.get(taskNodeId),
    isRemoteNode(taskNodeId, selfPeerId),
  );
  const effectiveActiveTab =
    !isTopLevelProject && (activeTab === 'progress' || activeTab === 'members')
      ? 'overview'
      : activeTab;

  return (
    <div
      data-escape-layer
      data-testid="task-detail-drawer-backdrop"
      className="friday-gba-page-enter fixed inset-y-0 left-0 right-0 z-[9400] flex flex-col bg-[var(--surface-chat)] text-foreground md:left-[44px]"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`任务详情：${task.title}`}
        data-testid="task-detail-drawer"
        data-summary-page="project"
        className="flex h-full w-full flex-col overflow-hidden"
      >
        {/* Full-Page Top Bar: single ← 返回 + optional inline parent breadcrumb + editable title + status/priority */}
        <header className="flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-6 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <button
              type="button"
              data-testid="task-detail-back-btn"
              aria-label="返回"
              onClick={onClose}
              className="friday-gba-btn-secondary inline-flex h-8 shrink-0 items-center gap-1.5 px-2.5 text-xs font-medium"
            >
              <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
              <span>返回</span>
            </button>

            {parentTask && (
              <div className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                <button
                  type="button"
                  onClick={() => onSelectTask(parentTask.id)}
                  className="max-w-[160px] truncate rounded-sm px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
                >
                  {parentTask.title}
                </button>
                <span aria-hidden="true" className="opacity-50">/</span>
              </div>
            )}

            <input
              type="text"
              aria-label="编辑任务标题"
              disabled={isNodeOffline}
              value={titleDraft}
              onChange={(event) => setTitleDraft(event.target.value)}
              onBlur={() => void handleCommitTitle()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.currentTarget.blur();
                }
              }}
              className="min-w-0 flex-1 rounded-sm border border-transparent bg-transparent px-1.5 py-0.5 text-[15px] font-semibold text-foreground transition-colors hover:bg-[var(--surface-hover)] focus:border-primary/60 focus:bg-[var(--surface-bubble)] focus:outline-none disabled:cursor-default disabled:hover:bg-transparent"
            />
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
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

            {!isTopLevelProject && (
              <FridaySelect
                ariaLabel="指派当前子任务负责人"
                data-testid="drawer-task-assignee-select"
                size="sm"
                disabled={isNodeOffline}
                value={resolveAssigneeCompositeValue(task.assigneeAgentId, task.assigneeNodeId, taskNodeId)}
                options={taskAssigneeSelectOptions}
                onChange={(nextValue) =>
                  void onUpdateTask(task.id, decodeAssigneeCompositeValue(nextValue))
                }
              />
            )}
          </div>
        </header>

        {isNodeOffline && (
          <div
            data-testid="drawer-offline-readonly-banner"
            className="shrink-0 border-b border-amber-500/30 bg-amber-500/10 px-6 py-1.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
          >
            离线只读 · 该项目所属机器当前离线，可浏览本地镜像与成员/子任务，上线后恢复编辑。
          </div>
        )}

        {actionError && (
          <div role="alert" className="shrink-0 border-b border-[var(--surface-hairline)] bg-destructive/10 px-6 py-1.5 text-xs text-destructive">
            {actionError}
          </div>
        )}

        {/* Full-Page 2-Column GBA Summary Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          <div className="mx-auto grid w-full max-w-[1280px] grid-cols-1 gap-6 lg:grid-cols-[320px_minmax(0,1fr)]">
            {/* Left Fixed Identity Card (~320px) */}
            <aside className="friday-gba-card flex flex-col gap-4 self-start p-5">
              <div className="flex items-start justify-between gap-2">
                <span className="font-pixel rounded-sm bg-[var(--surface-active)] px-2 py-0.5 text-[10px] uppercase leading-none text-muted-foreground">
                  {nodePlatformBadge}
                </span>
                <span className="truncate text-[11px] text-muted-foreground" title={nodeLabel}>
                  {nodeLabel}
                </span>
              </div>

              {isTopLevelProject && (
                <div className="flex flex-col items-center gap-2.5 py-2 text-center">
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
                    className="group/avatar relative shrink-0 cursor-pointer rounded-sm transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 disabled:cursor-wait disabled:opacity-70"
                  >
                    <ProjectAvatar
                      avatar={currentProjectAvatar}
                      seed={task.id}
                      size="lg"
                      label={task.title}
                    />
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute -bottom-1 -right-1 flex h-5 w-5 items-center justify-center rounded-sm border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] text-muted-foreground opacity-0 shadow-sm transition-opacity group-hover/avatar:opacity-100 group-focus-visible/avatar:opacity-100"
                    >
                      {savingAvatar ? (
                        <PixelBusyMatrix className="h-2.5 w-2.5" />
                      ) : (
                        <Pencil className="h-2.5 w-2.5" />
                      )}
                    </span>
                  </button>
                  <div className="font-mono text-[11px] text-muted-foreground">{task.id}</div>
                </div>
              )}

              {isTopLevelProject && (
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="rounded-sm bg-[var(--surface-active)] px-3 py-2">
                    <div className="text-[10px] text-muted-foreground">进度</div>
                    <div className="font-pixel mt-1 text-xs tabular-nums text-amber-600 dark:text-amber-300">
                      {subtasks.length > 0 ? `${doneSubtasks}/${subtasks.length}` : '—'}
                    </div>
                  </div>
                  <div className="rounded-sm bg-[var(--surface-active)] px-3 py-2">
                    <div className="text-[10px] text-muted-foreground">成员</div>
                    <div className="font-pixel mt-1 text-xs tabular-nums text-foreground">
                      {activeMembers.length}
                    </div>
                  </div>
                </div>
              )}

              {isTopLevelProject && groupChat && (
                <button
                  type="button"
                  data-testid="drawer-open-project-group"
                  onClick={() => {
                    void openProjectGroupChatChannel(groupChat, task.id, taskNodeId);
                    onClose();
                  }}
                  className="friday-gba-btn-primary inline-flex h-8 w-full items-center justify-center gap-1.5 text-xs font-medium"
                >
                  <MessageSquare className="h-3.5 w-3.5 shrink-0" />
                  <span>进入项目群</span>
                </button>
              )}

              {!isFriday && (
                <div className="border-t border-[var(--surface-hairline)] pt-3">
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
            </aside>

            {/* Right 4-Tab Content Area: 说明 | 进度 | 产物 | 成员 */}
            <div className="flex min-w-0 flex-col gap-4">
              <div
                role="tablist"
                aria-label="项目详情页签"
                className="flex items-center gap-1 border-b border-[var(--surface-hairline)]"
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
                        className={`inline-flex h-9 items-center gap-1.5 border-b-2 px-3.5 text-xs font-medium transition-colors ${
                          isActive
                            ? 'border-primary text-foreground'
                            : 'border-transparent text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        <span>{tab.label}</span>
                        {'badge' in tab && tab.badge && (
                          <span
                            className={
                              tab.gold
                                ? 'font-pixel text-[10px] tabular-nums text-amber-600 dark:text-amber-300'
                                : 'text-[11px] tabular-nums text-muted-foreground'
                            }
                          >
                            {tab.badge}
                          </span>
                        )}
                      </button>
                    );
                  })}
              </div>

              {/* Tab 1: 说明 */}
              {effectiveActiveTab === 'overview' && (
                <section data-testid="drawer-description-section" className="space-y-2 text-xs">
                  <h4 className="text-[11px] font-semibold text-muted-foreground">项目说明</h4>

                  {editingDescription ? (
                    <div className="space-y-2">
                      <textarea
                        aria-label="编辑任务描述"
                        rows={6}
                        autoFocus
                        value={descriptionDraft}
                        onChange={(event) => setDescriptionDraft(event.target.value)}
                        placeholder="添加描述…"
                        className="friday-gba-input w-full px-3 py-2 text-xs"
                      />
                      <div className="flex justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setDescriptionDraft(task.description ?? '');
                            setEditingDescription(false);
                          }}
                          className="friday-gba-btn-secondary px-3 py-1 text-[11px]"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={savingDescription}
                          onClick={() => void handleSaveDescription()}
                          className="friday-gba-btn-primary px-3 py-1 text-[11px] font-medium disabled:opacity-50"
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
                      className="friday-gba-card block w-full px-4 py-3 text-left text-xs leading-relaxed text-foreground/90 transition-colors disabled:cursor-default"
                    >
                      {task.description?.trim() ? (
                        <span className="whitespace-pre-wrap">{task.description.trim()}</span>
                      ) : (
                        <span className="text-muted-foreground/70">添加描述…</span>
                      )}
                    </button>
                  )}
                </section>
              )}

              {/* Tab 2: 进度 */}
              {effectiveActiveTab === 'progress' && isTopLevelProject && (
                <div className="text-xs">
                  <TaskSubtasksSection
                    parentRepos={task.repos}
                    subtasks={subtasks}
                    doneSubtasks={doneSubtasks}
                    activeNodeId={taskNodeId}
                    agentByCompositeKey={agentByCompositeKey}
                    agentById={agentById}
                    subtaskStatusOptions={subtaskStatusOptions}
                    subtaskAssigneeSelectOptions={taskAssigneeSelectOptions}
                    newSubtaskAssigneeOptions={newSubtaskAssigneeOptions}
                    newSubtaskTitle={newSubtaskTitle}
                    newSubtaskAssignee={newSubtaskAssignee}
                    addingSubtask={addingSubtask}
                    readOnly={isNodeOffline}
                    workspaceActions={workspaceActions}
                    onSelectTask={onSelectTask}
                    onUpdateTaskStatus={onUpdateTaskStatus}
                    onUpdateSubtaskAssignee={(childId, assignee) => onUpdateTask(childId, assignee)}
                    onNewSubtaskTitleChange={setNewSubtaskTitle}
                    onNewSubtaskAssigneeChange={setNewSubtaskAssignee}
                    onCreateSubtask={(event) => void handleCreateSubtask(event)}
                  />
                </div>
              )}

              {/* Tab 3: 产物 */}
              {effectiveActiveTab === 'artifacts' && (
                <div className="text-xs">
                  <TaskArtifactsSection
                    task={task}
                    taskNodeId={taskNodeId}
                    isTopLevelProject={isTopLevelProject}
                    availableRepos={availableRepos}
                    workbenchRoot={workbenchRoot}
                    activeRepoDrawer={activeRepoDrawer}
                    repoGitSummaries={repoGitSummaries}
                    editingRepos={editingRepos}
                    savingRepos={savingRepos}
                    readOnly={isNodeOffline}
                    workspaceActions={workspaceActions}
                    onToggleEditRepos={() => setEditingRepos((prev) => !prev)}
                    onToggleLinkedRepo={(repoName) => void handleToggleLinkedRepo(repoName)}
                    onToggleRepoByName={(repoName) => {
                      onToggleRepoByName(repoName);
                      onClose();
                    }}
                    onToggleRepoDrawer={(target) => {
                      onToggleRepoDrawer(target);
                      onClose();
                    }}
                  />
                </div>
              )}

              {/* Tab 4: 成员 */}
              {effectiveActiveTab === 'members' && isTopLevelProject && (
                <div className="text-xs">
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
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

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
