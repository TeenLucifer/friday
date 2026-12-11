import { AGENT_POKEMON_POOL, FRIDAY_POKEMON, type PokemonAvatarSpec } from '@/modules/group-chat';
import { api, authenticatedFetch, readApiJson } from '@/shared/api';
import {
  COORDINATOR_TASK_ID,
  formatPlatformBadge,
  fromTargetNodePerspective,
  isRemoteNodeId,
  normalizeNodeId,
  toTargetNodePerspective,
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
  role: string;
  provider: string;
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
    role: string;
    provider: string;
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

/** `WorkbenchTask` enriched with FRIDAY 2.0 5-state status, assignee, and bound project members. */
export type ExtendedWorkbenchTask = Omit<WorkbenchTask, 'status'> & {
  status: BoardTaskStatus;
  assigneeAgentId?: string | null;
  assigneeNodeId?: string | null;
  members?: TaskProjectMemberRecord[];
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
    dotClass: 'bg-amber-500',
    accentBorderClass: 'border-amber-500/60',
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

let cachedPokemonById: Map<number, PokemonAvatarSpec> | null = null;

function getPokemonByIdMap(): Map<number, PokemonAvatarSpec> {
  if (!cachedPokemonById) {
    const map = new Map<number, PokemonAvatarSpec>();
    if (FRIDAY_POKEMON?.id != null) {
      map.set(FRIDAY_POKEMON.id, FRIDAY_POKEMON);
    }
    if (Array.isArray(AGENT_POKEMON_POOL)) {
      for (const spec of AGENT_POKEMON_POOL) {
        map.set(spec.id, spec);
      }
    }
    cachedPokemonById = map;
  }
  return cachedPokemonById;
}

export function resolvePokemonSpecById(pokemonId: number | null | undefined): PokemonAvatarSpec | undefined {
  if (typeof pokemonId !== 'number' || !Number.isFinite(pokemonId)) return undefined;
  return getPokemonByIdMap().get(pokemonId);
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

export const CANONICAL_ROLE_RANK = new Map<string, number>([
  ['总控', 0],
  ['工程全栈', 1],
  ['算法全栈', 2],
  ['项目验收', 3],
]);

export function makeMemberCompositeKey(nodeId?: string | null, agentId?: string | null): string {
  return `${normalizeNodeId(nodeId)}:${agentId ?? ''}`;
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
  const normalized = normalizeNodeId(nodeId);
  const remote = isRemoteNodeId(normalized);
  const displayName = nodeName?.trim() || (remote ? normalized : '本机');
  return `${formatPlatformBadge(platform, remote)} · ${displayName}`;
}

export function compareGroupedAgents(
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

export function isFridayAgent(
  agent: Pick<TaskAgentRecord, 'id'> & { name?: string | null; role?: string | null },
): boolean {
  const cleanRole = agent.role?.trim();
  if (cleanRole) {
    return cleanRole === '总控';
  }
  return agent.id.trim().toLowerCase() === COORDINATOR_TASK_ID;
}

/** Fetches active workbench agents across nodes via `GET /api/agents?scope=all`. */
export async function fetchAllAgents(scope: 'all' | 'local' = 'all'): Promise<TaskAgentRecord[]> {
  const response = await api.agents.list({ scope });
  const data = await readApiJson<{ agents?: TaskAgentRecord[] }>(response);
  return Array.isArray(data.agents) ? data.agents : [];
}

export function normalizeTaskProjectMemberRecord(
  member: TaskProjectMemberRecord,
  sourceNodeId?: string | null,
): TaskProjectMemberRecord {
  const normalizedSource = normalizeNodeId(sourceNodeId);
  if (!isRemoteNodeId(normalizedSource)) {
    return member;
  }

  return {
    ...member,
    projectNodeId: fromTargetNodePerspective(member.projectNodeId, normalizedSource),
    agentNodeId: fromTargetNodePerspective(member.agentNodeId, normalizedSource),
    ...(member.agent
      ? {
          agent: {
            ...member.agent,
            nodeId: fromTargetNodePerspective(member.agent.nodeId, normalizedSource),
          },
        }
      : {}),
  };
}

/** Encodes a task's `(assigneeNodeId, assigneeAgentId)` into a composite FridaySelect value (`nodeId:agentId`). */
export function resolveAssigneeCompositeValue(
  assigneeAgentId: string | null | undefined,
  assigneeNodeId: string | null | undefined,
  fallbackNodeId?: string | null,
): string {
  const trimmedAgentId = assigneeAgentId?.trim();
  if (!trimmedAgentId) return '';
  if (trimmedAgentId.includes(':')) {
    const parsed = parseMemberCompositeKey(trimmedAgentId);
    return makeMemberCompositeKey(parsed.nodeId ?? fallbackNodeId, parsed.agentId);
  }
  return makeMemberCompositeKey(assigneeNodeId || fallbackNodeId, trimmedAgentId);
}

/** Decodes a composite FridaySelect assignee value (`nodeId:agentId`) into `{ assigneeAgentId, assigneeNodeId }`. */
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
    assigneeNodeId: parsed.nodeId ? normalizeNodeId(parsed.nodeId) : null,
  };
}

function normalizeExtendedTaskMembers(
  task: ExtendedWorkbenchTask | undefined,
  sourceNodeId?: string | null,
): ExtendedWorkbenchTask | undefined {
  if (!task || !Array.isArray(task.members)) return task;
  const normalizedSource = normalizeNodeId(sourceNodeId);
  if (!isRemoteNodeId(normalizedSource)) return task;
  return {
    ...task,
    members: task.members.map((member) => normalizeTaskProjectMemberRecord(member, normalizedSource)),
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

/** Binds an existing agent to a project via `POST /api/tasks/:taskId/members`. */
export async function bindTaskMember(
  taskId: string,
  payload: { agentId: string; agentNodeId?: string; memberRole?: TaskProjectMemberRole },
  nodeId?: string,
): Promise<{ member: TaskProjectMemberRecord; task?: ExtendedWorkbenchTask }> {
  const outboundPayload = {
    ...payload,
    ...(payload.agentNodeId?.trim()
      ? { agentNodeId: toTargetNodePerspective(payload.agentNodeId, nodeId) }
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

/** Unbinds an agent from a project via `DELETE /api/tasks/:taskId/members/:agentId`. */
export async function unbindTaskMember(
  taskId: string,
  agentId: string,
  nodeId?: string,
  agentNodeId?: string,
): Promise<{ removed: boolean; agentId: string; task?: ExtendedWorkbenchTask }> {
  const outboundAgentNodeId = agentNodeId?.trim()
    ? toTargetNodePerspective(agentNodeId, nodeId)
    : undefined;
  const querySuffix = outboundAgentNodeId
    ? `?agentNodeId=${encodeURIComponent(outboundAgentNodeId)}`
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
