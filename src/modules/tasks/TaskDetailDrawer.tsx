import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  ChevronLeft,
  Crown,
  FileText,
  FolderGit2,
  MessageCircle,
  Pencil,
  Trash2,
  UserMinus,
  UserPlus,
} from 'lucide-react';

import {
  PokemonAvatar,
  PokemonAvatarPickerModal,
  ProjectAvatar,
  useGroupChatOptional,
  type ParticipantLiveStatus,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import {
  useTasks,
  type RepoGitSummary,
  type TaskRepoDrawerTarget,
  type TaskWorkspaceActions,
} from '@/modules/tasks/context/TasksContext';
import {
  BOARD_COLUMNS,
  bindTaskMember,
  closeWorkbenchTask,
  fetchAllAgents,
  fetchTaskMembers,
  getRepoDisplayLabel,
  normalizeBoardTaskStatus,
  resolvePokemonSpecById,
  resolveRepoPath,
  unbindTaskMember,
  type BoardTaskStatus,
  type CloseTaskResult,
  type ExtendedWorkbenchTask,
  type TaskAgentRecord,
  type TaskCloseMode,
  type TaskProjectMemberRecord,
} from '@/modules/tasks/utils/taskBoardApi';
import { authenticatedFetch, readApiJson } from '@/shared/api';
import {
  formatPlatformBadge,
  isRemoteNodeId,
  LOCAL_NODE_ID,
  normalizeNodeId,
  withNodeApiPrefix,
} from '@/shared/nodeRouting';
import {
  FridaySelect,
  PixelBusyMatrix,
  PixelCloseIcon,
  PixelFolderIcon,
  PixelPlusIcon,
  PixelTerminalIcon,
  type FridaySelectOption,
} from '@/shared/ui';
import type {
  LLMProvider,
  WorkbenchRepoInfo,
  WorkbenchTaskPriority,
} from '@/shared/types';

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
  }) => Promise<unknown>;
  onRefreshTasks: () => Promise<void>;
  onTaskClosed?: (result: CloseTaskResult) => void;
};

const PRIORITY_OPTIONS: ReadonlyArray<{ value: WorkbenchTaskPriority; label: string; dotClass: string }> = [
  { value: 'high', label: '高优先级', dotClass: 'bg-rose-500' },
  { value: 'medium', label: '中优先级', dotClass: 'bg-amber-500' },
  { value: 'low', label: '低优先级', dotClass: 'bg-slate-400' },
];

const CANONICAL_ROLE_RANK = new Map<string, number>([
  ['总控', 0],
  ['工程全栈', 1],
  ['算法全栈', 2],
  ['项目验收', 3],
]);

function makeMemberCompositeKey(nodeId?: string | null, agentId?: string | null): string {
  return `${normalizeNodeId(nodeId)}:${agentId ?? ''}`;
}

function parseMemberCompositeKey(rawKey: string): { nodeId?: string; agentId: string } {
  const separatorIndex = rawKey.indexOf(':');
  if (separatorIndex <= 0) {
    return { agentId: rawKey };
  }
  return {
    nodeId: rawKey.slice(0, separatorIndex),
    agentId: rawKey.slice(separatorIndex + 1),
  };
}

function formatAgentNodeGroup(
  nodeId?: string | null,
  nodeName?: string | null,
  platform?: string | null,
): string {
  const normalized = normalizeNodeId(nodeId);
  const remote = isRemoteNodeId(normalized);
  const displayName = nodeName?.trim() || (remote ? normalized : '本机');
  return `${formatPlatformBadge(platform, remote)} · ${displayName}`;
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

function joinTaskDocPath(taskDir: string, fileName: string): string {
  const normalized = taskDir.replace(/[\\/]+$/, '');
  return normalized ? `${normalized}/${fileName}` : fileName;
}

function getArtifactName(artifact: { path: string; label?: string }): string {
  const label = artifact.label?.trim();
  if (label) return label;
  return artifact.path.replace(/\\/g, '/').split('/').pop() || artifact.path;
}

function resolveMemberLiveStatus(
  member: TaskProjectMemberRecord,
  busySessionIds: ReadonlySet<string>,
): ParticipantLiveStatus | null {
  const sessionId = member.agent?.sessionId;
  if (sessionId && busySessionIds.has(sessionId)) return 'busy';
  if (member.agent?.busy) return 'busy';
  if (member.agent?.alive) return 'idle';
  return 'offline';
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
  const safeStatus = normalizeBoardTaskStatus(task.status);
  const isTopLevelProject = !task.parentId;
  const isFriday = task.id === '_friday';
  const taskNodeId = isFriday
    ? LOCAL_NODE_ID
    : normalizeNodeId((task as { nodeId?: string | null }).nodeId ?? activeNodeId);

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
    if (!isTopLevelProject) return;
    let cancelled = false;
    void fetchTaskMembers(task.id, activeNodeId)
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
  }, [activeNodeId, isTopLevelProject, task.id]);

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

  const { nodes } = useNodes();
  const platformByNodeId = useMemo(() => {
    const map = new Map<string, string | undefined>();
    for (const node of nodes) {
      map.set(normalizeNodeId(node.id), node.platform);
    }
    return map;
  }, [nodes]);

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
        name: member.agent?.name ?? fromPool?.name ?? member.agentId,
        role: fromPool?.role?.trim() || member.agent?.role?.trim() || '成员',
        nodeId: fromPool?.nodeId ?? member.agent?.nodeId ?? member.agentNodeId,
        nodeName: fromPool?.nodeName,
        sessionId: member.agent?.sessionId ?? fromPool?.sessionId ?? null,
        avatarPokemonId: member.agent?.avatarPokemonId ?? fromPool?.avatarPokemonId ?? null,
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
    const base: FridaySelectOption[] = BOARD_COLUMNS.map((col) => ({
      value: col.status,
      label: col.title,
    }));
    if (safeStatus === 'archived') {
      base.push({ value: 'archived', label: '已归档' });
    }
    return base;
  }, [safeStatus]);

  const subtaskStatusOptions = useMemo<FridaySelectOption[]>(
    () => BOARD_COLUMNS.map((col) => ({ value: col.status, label: col.title })),
    [],
  );

  const prioritySelectOptions = useMemo<FridaySelectOption[]>(
    () => PRIORITY_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label })),
    [],
  );

  const taskAssigneeSelectOptions = useMemo<FridaySelectOption[]>(
    () => [
      { value: '', label: '未指派' },
      ...assigneeOptions.map((opt) => ({
        value: opt.id,
        label: opt.name,
        icon: (
          <PokemonAvatar
            taskId={opt.id}
            nodeId={opt.nodeId}
            sessionId={opt.sessionId}
            label={opt.name}
            spec={resolvePokemonSpecById(opt.avatarPokemonId)}
            size="xs"
            boxClassName="h-4 w-4"
          />
        ),
        group: formatAgentNodeGroup(
          opt.nodeId,
          opt.nodeName,
          platformByNodeId.get(normalizeNodeId(opt.nodeId)),
        ),
        badge: opt.role || undefined,
      })),
    ],
    [assigneeOptions, platformByNodeId],
  );

  const subtaskAssigneeSelectOptions = useMemo<FridaySelectOption[]>(
    () => [
      { value: '', label: '未指派' },
      ...assigneeOptions.map((opt) => ({
        value: opt.id,
        label: opt.name,
        icon: (
          <PokemonAvatar
            taskId={opt.id}
            nodeId={opt.nodeId}
            sessionId={opt.sessionId}
            label={opt.name}
            spec={resolvePokemonSpecById(opt.avatarPokemonId)}
            size="xs"
            boxClassName="h-4 w-4"
          />
        ),
        group: formatAgentNodeGroup(
          opt.nodeId,
          opt.nodeName,
          platformByNodeId.get(normalizeNodeId(opt.nodeId)),
        ),
        badge: opt.role || undefined,
      })),
    ],
    [assigneeOptions, platformByNodeId],
  );

  const newSubtaskAssigneeOptions = useMemo<FridaySelectOption[]>(
    () => [
      { value: '', label: '负责人' },
      ...assigneeOptions.map((opt) => ({
        value: opt.id,
        label: opt.name,
        icon: (
          <PokemonAvatar
            taskId={opt.id}
            nodeId={opt.nodeId}
            sessionId={opt.sessionId}
            label={opt.name}
            spec={resolvePokemonSpecById(opt.avatarPokemonId)}
            size="xs"
            boxClassName="h-4 w-4"
          />
        ),
        group: formatAgentNodeGroup(
          opt.nodeId,
          opt.nodeName,
          platformByNodeId.get(normalizeNodeId(opt.nodeId)),
        ),
        badge: opt.role || undefined,
      })),
    ],
    [assigneeOptions, platformByNodeId],
  );

  const unboundAgentOptions = useMemo<FridaySelectOption[]>(
    () =>
      unboundAgents.map((agent) => ({
        value: makeMemberCompositeKey(agent.nodeId, agent.id),
        label: agent.name,
        icon: (
          <PokemonAvatar
            taskId={agent.id}
            nodeId={agent.nodeId}
            sessionId={agent.sessionId}
            label={agent.name}
            spec={resolvePokemonSpecById(agent.avatarPokemonId)}
            size="xs"
            boxClassName="h-4 w-4"
          />
        ),
        group: formatAgentNodeGroup(
          agent.nodeId,
          agent.nodeName,
          platformByNodeId.get(normalizeNodeId(agent.nodeId)),
        ),
        badge: agent.role?.trim() || '成员',
      })),
    [platformByNodeId, unboundAgents],
  );

  const handleCommitTitle = async () => {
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
        activeNodeId,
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
          activeNodeId,
        );
      } else {
        await bindTaskMember(
          task.id,
          {
            agentId: targetMember.agentId,
            agentNodeId: targetMember.agentNodeId,
            memberRole: 'pm',
          },
          activeNodeId,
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
                activeNodeId,
              ),
            ),
          );
        }
      }
      try {
        const latest = await fetchTaskMembers(task.id, activeNodeId);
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
      await unbindTaskMember(task.id, targetMember.agentId, activeNodeId);
      setMembers((prev) =>
        prev.filter((item) => makeMemberCompositeKey(item.agentNodeId, item.agentId) !== targetKey),
      );
      void onRefreshTasks();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '解绑成员失败');
    } finally {
      setMemberActionBusy(false);
    }
  };

  const handleOpenMemberTerminal = (member: TaskProjectMemberRecord) => {
    const compositeKey = makeMemberCompositeKey(member.agentNodeId, member.agentId);
    const agent = member.agent ?? agentByCompositeKey.get(compositeKey) ?? agentById.get(member.agentId);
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
    const agent = member.agent ?? agentByCompositeKey.get(compositeKey) ?? agentById.get(member.agentId);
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
      await onCreateSubtask({
        title: trimmed,
        parentId: task.id,
        status: 'todo',
        repos: task.repos,
        assigneeAgentId: newSubtaskAssignee || null,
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
        withNodeApiPrefix(`/api/tasks/${encodeURIComponent(task.id)}`, activeNodeId),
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
      await deleteTask(task.id);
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
      const result = await closeWorkbenchTask(task.id, mode, activeNodeId);
      await onRefreshTasks();
      onTaskClosed?.(result);
      onClose();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '结项归档失败');
    } finally {
      setClosingMode(null);
    }
  };

  return (
    <div
      data-escape-layer
      data-testid="task-detail-drawer-backdrop"
      className="fixed inset-0 z-[9500] flex justify-end bg-background/45 backdrop-blur-[1px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={`任务详情：${task.title}`}
        data-testid="task-detail-drawer"
        className="flex h-full w-[460px] max-w-[92vw] flex-col rounded-none border-l border-border bg-card text-card-foreground shadow-2xl"
      >
        {/* Top bar: optional parent breadcrumb + editable title + status/priority controls */}
        <div className="shrink-0 border-b border-border bg-background/40 px-4 py-3">
          {parentTask && (
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                <button
                  type="button"
                  onClick={() => onSelectTask(parentTask.id)}
                  className="inline-flex min-w-0 items-center gap-1 rounded px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <ChevronLeft className="h-3 w-3 shrink-0" />
                  <span className="truncate">{parentTask.title}</span>
                </button>
              </div>
              <button
                type="button"
                aria-label="关闭详情抽屉"
                onClick={onClose}
                className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <PixelCloseIcon className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          <div className="flex items-center gap-2.5">
            {isTopLevelProject && (
              <button
                type="button"
                data-testid="task-detail-change-avatar"
                aria-label="更换项目头像"
                title="点击更换项目/项目群头像"
                disabled={savingAvatar}
                onClick={() => {
                  setActionError('');
                  setAvatarPickerOpen(true);
                }}
                className="group/avatar relative shrink-0 cursor-pointer rounded-md transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 disabled:cursor-wait disabled:opacity-70"
              >
                <ProjectAvatar
                  avatar={currentProjectAvatar}
                  seed={task.id}
                  size="md"
                  label={task.title}
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute -bottom-1 -right-1 flex h-4 w-4 items-center justify-center rounded-full border border-border bg-card text-muted-foreground opacity-0 shadow-sm transition-opacity group-hover/avatar:opacity-100 group-focus-visible/avatar:opacity-100"
                >
                  {savingAvatar ? (
                    <PixelBusyMatrix className="h-2.5 w-2.5" />
                  ) : (
                    <Pencil className="h-2.5 w-2.5" />
                  )}
                </span>
              </button>
            )}
            <input
              type="text"
              aria-label="编辑任务标题"
              value={titleDraft}
              onChange={(event) => setTitleDraft(event.target.value)}
              onBlur={() => void handleCommitTitle()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.currentTarget.blur();
                }
              }}
              className="min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 py-0.5 text-base font-semibold text-foreground transition-colors hover:border-border/70 focus:border-primary focus:bg-background focus:outline-none"
            />
            {!parentTask && (
              <button
                type="button"
                aria-label="关闭详情抽屉"
                onClick={onClose}
                className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <PixelCloseIcon className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <FridaySelect
              ariaLabel="切换详情状态"
              data-testid="drawer-status-select"
              size="sm"
              value={safeStatus}
              options={statusSelectOptions}
              onChange={(nextValue) => void onUpdateTaskStatus(task.id, nextValue as BoardTaskStatus)}
            />

            <FridaySelect
              ariaLabel="切换优先级"
              data-testid="drawer-priority-select"
              size="sm"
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
                value={task.assigneeAgentId ?? ''}
                options={taskAssigneeSelectOptions}
                onChange={(nextValue) =>
                  void onUpdateTask(task.id, { assigneeAgentId: nextValue || null })
                }
              />
            )}
          </div>
        </div>

        {actionError && (
          <div role="alert" className="shrink-0 border-b border-border bg-destructive/10 px-4 py-1.5 text-xs text-destructive">
            {actionError}
          </div>
        )}

        {/* Scrollable body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3.5 text-xs">
          {/* Project Members Section (bidirectional binding) */}
          {isTopLevelProject && (
            <section data-testid="drawer-members-section" className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    项目成员
                  </h4>
                  <span className="font-pixel rounded-sm bg-muted px-1.5 py-0.5 text-[9px] tabular-nums text-muted-foreground">
                    {activeMembers.length}
                  </span>
                  {loadingMembers && <PixelBusyMatrix className="h-2.5 w-2.5" />}
                </div>
                <button
                  type="button"
                  data-testid="drawer-add-member-toggle"
                  onClick={handleOpenAddMember}
                  className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-primary/60 hover:text-primary"
                >
                  <UserPlus className="h-3 w-3" />
                  <span>添加成员</span>
                </button>
              </div>

              {addMemberOpen && (
                <div
                  data-testid="drawer-add-member-form"
                  className="rounded border border-primary/40 bg-background/80 p-2"
                >
                  {unboundAgents.length === 0 ? (
                    <span className="text-[11px] text-muted-foreground">所有活跃成员均已加入该项目</span>
                  ) : (
                    <FridaySelect
                      ariaLabel="选择要添加的成员"
                      data-testid="drawer-add-member-agent-select"
                      size="sm"
                      value=""
                      placeholder="选择要添加的成员..."
                      defaultOpen
                      disabled={memberActionBusy}
                      options={unboundAgentOptions}
                      onChange={(agentId) => void handleBindMember(agentId)}
                      className="w-full bg-card"
                    />
                  )}
                </div>
              )}

              {activeMembers.length === 0 ? (
                <div className="rounded border border-dashed border-border/70 px-3 py-3 text-center text-[11px] text-muted-foreground/80">
                  暂无项目成员
                </div>
              ) : (
                <div className="space-y-1.5">
                  {activeMembers.map((member) => {
                    const memberKey = makeMemberCompositeKey(member.agentNodeId, member.agentId);
                    const agent = member.agent ?? agentByCompositeKey.get(memberKey) ?? agentById.get(member.agentId);
                    const memberName = agent?.name ?? member.agentId;
                    const roleLabel = agent?.role?.trim() || '成员';
                    const isPm = member.memberRole.toLowerCase() === 'pm';
                    const liveStatus = resolveMemberLiveStatus(member, busySessionIds);
                    const hasSession = Boolean(agent?.sessionId);
                    return (
                      <div
                        key={`${member.agentNodeId}:${member.agentId}`}
                        data-testid={`drawer-member-row-${member.agentId}`}
                        className="flex items-center justify-between gap-2 rounded border border-border/70 bg-background/60 px-2.5 py-1.5"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <PokemonAvatar
                            taskId={member.agentId}
                            nodeId={member.agentNodeId}
                            sessionId={agent?.sessionId}
                            label={memberName}
                            spec={resolvePokemonSpecById(agent?.avatarPokemonId)}
                            size="sm"
                            boxClassName="h-5 w-5"
                            status={liveStatus}
                          />
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-xs font-medium text-foreground">{memberName}</span>
                              {isPm && (
                                <span
                                  data-testid={`drawer-member-pm-badge-${member.agentId}`}
                                  className="rounded bg-amber-500/20 px-1 py-0.5 text-[9px] font-semibold uppercase leading-none text-amber-600 dark:text-amber-300"
                                >
                                  PM
                                </span>
                              )}
                              <span
                                data-testid={`drawer-member-role-badge-${member.agentId}`}
                                className="rounded bg-muted px-1 py-0.5 text-[9px] font-semibold leading-none text-muted-foreground"
                              >
                                {roleLabel}
                              </span>
                            </div>
                            {agent?.provider && (
                              <span className="font-mono text-[10px] uppercase text-muted-foreground/75">
                                {agent.provider}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            data-testid={`drawer-toggle-pm-${member.agentId}`}
                            aria-pressed={isPm}
                            disabled={memberActionBusy}
                            title={isPm ? '当前项目 PM（点击取消）' : '设为项目 PM'}
                            aria-label={isPm ? `取消「${memberName}」的 PM 身份` : `将「${memberName}」设为项目 PM`}
                            onClick={() => void handleToggleMemberPm(member)}
                            className={`rounded p-1 transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                              isPm
                                ? 'bg-amber-500/15 text-amber-500 hover:bg-amber-500/25'
                                : 'text-muted-foreground hover:bg-amber-500/15 hover:text-amber-500'
                            }`}
                          >
                            <Crown className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={!hasSession}
                            title={hasSession ? `打开 ${memberName} 终端` : '请先在左侧团队面板启动该人员终端'}
                            aria-label={`打开「${memberName}」终端`}
                            onClick={() => handleOpenMemberTerminal(member)}
                            className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted-foreground"
                          >
                            <PixelTerminalIcon className="h-3.5 w-3.5" />
                          </button>
                          {groupChat && (
                            <button
                              type="button"
                              title={`单聊 ${memberName}`}
                              aria-label={`单聊「${memberName}」`}
                              onClick={() => void handleStartMemberDm(member)}
                              className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                            >
                              <MessageCircle className="h-3.5 w-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={memberActionBusy}
                            title={`解绑 ${memberName}`}
                            aria-label={`解绑「${memberName}」`}
                            onClick={() => void handleUnbindMember(member)}
                            className="rounded p-1 text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive disabled:opacity-50"
                          >
                            <UserMinus className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          <div aria-hidden="true" className="friday-pixel-divider" />

          {/* Description Section */}
          <section data-testid="drawer-description-section" className="space-y-1.5">
            <div className="flex items-center justify-between">
              <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                描述
              </h4>
              {!editingDescription && (
                <button
                  type="button"
                  onClick={() => setEditingDescription(true)}
                  className="text-[11px] text-muted-foreground hover:text-primary"
                >
                  编辑
                </button>
              )}
            </div>

            {editingDescription ? (
              <div className="space-y-2">
                <textarea
                  aria-label="编辑任务描述"
                  rows={4}
                  value={descriptionDraft}
                  onChange={(event) => setDescriptionDraft(event.target.value)}
                  placeholder="补充项目目标、范围与验收标准…"
                  className="w-full rounded border border-input bg-background px-2.5 py-2 text-xs text-foreground focus:border-primary focus:outline-none"
                />
                <div className="flex justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setDescriptionDraft(task.description ?? '');
                      setEditingDescription(false);
                    }}
                    className="rounded border border-border px-2.5 py-1 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={savingDescription}
                    onClick={() => void handleSaveDescription()}
                    className="friday-pixel-btn bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground disabled:opacity-50"
                  >
                    {savingDescription ? '保存中…' : '保存描述'}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setEditingDescription(true)}
                className="block w-full rounded border border-border/60 bg-background/40 px-2.5 py-2 text-left text-xs leading-relaxed text-foreground/90 transition-colors hover:border-primary/40"
              >
                {task.description?.trim() ? (
                  <span className="whitespace-pre-wrap">{task.description.trim()}</span>
                ) : (
                  <span className="text-muted-foreground/70">添加描述…</span>
                )}
              </button>
            )}
          </section>

          {/* Subtasks Section (for top-level projects) */}
          {isTopLevelProject && (
            <>
              <div aria-hidden="true" className="friday-pixel-divider" />
              <section data-testid="drawer-subtasks-section" className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                      子任务
                    </h4>
                    <span className="font-pixel rounded-sm bg-muted px-1.5 py-0.5 text-[9px] tabular-nums text-muted-foreground">
                      {doneSubtasks}/{subtasks.length}
                    </span>
                  </div>
                </div>

                {subtasks.length > 0 && (
                  <div className="space-y-1.5">
                    {subtasks.map((child) => {
                      const childStatus = normalizeBoardTaskStatus(child.status);
                      const childAssignee = child.assigneeAgentId ? agentById.get(child.assigneeAgentId) : undefined;
                      const childTerminalTarget = childAssignee?.sessionId
                        ? {
                            session: {
                              provider: (childAssignee.provider || 'agy') as LLMProvider,
                              id: childAssignee.sessionId,
                              label: childAssignee.name,
                            },
                            nodeId: childAssignee.nodeId || activeNodeId,
                          }
                        : child.sessions[0]
                          ? {
                              session: child.sessions[0],
                              nodeId: activeNodeId,
                            }
                          : null;
                      return (
                        <div
                          key={child.id}
                          data-testid={`drawer-subtask-row-${child.id}`}
                          className="flex flex-col gap-1.5 rounded border border-border/70 bg-background/60 p-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => onSelectTask(child.id)}
                              className={`min-w-0 flex-1 truncate text-left text-xs font-medium hover:text-primary ${
                                childStatus === 'done' ? 'text-muted-foreground line-through' : 'text-foreground'
                              }`}
                            >
                              {child.title}
                            </button>
                            {childTerminalTarget && (
                              <button
                                type="button"
                                aria-label={`打开子任务「${child.title}」终端`}
                                title="打开终端"
                                onClick={() => {
                                  workspaceActions.openTaskSession(
                                    childTerminalTarget.session,
                                    child.repos[0] ?? task.repos[0],
                                    child.id,
                                    childTerminalTarget.nodeId,
                                  );
                                }}
                                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                              >
                                <PixelTerminalIcon className="h-3 w-3" />
                              </button>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5">
                            <FridaySelect
                              ariaLabel={`子任务「${child.title}」状态`}
                              data-testid={`drawer-subtask-status-${child.id}`}
                              size="xs"
                              value={childStatus}
                              options={subtaskStatusOptions}
                              onChange={(nextValue) =>
                                void onUpdateTaskStatus(child.id, nextValue as BoardTaskStatus)
                              }
                              className="bg-card"
                            />

                            <FridaySelect
                              ariaLabel={`指派「${child.title}」负责人`}
                              data-testid={`drawer-subtask-assignee-${child.id}`}
                              size="xs"
                              value={child.assigneeAgentId ?? ''}
                              options={subtaskAssigneeSelectOptions}
                              onChange={(nextValue) =>
                                void onUpdateTask(child.id, {
                                  assigneeAgentId: nextValue || null,
                                })
                              }
                              className="min-w-0 flex-1 bg-card"
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Inline + 添加子任务 */}
                <form
                  data-testid="drawer-add-subtask-form"
                  onSubmit={(event) => void handleCreateSubtask(event)}
                  className="flex flex-wrap items-center gap-1.5 rounded border border-dashed border-border bg-background/40 p-2"
                >
                  <input
                    type="text"
                    aria-label="新子任务标题"
                    value={newSubtaskTitle}
                    onChange={(event) => setNewSubtaskTitle(event.target.value)}
                    placeholder="+ 添加子任务…"
                    className="h-7 min-w-0 flex-1 rounded border border-input bg-card px-2 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
                  />
                  <FridaySelect
                    ariaLabel="新子任务负责人"
                    data-testid="drawer-new-subtask-assignee-select"
                    size="sm"
                    value={newSubtaskAssignee}
                    options={newSubtaskAssigneeOptions}
                    onChange={(nextValue) => setNewSubtaskAssignee(nextValue)}
                    className="max-w-[130px] bg-card"
                  />
                  <button
                    type="submit"
                    disabled={addingSubtask || !newSubtaskTitle.trim()}
                    className="inline-flex h-7 items-center gap-1 rounded border border-border bg-card px-2 text-[11px] font-medium text-foreground hover:border-primary/60 hover:text-primary disabled:opacity-50"
                  >
                    <PixelPlusIcon className="h-3 w-3" />
                    添加
                  </button>
                </form>
              </section>
            </>
          )}

          <div aria-hidden="true" className="friday-pixel-divider" />

          {/* Linked Code Directories & Project Docs */}
          <section data-testid="drawer-docs-repos-section" className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                代码目录与项目文档
              </h4>
              {availableRepos.length > 0 && (
                <button
                  type="button"
                  data-testid="drawer-edit-repos-toggle"
                  onClick={() => setEditingRepos((prev) => !prev)}
                  className="text-[11px] text-muted-foreground hover:text-primary"
                >
                  {editingRepos ? '完成' : '管理仓库'}
                </button>
              )}
            </div>

            {editingRepos && availableRepos.length > 0 && (
              <div
                data-testid="drawer-edit-repos-panel"
                className="flex flex-wrap gap-1.5 rounded border border-primary/35 bg-background/70 p-2"
              >
                {availableRepos.map((repo) => {
                  const selected = task.repos.includes(repo.name);
                  return (
                    <button
                      key={repo.name}
                      type="button"
                      disabled={savingRepos}
                      aria-pressed={selected}
                      data-testid={`drawer-repo-option-${repo.name}`}
                      onClick={() => void handleToggleLinkedRepo(repo.name)}
                      className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[11px] transition-colors disabled:opacity-50 ${
                        selected
                          ? 'border-primary bg-primary/15 font-medium text-primary'
                          : 'border-border/70 bg-card text-muted-foreground hover:border-primary/50 hover:text-foreground'
                      }`}
                    >
                      <FolderGit2 className="h-3 w-3 shrink-0" />
                      <span>{repo.name}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {task.repos.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {task.repos.map((repo) => {
                  const repoPath = resolveRepoPath(repo, availableRepos, workbenchRoot);
                  const isActive = Boolean(
                    activeRepoDrawer
                    && repoPath
                    && activeRepoDrawer.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
                      === repoPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(),
                  );
                  const git = repoGitSummaries[repo.toLowerCase()];
                  return (
                    <button
                      key={repo}
                      type="button"
                      title={repoPath || repo}
                      onClick={() => onToggleRepoByName(repo)}
                      className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[11px] transition-colors ${
                        isActive
                          ? 'border-primary bg-primary/15 text-primary'
                          : 'border-border/70 bg-background/70 text-muted-foreground hover:border-primary/50 hover:text-foreground'
                      }`}
                    >
                      <FolderGit2 className="h-3 w-3 shrink-0" />
                      <span>{getRepoDisplayLabel(repo)}</span>
                      {git && git.total > 0 && (
                        <span className="rounded bg-amber-500/15 px-1 text-[10px] font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                          {git.total}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => workspaceActions.openTaskFile(joinTaskDocPath(task.taskDir, 'AGENTS.md'), taskNodeId)}
                className="inline-flex items-center gap-1 rounded border border-border/70 bg-background/70 px-2 py-1 font-mono text-[11px] text-foreground/85 transition-colors hover:border-primary/50 hover:text-primary"
              >
                <FileText className="h-3 w-3 text-primary/80" />
                AGENTS.md
              </button>
              <button
                type="button"
                onClick={() => workspaceActions.openTaskFile(task.readmePath || joinTaskDocPath(task.taskDir, 'README.md'), taskNodeId)}
                className="inline-flex items-center gap-1 rounded border border-border/70 bg-background/70 px-2 py-1 font-mono text-[11px] text-foreground/85 transition-colors hover:border-primary/50 hover:text-primary"
              >
                <FileText className="h-3 w-3 text-primary/80" />
                README.md
              </button>
              <button
                type="button"
                onClick={() => workspaceActions.openTaskFile(joinTaskDocPath(task.taskDir, 'SUMMARY.md'), taskNodeId)}
                className="inline-flex items-center gap-1 rounded border border-border/70 bg-background/70 px-2 py-1 font-mono text-[11px] text-foreground/85 transition-colors hover:border-primary/50 hover:text-primary"
              >
                <FileText className="h-3 w-3 text-primary/80" />
                SUMMARY.md
              </button>
              <button
                type="button"
                title={task.taskDir}
                onClick={() => onToggleRepoDrawer({ name: `tasks/${task.id}`, path: task.taskDir })}
                className="inline-flex items-center gap-1 rounded border border-border/70 bg-background/70 px-2 py-1 font-mono text-[11px] text-foreground/85 transition-colors hover:border-primary/50 hover:text-primary"
              >
                <PixelFolderIcon className="h-3 w-3" />
                {isTopLevelProject ? '项目目录' : '任务目录'}
              </button>
            </div>

            {task.artifacts && task.artifacts.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {task.artifacts.map((artifact) => (
                  <button
                    key={artifact.id}
                    type="button"
                    title={artifact.path}
                    onClick={() => workspaceActions.openTaskFile(artifact.path, taskNodeId)}
                    className="inline-flex max-w-full items-center gap-1 rounded border border-border/60 bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-muted-foreground hover:border-primary/50 hover:text-primary"
                  >
                    <FileText className="h-3 w-3 shrink-0" />
                    <span className="max-w-[200px] truncate">{getArtifactName(artifact)}</span>
                  </button>
                ))}
              </div>
            )}
          </section>
        </div>

        {/* Bottom Footer: Close/Archive & Delete actions (with 2-step confirmation) */}
        {!isFriday && (
          <div className="shrink-0 space-y-2 border-t border-border bg-background/50 px-4 py-3">
            {deleteConfirmOpen ? (
              <div
                data-testid="drawer-delete-confirm"
                className="space-y-2.5 rounded border border-destructive/45 bg-destructive/5 p-2.5"
              >
                <p className="text-[11px] leading-relaxed text-destructive">
                  {isTopLevelProject
                    ? `确认删除项目「${task.title}」？将同时移除项目目录与关联记录，此操作不可撤销。`
                    : `确认删除子任务「${task.title}」？此操作不可撤销。`}
                </p>
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    data-testid="drawer-delete-cancel"
                    disabled={deletingTask}
                    onClick={() => setDeleteConfirmOpen(false)}
                    className="rounded border border-border bg-background px-2.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    data-testid="drawer-delete-confirm-btn"
                    disabled={deletingTask}
                    onClick={() => void handleDeleteCurrentTask()}
                    className="inline-flex items-center gap-1 rounded bg-destructive px-2.5 py-1 text-[11px] font-medium text-destructive-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    {deletingTask ? (
                      <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
                    ) : (
                      <Trash2 className="h-3 w-3" />
                    )}
                    <span>{deletingTask ? '删除中…' : '确认删除'}</span>
                  </button>
                </div>
              </div>
            ) : isTopLevelProject && closePanelOpen ? (
              <div data-testid="drawer-close-confirm" className="space-y-2 rounded border border-border bg-card p-2.5">
                <div className="flex items-center justify-between text-[11px] font-medium text-foreground">
                  <span>选择结项归档方式</span>
                  <button
                    type="button"
                    onClick={() => setClosePanelOpen(false)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    取消
                  </button>
                </div>
                <div className="flex flex-col gap-1.5">
                  <button
                    type="button"
                    disabled={closingMode !== null}
                    data-testid="drawer-close-summarize"
                    onClick={() => void handleCloseProject('summarize_and_archive')}
                    className="friday-pixel-btn inline-flex items-center justify-center gap-1.5 bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
                  >
                    {closingMode === 'summarize_and_archive' && (
                      <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
                    )}
                    通知成员沉淀总结并归档
                  </button>
                  <button
                    type="button"
                    disabled={closingMode !== null}
                    data-testid="drawer-close-archive-only"
                    onClick={() => void handleCloseProject('archive_only')}
                    className="inline-flex items-center justify-center gap-1.5 rounded border border-border bg-background px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-foreground/40 hover:text-foreground disabled:opacity-50"
                  >
                    {closingMode === 'archive_only' ? (
                      <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
                    ) : (
                      <Archive className="h-3.5 w-3.5" />
                    )}
                    直接解绑归档
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                {isTopLevelProject && (
                  safeStatus === 'archived' ? (
                    <button
                      type="button"
                      onClick={() => void onUpdateTaskStatus(task.id, 'done')}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-primary/50 hover:text-primary"
                    >
                      <ArchiveRestore className="h-3.5 w-3.5" />
                      恢复到已完成
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-testid="drawer-close-project-btn"
                      onClick={() => {
                        setDeleteConfirmOpen(false);
                        setClosePanelOpen(true);
                      }}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded border border-border bg-card px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-amber-500/60 hover:text-foreground"
                    >
                      <Archive className="h-3.5 w-3.5" />
                      结项归档
                    </button>
                  )
                )}

                <button
                  type="button"
                  data-testid="drawer-delete-task-btn"
                  onClick={() => {
                    setClosePanelOpen(false);
                    setDeleteConfirmOpen(true);
                  }}
                  className={`inline-flex items-center justify-center gap-1.5 rounded border border-border bg-card px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-destructive/60 hover:bg-destructive/10 hover:text-destructive ${
                    isTopLevelProject ? 'shrink-0' : 'w-full'
                  }`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>{isTopLevelProject ? '删除项目' : '删除子任务'}</span>
                </button>
              </div>
            )}
          </div>
        )}
      </aside>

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
