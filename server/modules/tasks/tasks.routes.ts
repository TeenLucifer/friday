import express from 'express';
import type { Request, RequestHandler, Response } from 'express';

import type {
  CreateTaskInput,
  ListTasksQueryOptions,
  TaskMemberBindingInput,
  TaskPriority,
  TaskSessionBinding,
  TasksService,
  TaskStatus,
  UpdateTaskInput,
} from '@/modules/tasks/tasks.service.js';
import type { GroupChannelSummary, LLMProvider, TaskCloseMode } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

export type ProjectGroupChannelMemberPayload = {
  agentId: string;
  agentNodeId?: string;
  memberRole?: string;
  taskId?: string | null;
  sessionId?: string | null;
  name?: string | null;
  role?: string | null;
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

function readBody(request: Request): Record<string, unknown> {
  return typeof request.body === 'object' && request.body !== null
    ? (request.body as Record<string, unknown>)
    : {};
}

function parsePositiveIntParam(raw: unknown, code: string, label: string): number {
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new AppError(`Invalid ${label}`, { code, statusCode: 400 });
  }
  return parsed;
}

function wrapRoute(handler: (request: Request, response: Response) => Promise<void>): RequestHandler {
  return async (request, response, next) => {
    try {
      await handler(request, response);
    } catch (error) {
      if (error instanceof AppError) {
        response.status(error.statusCode).json({ error: error.message, code: error.code });
        return;
      }
      next(error);
    }
  };
}

/** Builds the Express router mounted at /api/tasks by the server composition root. */
export function createTasksRouter(
  service: TasksService,
  options: TasksRouterOptions = {},
): express.Router {
  const router = express.Router();

  router.get('/', wrapRoute(async (request, response) => {
    const queryOptions: ListTasksQueryOptions = {};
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
    if (typeof request.query.query === 'string' && request.query.query.trim()) {
      queryOptions.query = request.query.query.trim();
    }
    response.json(await service.listTasksPayload(queryOptions));
  }));

  router.get('/repos', wrapRoute(async (_request, response) => {
    response.json({ repos: await service.listAvailableRepos() });
  }));

  router.get('/:taskId', wrapRoute(async (request, response) => {
    const taskId = String(request.params.taskId);
    const task = await service.readTask(taskId);
    if (!task) {
      throw new AppError(`Task "${taskId}" not found`, { code: 'TASK_NOT_FOUND', statusCode: 404 });
    }
    response.json({ task });
  }));

  router.post('/', wrapRoute(async (request, response) => {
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
      repos: Array.isArray(body.repos) ? (body.repos as string[]) : undefined,
      sessions: Array.isArray(body.sessions) ? (body.sessions as TaskSessionBinding[]) : undefined,
      members: readMemberBindings(body.members),
      goal: typeof body.goal === 'string' ? body.goal : undefined,
    };
    const task = await service.createTask(input);
    response.status(201).json({ task });
  }));

  router.patch('/:taskId', wrapRoute(async (request, response) => {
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
      repos: Array.isArray(body.repos) ? (body.repos as string[]) : undefined,
      sessions: Array.isArray(body.sessions) ? (body.sessions as TaskSessionBinding[]) : undefined,
    };
    const task = await service.updateTask(String(request.params.taskId), patch);
    response.json({ task });
  }));

  router.post('/:taskId/sessions', wrapRoute(async (request, response) => {
    const body = readBody(request);
    const binding: TaskSessionBinding = {
      provider: body.provider as LLMProvider,
      id: typeof body.id === 'string' ? body.id : '',
      label: typeof body.label === 'string' ? body.label : undefined,
    };
    const task = await service.bindSession(String(request.params.taskId), binding);
    response.json({ task });
  }));

  router.patch('/:taskId/sessions/:sessionId', wrapRoute(async (request, response) => {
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

  router.delete('/:taskId/sessions/:sessionId', wrapRoute(async (request, response) => {
    const provider = typeof request.query.provider === 'string' ? request.query.provider : undefined;
    const task = await service.unbindSession(String(request.params.taskId), String(request.params.sessionId), provider);
    response.json({ task });
  }));

  router.post('/:taskId/checklist', wrapRoute(async (request, response) => {
    const body = readBody(request);
    const result = await service.addChecklistItem(String(request.params.taskId), {
      text: typeof body.text === 'string' ? body.text : '',
      done: typeof body.done === 'boolean' ? body.done : undefined,
      sortOrder: typeof body.sortOrder === 'number' && Number.isFinite(body.sortOrder) ? Math.floor(body.sortOrder) : undefined,
    });
    response.status(201).json(result);
  }));

  router.patch('/:taskId/checklist/:itemId', wrapRoute(async (request, response) => {
    const body = readBody(request);
    const itemId = parsePositiveIntParam(request.params.itemId, 'INVALID_CHECKLIST_ITEM', 'checklist item ID');
    const result = await service.updateChecklistItem(String(request.params.taskId), itemId, {
      text: typeof body.text === 'string' ? body.text : undefined,
      done: typeof body.done === 'boolean' ? body.done : undefined,
      sortOrder: typeof body.sortOrder === 'number' && Number.isFinite(body.sortOrder) ? Math.floor(body.sortOrder) : undefined,
    });
    response.json(result);
  }));

  router.delete('/:taskId/checklist/:itemId', wrapRoute(async (request, response) => {
    const itemId = parsePositiveIntParam(request.params.itemId, 'INVALID_CHECKLIST_ITEM', 'checklist item ID');
    const result = await service.deleteChecklistItem(String(request.params.taskId), itemId);
    response.json(result);
  }));

  router.post('/:taskId/artifacts', wrapRoute(async (request, response) => {
    const body = readBody(request);
    const result = await service.addArtifact(String(request.params.taskId), {
      path: typeof body.path === 'string' ? body.path : '',
      label: typeof body.label === 'string' ? body.label : undefined,
    });
    response.status(201).json(result);
  }));

  router.delete('/:taskId/artifacts/:artifactId', wrapRoute(async (request, response) => {
    const artifactId = parsePositiveIntParam(request.params.artifactId, 'INVALID_ARTIFACT', 'artifact ID');
    const result = await service.deleteArtifact(String(request.params.taskId), artifactId);
    response.json(result);
  }));

  router.get('/:taskId/members', wrapRoute(async (request, response) => {
    const includeUnbound = request.query.includeUnbound === '1' || request.query.includeUnbound === 'true';
    const members = await service.listTaskMembers(String(request.params.taskId), { includeUnbound });
    response.json({ members });
  }));

  router.post('/:taskId/members', wrapRoute(async (request, response) => {
    const body = readBody(request);
    const result = await service.bindTaskMember(String(request.params.taskId), {
      agentId: typeof body.agentId === 'string' ? body.agentId : '',
      agentNodeId: typeof body.agentNodeId === 'string' ? body.agentNodeId : undefined,
      memberRole: typeof body.memberRole === 'string' ? body.memberRole : undefined,
    });
    response.status(201).json(result);
  }));

  router.delete('/:taskId/members/:agentId', wrapRoute(async (request, response) => {
    const result = await service.unbindTaskMember(
      String(request.params.taskId),
      String(request.params.agentId),
    );
    response.json(result);
  }));

  router.post('/:taskId/close', wrapRoute(async (request, response) => {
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
    response.json(result);
  }));

  router.post('/:taskId/group-chat', wrapRoute(async (request, response) => {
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

    const [members, allTasksPayload] = await Promise.all([
      service.listTaskMembers(task.id, { includeUnbound: false }),
      service.listTasksPayload({ includeArchived: true }),
    ]);

    const taskIdBySessionId = new Map<string, string>();
    for (const candidateTask of allTasksPayload.tasks) {
      for (const session of candidateTask.sessions) {
        const cleanSid = session.id.trim().toLowerCase();
        if (cleanSid && !taskIdBySessionId.has(cleanSid)) {
          taskIdBySessionId.set(cleanSid, candidateTask.id);
        }
      }
    }

    const resolvedMembers: ProjectGroupChannelMemberPayload[] = members.map((member) => {
      const sessionId = member.agent?.sessionId?.trim() || null;
      const matchedTaskId = sessionId ? taskIdBySessionId.get(sessionId.toLowerCase()) ?? null : null;
      return {
        agentId: member.agentId,
        agentNodeId: member.agentNodeId,
        memberRole: member.memberRole,
        taskId: matchedTaskId,
        sessionId,
        name: member.agent?.name ?? member.agentId,
        role: member.agent?.role ?? null,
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

  router.delete('/:taskId', wrapRoute(async (request, response) => {
    const result = await service.deleteTask(String(request.params.taskId));
    response.json(result);
  }));

  return router;
}
