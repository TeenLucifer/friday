import express from 'express';
import type { NextFunction, Request, Response } from 'express';

import type {
  AgentsService,
  CreateAgentInput,
  InitialProjectAssignment,
  ListAgentsQueryOptions,
  UpdateAgentInput,
} from '@/modules/agents/agents.service.js';
import type { AgentStatus } from '@/shared/types.js';
import { AppError, asyncHandler } from '@/shared/utils.js';

function readBody(request: Request): Record<string, unknown> {
  return typeof request.body === 'object' && request.body !== null
    ? (request.body as Record<string, unknown>)
    : {};
}

function readInitialProjects(raw: unknown): InitialProjectAssignment[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const results: InitialProjectAssignment[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      results.push(item.trim());
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const projectId = typeof obj.projectId === 'string' ? obj.projectId.trim() : '';
      if (!projectId) continue;
      const memberRole = typeof obj.memberRole === 'string' && obj.memberRole.trim()
        ? obj.memberRole.trim()
        : undefined;
      results.push({ projectId, ...(memberRole ? { memberRole } : {}) });
    }
  }
  return results;
}

/** Builds the Express router mounted at `/api/agents` by the server composition root. */
export function createAgentsRouter(service: AgentsService): express.Router {
  const router = express.Router();

  router.get('/templates', asyncHandler(async (_request, response) => {
    response.json(service.listTemplates());
  }));

  router.put('/templates/global', asyncHandler(async (request, response) => {
    const body = readBody(request);
    if (typeof body.content !== 'string') {
      throw new AppError('Template content must be a string', {
        code: 'INVALID_TEMPLATE_CONTENT',
        statusCode: 400,
      });
    }
    response.json(service.updateGlobalTemplate(body.content));
  }));

  router.post('/templates/roles', asyncHandler(async (request, response) => {
    const body = readBody(request);
    const result = service.createRoleTemplate({
      roleName: typeof body.roleName === 'string' ? body.roleName : '',
      content: typeof body.content === 'string' ? body.content : '',
      sortOrder: typeof body.sortOrder === 'number' && Number.isFinite(body.sortOrder)
        ? Math.floor(body.sortOrder)
        : undefined,
    });
    response.status(201).json(result);
  }));

  router.put('/templates/roles/:roleName', asyncHandler(async (request, response) => {
    const body = readBody(request);
    const result = service.updateRoleTemplate(String(request.params.roleName), {
      newRoleName: typeof body.newRoleName === 'string' ? body.newRoleName : undefined,
      content: typeof body.content === 'string' ? body.content : undefined,
      sortOrder: typeof body.sortOrder === 'number' && Number.isFinite(body.sortOrder)
        ? Math.floor(body.sortOrder)
        : undefined,
      syncExistingAgents: typeof body.syncExistingAgents === 'boolean' ? body.syncExistingAgents : undefined,
    });
    response.json(result);
  }));

  router.delete('/templates/roles/:roleName', asyncHandler(async (request, response) => {
    response.json(service.deleteRoleTemplate(String(request.params.roleName)));
  }));

  router.get('/', asyncHandler(async (request, response) => {
    const queryOptions: ListAgentsQueryOptions = {};
    const scopeRaw = typeof request.query.scope === 'string' ? request.query.scope.trim().toLowerCase() : '';
    if (scopeRaw === 'all' || scopeRaw === 'local') {
      queryOptions.scope = scopeRaw;
    }
    const includeArchivedRaw = request.query.includeArchived;
    if (includeArchivedRaw === '1' || includeArchivedRaw === 'true') {
      queryOptions.includeArchived = true;
    }
    if (typeof request.query.role === 'string' && request.query.role.trim()) {
      queryOptions.role = request.query.role.trim();
    }
    if (typeof request.query.query === 'string' && request.query.query.trim()) {
      queryOptions.query = request.query.query.trim();
    }
    response.json(await service.listAgents(queryOptions));
  }));

  router.post('/', asyncHandler(async (request, response) => {
    const body = readBody(request);
    const input: CreateAgentInput = {
      id: typeof body.id === 'string' ? body.id : undefined,
      name: typeof body.name === 'string' ? body.name : '',
      role: typeof body.role === 'string' ? body.role : undefined,
      provider: typeof body.provider === 'string' ? body.provider : undefined,
      model: body.model === null ? null : (typeof body.model === 'string' ? body.model : undefined),
      reasoningEffort:
        body.reasoningEffort === null
          ? null
          : (typeof body.reasoningEffort === 'string' ? body.reasoningEffort : undefined),
      sessionId: body.sessionId === null ? null : (typeof body.sessionId === 'string' ? body.sessionId : undefined),
      avatarPokemonId: body.avatarPokemonId === null
        ? null
        : (typeof body.avatarPokemonId === 'number' ? body.avatarPokemonId : undefined),
      initialProjects: readInitialProjects(body.initialProjects),
      agentsMdOverride: typeof body.agentsMdOverride === 'string' ? body.agentsMdOverride : undefined,
      customAgentsMd: typeof body.customAgentsMd === 'string' ? body.customAgentsMd : undefined,
      extraInstructions: typeof body.extraInstructions === 'string' ? body.extraInstructions : undefined,
      launchCwd: typeof body.launchCwd === 'string' ? body.launchCwd : undefined,
    };
    const agent = await service.createAgent(input);
    const syncOps = service.getLastEmittedSyncOps(agent.id);
    response.status(201).json({
      agent,
      ...(syncOps.length === 1 ? { syncOp: syncOps[0] } : syncOps.length > 1 ? { syncOps } : {}),
    });
  }));

  router.get('/available-providers', asyncHandler(async (_request, response) => {
    response.json(await service.listAvailableProviders());
  }));

  router.get('/:agentId', asyncHandler(async (request, response) => {
    const agentId = String(request.params.agentId);
    const ownerPeerId = typeof request.query.nodeId === 'string' && request.query.nodeId.trim()
      ? request.query.nodeId.trim()
      : undefined;
    const agent = await service.getAgent(agentId, ownerPeerId);
    if (!agent) {
      throw new AppError(`Agent "${agentId}" not found`, { code: 'AGENT_NOT_FOUND', statusCode: 404 });
    }
    response.json({ agent });
  }));

  router.patch('/:agentId', asyncHandler(async (request, response) => {
    const body = readBody(request);
    const patch: UpdateAgentInput = {
      name: typeof body.name === 'string' ? body.name : undefined,
      role: typeof body.role === 'string' ? body.role : undefined,
      provider: typeof body.provider === 'string' ? body.provider : undefined,
      model: body.model === null ? null : (typeof body.model === 'string' ? body.model : undefined),
      reasoningEffort:
        body.reasoningEffort === null
          ? null
          : (typeof body.reasoningEffort === 'string' ? body.reasoningEffort : undefined),
      sessionId: body.sessionId === null ? null : (typeof body.sessionId === 'string' ? body.sessionId : undefined),
      avatarPokemonId: body.avatarPokemonId === null
        ? null
        : (typeof body.avatarPokemonId === 'number' ? body.avatarPokemonId : undefined),
      everstone: typeof body.everstone === 'boolean' ? body.everstone : undefined,
      launchCwd: typeof body.launchCwd === 'string' ? body.launchCwd : undefined,
      status: body.status as AgentStatus | undefined,
    };
    const agent = await service.updateAgent(String(request.params.agentId), patch);
    const syncOps = service.getLastEmittedSyncOps(agent.id);
    response.json({
      agent,
      ...(syncOps.length === 1 ? { syncOp: syncOps[0] } : syncOps.length > 1 ? { syncOps } : {}),
    });
  }));

  router.post('/:agentId/evolve', asyncHandler(async (request, response) => {
    const body = readBody(request);
    let targetPokemonId: number | undefined;
    if (body.targetPokemonId !== undefined && body.targetPokemonId !== null) {
      if (typeof body.targetPokemonId !== 'number' || !Number.isInteger(body.targetPokemonId)) {
        throw new AppError('targetPokemonId must be an integer', {
          code: 'EVOLUTION_NOT_AVAILABLE',
          statusCode: 400,
        });
      }
      targetPokemonId = body.targetPokemonId;
    }
    const result = await service.evolveAgent(String(request.params.agentId), { targetPokemonId });
    response.json(result);
  }));

  router.post('/:agentId/reset-session', asyncHandler(async (request, response) => {
    const result = await service.resetAgentSession(String(request.params.agentId));
    response.json(result);
  }));

  router.post('/:agentId/switch-provider', asyncHandler(async (request, response) => {
    const body = readBody(request);
    const targetProvider = typeof body.targetProvider === 'string' ? body.targetProvider.trim() : '';
    if (!targetProvider) {
      throw new AppError('targetProvider is required', {
        code: 'INVALID_TARGET_PROVIDER',
        statusCode: 400,
      });
    }
    const result = await service.switchAgentProvider(String(request.params.agentId), {
      targetProvider,
      model: body.model === null ? null : (typeof body.model === 'string' ? body.model : undefined),
      reasoningEffort:
        body.reasoningEffort === null
          ? null
          : (typeof body.reasoningEffort === 'string' ? body.reasoningEffort : undefined),
      generateHandoff: typeof body.generateHandoff === 'boolean' ? body.generateHandoff : undefined,
      wakeForHandoff: typeof body.wakeForHandoff === 'boolean' ? body.wakeForHandoff : undefined,
      forceInterrupt: typeof body.forceInterrupt === 'boolean' ? body.forceInterrupt : undefined,
    });
    response.json(result);
  }));

  router.get('/:agentId/session-history', asyncHandler(async (request, response) => {
    const rawLimit = typeof request.query.limit === 'string' ? Number.parseInt(request.query.limit, 10) : undefined;
    const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? rawLimit : undefined;
    const result = service.listAgentSessionHistory(String(request.params.agentId), { limit });
    response.json(result);
  }));

  router.delete('/:agentId', asyncHandler(async (request, response) => {
    const result = await service.deleteAgent(String(request.params.agentId));
    response.json(result);
  }));

  router.get('/:agentId/files', asyncHandler(async (request, response) => {
    const payload = await service.listAgentFiles(String(request.params.agentId));
    response.json(payload);
  }));

  router.get('/:agentId/files/:filename', asyncHandler(async (request, response) => {
    const payload = await service.readAgentFile(
      String(request.params.agentId),
      String(request.params.filename),
    );
    response.json(payload);
  }));

  router.put('/:agentId/files/:filename', asyncHandler(async (request, response) => {
    const body = readBody(request);
    if (typeof body.content !== 'string') {
      throw new AppError('File content must be a string', {
        code: 'INVALID_FILE_CONTENT',
        statusCode: 400,
      });
    }
    const payload = await service.writeAgentFile(
      String(request.params.agentId),
      String(request.params.filename),
      body.content,
    );
    response.json(payload);
  }));

  router.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
    if (error instanceof AppError) {
      const extraDetails =
        error.details && typeof error.details === 'object' && !Array.isArray(error.details)
          ? (error.details as Record<string, unknown>)
          : undefined;
      response.status(error.statusCode).json({
        error: error.message,
        message: error.message,
        code: error.code,
        ...(extraDetails ?? {}),
      });
      return;
    }
    next(error);
  });

  return router;
}
