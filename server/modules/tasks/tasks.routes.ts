import express from 'express';
import type { NextFunction, Request, Response } from 'express';

import type {
  CreateTaskInput,
  ListTasksQueryOptions,
  TaskMemberBindingInput,
  TaskPriority,
  TasksService,
  TaskStatus,
  UpdateTaskInput,
} from '@/modules/tasks/tasks.service.js';
import type { GroupChannelSummary, LLMProvider, TaskCloseMode } from '@/shared/types.js';
import { AppError, asyncHandler, readBody } from '@/shared/utils.js';

export type ProjectGroupChannelMemberPayload = {
  agentId: string;
  agentNodeId?: string;
  memberRole?: string;
  taskId?: string | null;
  sessionId?: string | null;
  name?: string | null;
  isCoordinator?: boolean;
  avatarPokemonId?: number | null;
};

export type EnsureProjectGroupChannelHandler = (input: {
  projectId: string;
  projectNodeId?: string;
  projectTitle: string;
  avatar?: string | null;
  members: ProjectGroupChannelMemberPayload[];
  systemNotice?: string | null;
  announceOnCreate?: boolean;
}) => { channel: GroupChannelSummary; created: boolean } | Promise<{ channel: GroupChannelSummary; created: boolean }>;

export type TasksRouterOptions = {
  getEnsureProjectGroupChannel?: () => EnsureProjectGroupChannelHandler | null | undefined;
};

const VALID_QUERY_STATUSES = new Set<TaskStatus>(['todo', 'in_progress', 'in_review', 'done', 'archived']);

function readMemberBindings(raw: unknown): TaskMemberBindingInput[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const results: TaskMemberBindingInput[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      results.push({ agentId: item.trim() });
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const agentId = typeof obj.agentId === 'string' ? obj.agentId.trim() : '';
      if (!agentId) continue;
      results.push({
        agentId,
        ...(typeof obj.agentNodeId === 'string' && obj.agentNodeId.trim()
          ? { agentNodeId: obj.agentNodeId.trim() }
          : {}),
        ...(typeof obj.memberRole === 'string' && obj.memberRole.trim()
          ? { memberRole: obj.memberRole.trim() }
          : {}),
      });
    }
  }
  return results;
}

function parsePositiveIntParam(raw: unknown, code: string, label: string): number {
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new AppError(`Invalid ${label}`, { code, statusCode: 400 });
  }
  return parsed;
}

/** Builds the Express router mounted at /api/tasks by the server composition root. */
export function createTasksRouter(
  service: TasksService,
  options: TasksRouterOptions = {},
): express.Router {
  const router = express.Router();

  router.get('/', asyncHandler(async (request, response) => {
    const queryOptions: ListTasksQueryOptions = {};
    const scopeRaw = typeof request.query.scope === 'string' ? request.query.scope.trim().toLowerCase() : '';
    if (scopeRaw === 'all' || scopeRaw === 'local') {
      queryOptions.scope = scopeRaw;
    }
    if (typeof request.query.nodeId === 'string' && request.query.nodeId.trim()) {
      queryOptions.nodeId = request.query.nodeId.trim();
    }
    const includeArchivedRaw = request.query.includeArchived;
    if (includeArchivedRaw === '1' || includeArchivedRaw === 'true') {
      queryOptions.includeArchived = true;
    }
    if (typeof request.query.status === 'string' && request.query.status.trim()) {
      const candidate = request.query.status.trim() as TaskStatus;
      if (VALID_QUERY_STATUSES.has(candidate)) {
        queryOptions.status = candidate;
      }
    }
    if (typeof request.query.parentId === 'string') {
      queryOptions.parentId = request.query.parentId.trim() || null;
    }
    if (typeof request.query.assigneeAgentId === 'string' && request.query.assigneeAgentId.trim()) {
      queryOptions.assigneeAgentId = request.query.assigneeAgentId.trim();
    }
    if (typeof request.query.assigneeNodeId === 'string' && request.query.assigneeNodeId.trim()) {
      queryOptions.assigneeNodeId = request.query.assigneeNodeId.trim();
    }
    if (typeof request.query.query === 'string' && request.query.query.trim()) {
      queryOptions.query = request.query.query.trim();
    }
    response.json(await service.listTasksPayload(queryOptions));
  }));

  router.get('/repos', asyncHandler(async (_request, response) => {
    response.json({ repos: await service.listAvailableRepos() });
  }));

  router.post('/open-folder', asyncHandler(async (request, response) => {
    const body = readBody(request);
    const result = await service.openFolderTask({
      folderPath: typeof body.folderPath === 'string' ? body.folderPath : '',
      title: typeof body.title === 'string' ? body.title : undefined,
    });
    const syncOps = result.created ? service.getLastEmittedSyncOps(result.task.id) : [];
    response.status(result.created ? 201 : 200).json({
      ...result,
      ...(syncOps.length === 1 ? { syncOp: syncOps[0] } : syncOps.length > 1 ? { syncOps } : {}),
    });
  }));

  router.get('/:taskId', asyncHandler(async (request, response) => {
    const taskId = String(request.params.taskId);
    const task = await service.readTask(taskId);
    if (!task) {
      throw new AppError(`Task "${taskId}" not found`, { code: 'TASK_NOT_FOUND', statusCode: 404 });
    }
    response.json({ task });
  }));

  router.post('/', asyncHandler(async (request, response) => {
    const body = readBody(request);
    const input: CreateTaskInput = {
      id: typeof body.id === 'string' ? body.id : undefined,
      title: typeof body.title === 'string' ? body.title : '',
      parentId: body.parentId === null ? null : (typeof body.parentId === 'string' ? body.parentId : undefined),
      status: body.status as TaskStatus | undefined,
      priority: body.priority as TaskPriority | undefined,
      sortOrder: typeof body.sortOrder === 'number' && Number.isFinite(body.sortOrder) ? Math.floor(body.sortOrder) : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
      ...('avatar' in body ? { avatar: body.avatar as string | null } : {}),
      avatarPokemonId: body.avatarPokemonId === null
        ? null
        : (typeof body.avatarPokemonId === 'number' && Number.isInteger(body.avatarPokemonId) ? body.avatarPokemonId : undefined),
      assigneeAgentId: body.assigneeAgentId === null
        ? null
        : (typeof body.assigneeAgentId === 'string' ? body.assigneeAgentId : undefined),
      assigneeNodeId: body.assigneeNodeId === null
        ? null
        : (typeof body.assigneeNodeId === 'string' ? body.assigneeNodeId : undefined),
      repos: Array.isArray(body.repos) ? (body.repos as string[]) : undefined,
      members: readMemberBindings(body.members),
      goal: typeof body.goal === 'string' ? body.goal : undefined,
    };
    const task = await service.createTask(input);
    const syncOps = service.getLastEmittedSyncOps(task.id);
    response.status(201).json({
      task,
      ...(syncOps.length === 1 ? { syncOp: syncOps[0] } : syncOps.length > 1 ? { syncOps } : {}),
    });
  }));

  router.patch('/:taskId', asyncHandler(async (request, response) => {
    const body = readBody(request);
    const patch: UpdateTaskInput = {
      title: typeof body.title === 'string' ? body.title : undefined,
      parentId: body.parentId === null ? null : (typeof body.parentId === 'string' ? body.parentId : undefined),
      status: body.status as TaskStatus | undefined,
      priority: body.priority as TaskPriority | undefined,
      sortOrder: typeof body.sortOrder === 'number' && Number.isFinite(body.sortOrder) ? Math.floor(body.sortOrder) : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
      ...('avatar' in body ? { avatar: body.avatar as string | null } : {}),
      avatarPokemonId: body.avatarPokemonId === null
        ? null
        : (typeof body.avatarPokemonId === 'number' && Number.isInteger(body.avatarPokemonId) ? body.avatarPokemonId : undefined),
      assigneeAgentId: body.assigneeAgentId === null
        ? null
        : (typeof body.assigneeAgentId === 'string' ? body.assigneeAgentId : undefined),
      assigneeNodeId: body.assigneeNodeId === null
        ? null
        : (typeof body.assigneeNodeId === 'string' ? body.assigneeNodeId : undefined),
      repos: Array.isArray(body.repos) ? (body.repos as string[]) : undefined,
    };
    const task = await service.updateTask(String(request.params.taskId), patch);
    const syncOps = service.getLastEmittedSyncOps(task.id);
    response.json({
      task,
      ...(syncOps.length === 1 ? { syncOp: syncOps[0] } : syncOps.length > 1 ? { syncOps } : {}),
    });
  }));

  router.patch('/:taskId/sessions/:sessionId', asyncHandler(async (request, response) => {
    const body = readBody(request);
    if (typeof body.label !== 'string') {
      throw new AppError('Session label must be a string', {
        code: 'INVALID_SESSION_LABEL',
        statusCode: 400,
      });
    }
    let provider: LLMProvider | undefined;
    if (body.provider !== undefined) {
      if (typeof body.provider !== 'string' || !body.provider.trim()) {
        throw new AppError('Provider must be a non-empty string', {
          code: 'INVALID_PROVIDER',
          statusCode: 400,
        });
      }
      provider = body.provider.trim() as LLMProvider;
    }
    const result = await service.renameSession(
      String(request.params.taskId),
      String(request.params.sessionId),
      body.label,
      provider,
    );
    response.json(result);
  }));

  router.post('/:taskId/checklist', asyncHandler(async (request, response) => {
    const body = readBody(request);
    const result = await service.addChecklistItem(String(request.params.taskId), {
      text: typeof body.text === 'string' ? body.text : '',
      done: typeof body.done === 'boolean' ? body.done : undefined,
      sortOrder: typeof body.sortOrder === 'number' && Number.isFinite(body.sortOrder) ? Math.floor(body.sortOrder) : undefined,
    });
    response.status(201).json(result);
  }));

  router.patch('/:taskId/checklist/:itemId', asyncHandler(async (request, response) => {
    const body = readBody(request);
    const itemId = parsePositiveIntParam(request.params.itemId, 'INVALID_CHECKLIST_ITEM', 'checklist item ID');
    const result = await service.updateChecklistItem(String(request.params.taskId), itemId, {
      text: typeof body.text === 'string' ? body.text : undefined,
      done: typeof body.done === 'boolean' ? body.done : undefined,
      sortOrder: typeof body.sortOrder === 'number' && Number.isFinite(body.sortOrder) ? Math.floor(body.sortOrder) : undefined,
    });
    response.json(result);
  }));

  router.delete('/:taskId/checklist/:itemId', asyncHandler(async (request, response) => {
    const itemId = parsePositiveIntParam(request.params.itemId, 'INVALID_CHECKLIST_ITEM', 'checklist item ID');
    const result = await service.deleteChecklistItem(String(request.params.taskId), itemId);
    response.json(result);
  }));

  router.post('/:taskId/artifacts', asyncHandler(async (request, response) => {
    const body = readBody(request);
    const result = await service.addArtifact(String(request.params.taskId), {
      path: typeof body.path === 'string' ? body.path : '',
      label: typeof body.label === 'string' ? body.label : undefined,
    });
    response.status(201).json(result);
  }));

  router.delete('/:taskId/artifacts/:artifactId', asyncHandler(async (request, response) => {
    const artifactId = parsePositiveIntParam(request.params.artifactId, 'INVALID_ARTIFACT', 'artifact ID');
    const result = await service.deleteArtifact(String(request.params.taskId), artifactId);
    response.json(result);
  }));

  router.get('/:taskId/members', asyncHandler(async (request, response) => {
    const includeUnbound = request.query.includeUnbound === '1' || request.query.includeUnbound === 'true';
    const members = await service.listTaskMembers(String(request.params.taskId), { includeUnbound });
    response.json({ members });
  }));

  router.post('/:taskId/members', asyncHandler(async (request, response) => {
    const body = readBody(request);
    const result = await service.bindTaskMember(String(request.params.taskId), {
      agentId: typeof body.agentId === 'string' ? body.agentId : '',
      agentNodeId: typeof body.agentNodeId === 'string' ? body.agentNodeId : undefined,
      memberRole: typeof body.memberRole === 'string' ? body.memberRole : undefined,
    });
    const syncOps = service.getLastEmittedSyncOps(String(request.params.taskId));
    response.status(201).json({
      ...result,
      ...(syncOps.length === 1 ? { syncOp: syncOps[0] } : syncOps.length > 1 ? { syncOps } : {}),
    });
  }));

  router.delete('/:taskId/members/:agentId', asyncHandler(async (request, response) => {
    const body = readBody(request);
    const queryAgentNodeId = typeof request.query.agentNodeId === 'string'
      ? request.query.agentNodeId.trim()
      : '';
    const bodyAgentNodeId = typeof body.agentNodeId === 'string'
      ? body.agentNodeId.trim()
      : '';
    const agentNodeId = queryAgentNodeId || bodyAgentNodeId || undefined;
    const result = await service.unbindTaskMember(
      String(request.params.taskId),
      String(request.params.agentId),
      agentNodeId,
    );
    const syncOps = service.getLastEmittedSyncOps(String(request.params.taskId));
    response.json({
      ...result,
      ...(syncOps.length === 1 ? { syncOp: syncOps[0] } : syncOps.length > 1 ? { syncOps } : {}),
    });
  }));

  router.post('/:taskId/close', asyncHandler(async (request, response) => {
    const body = readBody(request);
    const rawMode = typeof body.mode === 'string' ? body.mode.trim() : 'archive_only';
    if (rawMode !== 'summarize_and_archive' && rawMode !== 'archive_only') {
      throw new AppError(`Invalid close mode "${rawMode}"`, {
        code: 'INVALID_CLOSE_MODE',
        statusCode: 400,
      });
    }
    const result = await service.closeTask(String(request.params.taskId), {
      mode: rawMode as TaskCloseMode,
    });
    const syncOps = service.getLastEmittedSyncOps(String(request.params.taskId));
    response.json({
      ...result,
      ...(syncOps.length === 1 ? { syncOp: syncOps[0] } : syncOps.length > 1 ? { syncOps } : {}),
    });
  }));

  router.post('/:taskId/group-chat', asyncHandler(async (request, response) => {
    const ensureChannel = options.getEnsureProjectGroupChannel?.();
    if (!ensureChannel) {
      throw new AppError('Project group chat service is not configured', {
        code: 'GROUP_CHAT_UNAVAILABLE',
        statusCode: 503,
      });
    }

    const taskId = String(request.params.taskId);
    const task = await service.readTask(taskId);
    if (!task) {
      throw new AppError(`Task "${taskId}" not found`, { code: 'TASK_NOT_FOUND', statusCode: 404 });
    }

    const members = await service.listTaskMembers(task.id, { includeUnbound: false });
    const resolvedMembers: ProjectGroupChannelMemberPayload[] = members.map((member) => {
      const sessionId = member.agent?.sessionId?.trim() || null;
      const matchedTaskId = member.agent?.isCoordinator ? '_friday' : null;
      return {
        agentId: member.agentId,
        agentNodeId: member.agentNodeId,
        memberRole: member.memberRole,
        taskId: matchedTaskId,
        sessionId,
        // Leave missing fields to the authoritative remote mirror in group chat.
        name: member.agent?.name,
        isCoordinator: member.agent?.isCoordinator,
        avatarPokemonId: member.agent?.avatarPokemonId ?? null,
      };
    });

    const result = await ensureChannel({
      projectId: task.id,
      projectNodeId: task.nodeId,
      projectTitle: task.title,
      avatar: task.avatar ?? null,
      members: resolvedMembers,
    });

    response.status(result.created ? 201 : 200).json({
      ok: true,
      channel: result.channel,
      created: result.created,
    });
  }));

  router.delete('/:taskId', asyncHandler(async (request, response) => {
    const result = await service.deleteTask(String(request.params.taskId));
    response.json(result);
  }));

  router.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
    if (error instanceof AppError) {
      response.status(error.statusCode).json({ error: error.message, code: error.code });
      return;
    }
    next(error);
  });

  return router;
}
