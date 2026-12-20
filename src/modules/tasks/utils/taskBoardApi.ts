import type { TaskFolderRecord } from '@/modules/tasks/types';
import { api, authenticatedFetch, readApiJson } from '@/shared/api';
import {
  formatPlatformBadge,
  isRemoteNode,
  normalizePeerId,
  withNodeApiPrefix,
} from '@/shared/nodeRouting';
import type { WorkbenchRepoInfo, WorkbenchTask } from '@/shared/types';

/** Full 5-state lifecycle status aligned with `shared/types.ts` (FRIDAY 2.0). */
export type BoardTaskStatus = 'todo' | 'in_progress' | 'in_review' | 'done' | 'archived';

/** The 4 active columns used for subtasks (including `done`). */
export type ActiveBoardStatus = 'todo' | 'in_progress' | 'in_review' | 'done';

/** The 3 active columns displayed on the top-level Project Kanban board. */
export type ProjectBoardStatus = 'todo' | 'in_progress' | 'in_review';

/** Member role inside a project (`workbench_project_members.member_role`). */
export type TaskProjectMemberRole = 'pm' | 'member' | 'dev' | 'qa' | 'ops' | (string & {});

/** Lightweight mirror of `AgentRecord` from `shared/types.ts` for tasks module consumption. */
export type TaskAgentRecord = {
  id: string;
  nodeId: string;
  nodeName?: string;
  name: string;
  isCoordinator: boolean;
  provider: string;
  model?: string | null;
  reasoningEffort?: string | null;
  sessionId: string | null;
  avatarPokemonId: number | null;
  workspaceDir: string;
  launchCwd: string;
  status: 'active' | 'archived';
  createdAt: string;
  updatedAt: string;
  alive?: boolean;
  busy?: boolean;
  ptyState?: string;
};

/** Lightweight mirror of `ProjectMemberRecord` from `shared/types.ts`. */
export type TaskProjectMemberRecord = {
  projectNodeId: string;
  projectId: string;
  agentId: string;
  agentNodeId: string;
  memberRole: TaskProjectMemberRole;
  joinedAt: string;
  unboundAt: string | null;
  agent?: {
    id: string;
    nodeId: string;
    name: string;
    isCoordinator: boolean;
    provider: string;
    model?: string | null;
    reasoningEffort?: string | null;
    sessionId: string | null;
    avatarPokemonId: number | null;
    workspaceDir: string;
    launchCwd: string;
    status: 'active' | 'archived';
    alive?: boolean;
    busy?: boolean;
  };
};

/** Mode accepted by `POST /api/tasks/:taskId/close`. */
export type TaskCloseMode = 'summarize_and_archive' | 'archive_only';

/** Response returned by `POST /api/tasks/:taskId/close`. */
export type CloseTaskResult = {
  task: ExtendedWorkbenchTask;
  mode: TaskCloseMode;
  unboundMembers: TaskProjectMemberRecord[];
  notifyMembers: TaskProjectMemberRecord[];
};

/** `WorkbenchTask` enriched with FRIDAY 2.0 5-state status, assignee, bound project members, and resolved folders. */
export type ExtendedWorkbenchTask = Omit<WorkbenchTask, 'status'> & {
  status: BoardTaskStatus;
  assigneeAgentId?: string | null;
  assigneeNodeId?: string | null;
  members?: TaskProjectMemberRecord[];
  folders?: TaskFolderRecord[];
};

export type BoardColumnConfig<TStatus extends ActiveBoardStatus = ActiveBoardStatus> = {
  status: TStatus;
  title: string;
  dotClass: string;
  accentBorderClass: string;
};

/** 3 active columns for top-level projects (`待办 / 进行中 / 待验收`); archived/legacy-done projects live in the bottom drawer. */
export const PROJECT_BOARD_COLUMNS: readonly BoardColumnConfig<ProjectBoardStatus>[] = [
  {
    status: 'todo',
    title: '待办',
    dotClass: 'bg-slate-400 dark:bg-zinc-400',
    accentBorderClass: 'border-slate-400/50',
  },
  {
    status: 'in_progress',
    title: '进行中',
    dotClass: 'bg-primary',
    accentBorderClass: 'border-primary/60',
  },
  {
    status: 'in_review',
    title: '待验收',
    dotClass: 'bg-[var(--gba-gold-fill)]',
    accentBorderClass: 'border-[var(--gba-gold-fill)]',
  },
];

/** Full 4 active columns reserved for subtasks (`待办 / 进行中 / 待验收 / 已完成`). */
export const BOARD_COLUMNS: readonly BoardColumnConfig[] = [
  ...PROJECT_BOARD_COLUMNS,
  {
    status: 'done',
    title: '已完成',
    dotClass: 'bg-emerald-500',
    accentBorderClass: 'border-emerald-500/60',
  },
];

export const MEMBER_ROLE_OPTIONS: ReadonlyArray<{ value: TaskProjectMemberRole; label: string }> = [
  { value: 'member', label: '成员' },
  { value: 'pm', label: 'PM' },
  { value: 'dev', label: '开发' },
  { value: 'qa', label: '测试' },
  { value: 'ops', label: '运维' },
];

export function normalizeBoardTaskStatus(status: unknown): BoardTaskStatus {
  if (status === 'todo') return 'todo';
  if (status === 'in_progress') return 'in_progress';
  if (status === 'in_review') return 'in_review';
  if (status === 'done') return 'done';
  if (status === 'archived') return 'archived';
  return 'in_progress';
}

export function isActiveBoardStatus(status: unknown): status is ActiveBoardStatus {
  return status === 'todo' || status === 'in_progress' || status === 'in_review' || status === 'done';
}

export function asExtendedTask(task: WorkbenchTask): ExtendedWorkbenchTask {
  const extended = task as unknown as ExtendedWorkbenchTask;
  const safeStatus = normalizeBoardTaskStatus(extended.status);
  return extended.status === safeStatus ? extended : { ...extended, status: safeStatus };
}

export function getMemberRoleLabel(role: string): string {
  const normalized = role.trim().toLowerCase();
  if (normalized === 'pm') return 'PM';
  if (normalized === 'member') return '成员';
  if (normalized === 'dev') return '开发';
  if (normalized === 'qa') return '测试';
  if (normalized === 'ops') return '运维';
  return role || '成员';
}

export function isAbsoluteOrHomePath(raw: string): boolean {
  return /^(\/|[A-Za-z]:[\\/]|~[\\/]|~$)/.test(raw.trim());
}

export function normalizeRepoPathForRequest(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('\\\\')) return trimmed;
  return trimmed.replace(/\\/g, '/');
}

export function resolveRepoPath(
  repo: string,
  availableRepos: WorkbenchRepoInfo[],
  workbenchRoot: string,
): string {
  const trimmed = repo.trim();
  if (!trimmed) return '';
  if (isAbsoluteOrHomePath(trimmed)) return normalizeRepoPathForRequest(trimmed);
  const matched = availableRepos.find((item) => item.name.toLowerCase() === trimmed.toLowerCase());
  if (matched?.path) return normalizeRepoPathForRequest(matched.path);
  return workbenchRoot
    ? `${normalizeRepoPathForRequest(workbenchRoot).replace(/\/+$/, '')}/${trimmed}`
    : '';
}

export function getRepoDisplayLabel(repo: string): string {
  const normalized = repo.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!isAbsoluteOrHomePath(normalized)) return normalized;
  return normalized.split('/').pop() || normalized;
}

/**
 * Resolves display-ready folder entries for a project/task:
 * prefers backend-provided `task.folders` (with `exists` and `projectId`), falling back
 * to deriving records from `task.repos` for optimistic updates or older backends.
 */
export function resolveTaskFolders(
  task: Pick<ExtendedWorkbenchTask, 'repos' | 'folders'>,
  availableRepos: WorkbenchRepoInfo[],
  workbenchRoot: string,
): Array<TaskFolderRecord & { repoValue: string }> {
  const backendFolders = Array.isArray(task.folders) ? task.folders : [];
  const normalizeForCompare = (value: string) => {
    const clean = value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    return /^[a-z]:|^\/\//i.test(clean) ? clean.toLowerCase() : clean;
  };
  const findBackendFolder = (repo: string, resolvedPath: string): TaskFolderRecord | undefined => {
    const normRepo = normalizeForCompare(repo);
    const normResolved = normalizeForCompare(resolvedPath);
    return backendFolders.find((folder) => {
      const normFolderPath = normalizeForCompare(folder.path);
      if (normResolved && normFolderPath === normResolved) return true;
      if (normRepo && normFolderPath === normRepo) return true;
      if (!isAbsoluteOrHomePath(repo) && folder.name.toLowerCase() === repo.trim().toLowerCase()) return true;
      return false;
    });
  };

  if (task.repos.length === 0 && backendFolders.length > 0) {
    return backendFolders.map((folder) => ({
      ...folder,
      repoValue: folder.isLegacyRepo ? folder.name : folder.path,
    }));
  }

  return task.repos
    .map((repo) => repo.trim())
    .filter(Boolean)
    .map((repo) => {
      const resolvedPath = resolveRepoPath(repo, availableRepos, workbenchRoot);
      const matched = findBackendFolder(repo, resolvedPath);
      if (matched) {
        return { ...matched, repoValue: repo };
      }
      const isLegacy = !isAbsoluteOrHomePath(repo);
      const fallbackPath = resolvedPath || repo;
      return {
        path: fallbackPath,
        name: getRepoDisplayLabel(repo),
        exists: true,
        projectId: '',
        isLegacyRepo: isLegacy,
        repoValue: repo,
      };
    });
}

export function makeMemberCompositeKey(nodeId?: string | null, agentId?: string | null): string {
  return `${normalizePeerId(nodeId)}:${agentId ?? ''}`;
}

export function parseMemberCompositeKey(rawKey: string): { nodeId?: string; agentId: string } {
  const separatorIndex = rawKey.indexOf(':');
  if (separatorIndex <= 0) {
    return { agentId: rawKey };
  }
  return {
    nodeId: rawKey.slice(0, separatorIndex),
    agentId: rawKey.slice(separatorIndex + 1),
  };
}

export function formatAgentNodeGroup(
  nodeId?: string | null,
  nodeName?: string | null,
  platform?: string | null,
): string {
  const normalized = normalizePeerId(nodeId);
  const remote = isRemoteNode(normalized);
  const displayName = nodeName?.trim() || (remote ? normalized : '本机');
  return `${formatPlatformBadge(platform, remote)} · ${displayName}`;
}

export function compareGroupedAgents(
  a: { nodeId?: string | null; nodeName?: string | null; isCoordinator: boolean; name: string },
  b: { nodeId?: string | null; nodeName?: string | null; isCoordinator: boolean; name: string },
): number {
  const aRemote = isRemoteNode(normalizePeerId(a.nodeId));
  const bRemote = isRemoteNode(normalizePeerId(b.nodeId));
  if (aRemote !== bRemote) return aRemote ? 1 : -1;

  const aGroup = formatAgentNodeGroup(a.nodeId, a.nodeName);
  const bGroup = formatAgentNodeGroup(b.nodeId, b.nodeName);
  if (aGroup !== bGroup) return aGroup.localeCompare(bGroup, 'zh-CN');

  if (a.isCoordinator !== b.isCoordinator) return a.isCoordinator ? -1 : 1;

  return a.name.localeCompare(b.name, 'zh-CN');
}

export function isFridayAgent(
  agent: Pick<TaskAgentRecord, 'isCoordinator'>,
): boolean {
  return agent.isCoordinator;
}

/** Fetches active workbench agents across nodes via `GET /api/agents?scope=all`. */
export async function fetchAllAgents(scope: 'all' | 'local' = 'all'): Promise<TaskAgentRecord[]> {
  const response = await api.agents.list({ scope });
  const data = await readApiJson<{ agents?: TaskAgentRecord[] }>(response);
  return Array.isArray(data.agents) ? data.agents : [];
}

export function normalizeTaskProjectMemberRecord(
  member: TaskProjectMemberRecord,
  fallbackNodeId?: string | null,
): TaskProjectMemberRecord {
  const projectNodeId = normalizePeerId(member.projectNodeId, fallbackNodeId);
  const agentNodeId = normalizePeerId(member.agentNodeId, fallbackNodeId);
  return {
    ...member,
    projectNodeId,
    agentNodeId,
    ...(member.agent
      ? {
          agent: {
            ...member.agent,
            nodeId: normalizePeerId(member.agent.nodeId, agentNodeId),
          },
        }
      : {}),
  };
}

/** Encodes a task's `(assigneeNodeId, assigneeAgentId)` into a composite FridaySelect value (`peerId:agentId`). */
export function resolveAssigneeCompositeValue(
  assigneeAgentId: string | null | undefined,
  assigneeNodeId: string | null | undefined,
  fallbackNodeId?: string | null,
  selfPeerId?: string | null,
): string {
  const trimmedAgentId = assigneeAgentId?.trim();
  if (!trimmedAgentId) return '';
  if (trimmedAgentId.includes(':')) {
    const parsed = parseMemberCompositeKey(trimmedAgentId);
    return makeMemberCompositeKey(
      normalizePeerId(parsed.nodeId ?? fallbackNodeId, selfPeerId),
      parsed.agentId,
    );
  }
  return makeMemberCompositeKey(
    normalizePeerId(assigneeNodeId || fallbackNodeId, selfPeerId),
    trimmedAgentId,
  );
}

/** Decodes a composite FridaySelect assignee value (`peerId:agentId`) into `{ assigneeAgentId, assigneeNodeId }`. */
export function decodeAssigneeCompositeValue(
  rawValue: string | null | undefined,
): { assigneeAgentId: string | null; assigneeNodeId: string | null } {
  const trimmed = rawValue?.trim() ?? '';
  if (!trimmed) {
    return { assigneeAgentId: null, assigneeNodeId: null };
  }
  const parsed = parseMemberCompositeKey(trimmed);
  const agentId = parsed.agentId.trim();
  if (!agentId) {
    return { assigneeAgentId: null, assigneeNodeId: null };
  }
  return {
    assigneeAgentId: agentId,
    assigneeNodeId: parsed.nodeId ? normalizePeerId(parsed.nodeId) : null,
  };
}

function normalizeExtendedTaskMembers(
  task: ExtendedWorkbenchTask | undefined,
  fallbackNodeId?: string | null,
): ExtendedWorkbenchTask | undefined {
  if (!task || !Array.isArray(task.members)) return task;
  return {
    ...task,
    members: task.members.map((member) => normalizeTaskProjectMemberRecord(member, fallbackNodeId)),
  };
}

/** Fetches active bound members of a project via `GET /api/tasks/:taskId/members`. */
export async function fetchTaskMembers(
  taskId: string,
  nodeId?: string,
): Promise<TaskProjectMemberRecord[]> {
  const response = await authenticatedFetch(
    withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}/members`, nodeId),
  );
  const data = await readApiJson<{ members?: TaskProjectMemberRecord[] }>(response);
  return Array.isArray(data.members)
    ? data.members.map((member) => normalizeTaskProjectMemberRecord(member, nodeId))
    : [];
}

/** Binds an existing agent to a project via `POST /api/tasks/:taskId/members` using canonical peerIds. */
export async function bindTaskMember(
  taskId: string,
  payload: { agentId: string; agentNodeId?: string; memberRole?: TaskProjectMemberRole },
  nodeId?: string,
): Promise<{ member: TaskProjectMemberRecord; task?: ExtendedWorkbenchTask }> {
  const outboundPayload = {
    ...payload,
    ...(payload.agentNodeId?.trim()
      ? { agentNodeId: normalizePeerId(payload.agentNodeId) }
      : {}),
  };
  const response = await authenticatedFetch(
    withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}/members`, nodeId),
    {
      method: 'POST',
      body: JSON.stringify(outboundPayload),
    },
  );
  const result = await readApiJson<{ member: TaskProjectMemberRecord; task?: ExtendedWorkbenchTask }>(response);
  return {
    ...result,
    member: result.member ? normalizeTaskProjectMemberRecord(result.member, nodeId) : result.member,
    ...(result.task ? { task: normalizeExtendedTaskMembers(result.task, nodeId) } : {}),
  };
}

/** Unbinds an agent from a project via `DELETE /api/tasks/:taskId/members/:agentId?agentNodeId=<peerId>`. */
export async function unbindTaskMember(
  taskId: string,
  agentId: string,
  nodeId?: string,
  agentNodeId?: string,
): Promise<{ removed: boolean; agentId: string; task?: ExtendedWorkbenchTask }> {
  const canonicalAgentNodeId = agentNodeId?.trim() ? normalizePeerId(agentNodeId) : undefined;
  const querySuffix = canonicalAgentNodeId
    ? `?agentNodeId=${encodeURIComponent(canonicalAgentNodeId)}`
    : '';
  const response = await authenticatedFetch(
    withNodeApiPrefix(
      `/api/tasks/${encodeURIComponent(taskId)}/members/${encodeURIComponent(agentId)}${querySuffix}`,
      nodeId,
    ),
    { method: 'DELETE' },
  );
  const result = await readApiJson<{ removed: boolean; agentId: string; task?: ExtendedWorkbenchTask }>(response);
  return {
    ...result,
    ...(result.task ? { task: normalizeExtendedTaskMembers(result.task, nodeId) } : {}),
  };
}

/** Closes & archives a project via `POST /api/tasks/:taskId/close`. */
export async function closeWorkbenchTask(
  taskId: string,
  mode: TaskCloseMode,
  nodeId?: string,
): Promise<CloseTaskResult> {
  const response = await authenticatedFetch(
    withNodeApiPrefix(`/api/tasks/${encodeURIComponent(taskId)}/close`, nodeId),
    {
      method: 'POST',
      body: JSON.stringify({ mode }),
    },
  );
  const result = await readApiJson<CloseTaskResult>(response);
  return {
    ...result,
    ...(result.task ? { task: normalizeExtendedTaskMembers(result.task, nodeId) ?? result.task } : {}),
    unboundMembers: Array.isArray(result.unboundMembers)
      ? result.unboundMembers.map((member) => normalizeTaskProjectMemberRecord(member, nodeId))
      : [],
    notifyMembers: Array.isArray(result.notifyMembers)
      ? result.notifyMembers.map((member) => normalizeTaskProjectMemberRecord(member, nodeId))
      : [],
  };
}
