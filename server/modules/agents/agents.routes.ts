import express from 'express';
import type { NextFunction, Request, Response } from 'express';

import type {
  AgentsService,
  CreateAgentInput,
  InitialProjectAssignment,
  ListAgentsQueryOptions,
  UpdateAgentInput,
} from '@/modules/agents/agents.service.js';
import { interruptManagedAgent } from '@/modules/websocket/index.js';
import type { AgentStatus } from '@/shared/types.js';
import { AppError, asyncHandler, readBody } from '@/shared/utils.js';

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
    if (typeof request.query.query === 'string' && request.query.query.trim()) {
      queryOptions.query = request.query.query.trim();
    }
    response.json(await service.listAgents(queryOptions));
  }));

  router.post('/', asyncHandler(async (request, response) => {
    const body = readBody(request);
    if ('launchCwd' in body) {
      throw new AppError('人员启动目录由所属节点管理', { code: 'AGENT_CWD_READ_ONLY', statusCode: 400 });
    }
    const input: CreateAgentInput = {
      id: typeof body.id === 'string' ? body.id : undefined,
      name: typeof body.name === 'string' ? body.name : '',
      provider: typeof body.provider === 'string' ? body.provider : undefined,
      model: body.model === null ? null : (typeof body.model === 'string' ? body.model : undefined),
      reasoningEffort:
        body.reasoningEffort === null
          ? null
          : (typeof body.reasoningEffort === 'string' ? body.reasoningEffort : undefined),
      serviceTier:
        body.serviceTier === null
          ? null
          : (typeof body.serviceTier === 'string' ? body.serviceTier : undefined),
      sessionId: body.sessionId === null ? null : (typeof body.sessionId === 'string' ? body.sessionId : undefined),
      avatarPokemonId: body.avatarPokemonId === null
        ? null
        : (typeof body.avatarPokemonId === 'number' ? body.avatarPokemonId : undefined),
      initialProjects: readInitialProjects(body.initialProjects),
      agentsMdOverride: typeof body.agentsMdOverride === 'string' ? body.agentsMdOverride : undefined,
      customAgentsMd: typeof body.customAgentsMd === 'string' ? body.customAgentsMd : undefined,
      extraInstructions: typeof body.extraInstructions === 'string' ? body.extraInstructions : undefined,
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
    if ('launchCwd' in body) {
      throw new AppError('人员启动目录由所属节点管理', { code: 'AGENT_CWD_READ_ONLY', statusCode: 400 });
    }
    const patch: UpdateAgentInput = {
      name: typeof body.name === 'string' ? body.name : undefined,
      provider: typeof body.provider === 'string' ? body.provider : undefined,
      model: body.model === null ? null : (typeof body.model === 'string' ? body.model : undefined),
      reasoningEffort:
        body.reasoningEffort === null
          ? null
          : (typeof body.reasoningEffort === 'string' ? body.reasoningEffort : undefined),
      serviceTier:
        body.serviceTier === null
          ? null
          : (typeof body.serviceTier === 'string' ? body.serviceTier : undefined),
      sessionId: body.sessionId === null ? null : (typeof body.sessionId === 'string' ? body.sessionId : undefined),
      avatarPokemonId: body.avatarPokemonId === null
        ? null
        : (typeof body.avatarPokemonId === 'number' ? body.avatarPokemonId : undefined),
      everstone: typeof body.everstone === 'boolean' ? body.everstone : undefined,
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

  router.post('/:agentId/interrupt', asyncHandler(async (request, response) => {
    const agentId = String(request.params.agentId).trim();
    const agent = await service.getAgent(agentId);
    if (!agent) {
      throw new AppError(`Agent "${agentId}" not found`, { code: 'AGENT_NOT_FOUND', statusCode: 404 });
    }
    const result = await interruptManagedAgent({
      agentId: agent.id,
      provider: agent.provider,
      sessionId: agent.sessionId,
    });
    response.json({
      ok: true,
      agentId: agent.id,
      interrupted: result.interrupted,
      runtimeMode: result.runtimeMode,
      ...(result.runnerKey ? { runnerKey: result.runnerKey } : {}),
      ...(result.ptyKey ? { ptyKey: result.ptyKey } : {}),
    });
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
    const resumeHistoryId = body.resumeHistoryId;
    if (resumeHistoryId !== undefined && (typeof resumeHistoryId !== 'string' || !/^[1-9]\d*$/.test(resumeHistoryId))) {
      throw new AppError('无效的历史会话记录，请重新选择', { code: 'INVALID_RESUME_HISTORY_ID', statusCode: 400 });
    }
    const createNewSession = typeof body.createNewSession === 'boolean' ? body.createNewSession : undefined;
    if (resumeHistoryId !== undefined && createNewSession === true) {
      throw new AppError('不能同时指定恢复历史会话与新建会话', {
        code: 'INVALID_SWITCH_OPTIONS',
        statusCode: 400,
      });
    }
    const result = await service.switchAgentProvider(String(request.params.agentId), {
      resumeHistoryId,
      createNewSession,
      targetProvider,
      model: body.model === null ? null : (typeof body.model === 'string' ? body.model : undefined),
      reasoningEffort:
        body.reasoningEffort === null
          ? null
          : (typeof body.reasoningEffort === 'string' ? body.reasoningEffort : undefined),
      serviceTier:
        body.serviceTier === null
          ? null
          : (typeof body.serviceTier === 'string' ? body.serviceTier : undefined),
      generateHandoff: typeof body.generateHandoff === 'boolean' ? body.generateHandoff : undefined,
      wakeForHandoff: typeof body.wakeForHandoff === 'boolean' ? body.wakeForHandoff : undefined,
      forceInterrupt: typeof body.forceInterrupt === 'boolean' ? body.forceInterrupt : undefined,
    });
    response.json(result);
  }));

  router.get('/:agentId/session-history', asyncHandler(async (request, response) => {
    const rawLimit = typeof request.query.limit === 'string' ? Number.parseInt(request.query.limit, 10) : undefined;
    const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? rawLimit : undefined;
    const provider = request.query.provider;
    if (provider !== undefined && typeof provider !== 'string') {
      throw new AppError('请选择一个目标引擎', { code: 'INVALID_PROVIDER', statusCode: 400 });
    }
    const result = await service.listAgentSessionHistory(String(request.params.agentId), { limit, provider });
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
