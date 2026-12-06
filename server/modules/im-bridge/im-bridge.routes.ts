import express from 'express';
import type { Request, RequestHandler, Response } from 'express';

import type { FeishuBridgeMode, ImChannelKind, ImSyncMode } from '@/modules/database/index.js';
import type { ImBridgeService } from '@/modules/im-bridge/im-bridge.service.js';
import { AppError } from '@/shared/utils.js';

function readBody(req: Request): Record<string, unknown> {
  return typeof req.body === 'object' && req.body !== null
    ? (req.body as Record<string, unknown>)
    : {};
}

function parseMode(raw: unknown): FeishuBridgeMode | undefined {
  if (raw === 'lark-cli' || raw === 'sdk') return raw;
  return undefined;
}

function parseSyncMode(raw: unknown): ImSyncMode | undefined {
  if (raw === 'all' || raw === 'important') return raw;
  return undefined;
}

function parseChannelKind(raw: unknown): ImChannelKind | undefined {
  if (raw === 'group' || raw === 'project' || raw === 'dm') return raw;
  return undefined;
}

function parsePositiveIntId(raw: string): number {
  const num = Number.parseInt(raw, 10);
  if (!Number.isInteger(num) || num <= 0) {
    throw new AppError(`Invalid binding ID "${raw}"`, {
      code: 'INVALID_BINDING_ID',
      statusCode: 400,
    });
  }
  return num;
}

function wrapRoute(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      if (error instanceof AppError) {
        res.status(error.statusCode).json({
          ok: false,
          code: error.code,
          error: error.message,
        });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      res.status(500).json({
        ok: false,
        code: 'IM_BRIDGE_ERROR',
        error: message,
      });
    }
  };
}

/**
 * Creates the Express router mounted at `/api/im/feishu` exposing the 9 Feishu bridge REST endpoints.
 * Consumed by `server/modules/im-bridge/index.ts`.
 */
export function createImBridgeRouter(service: ImBridgeService): express.Router {
  const router = express.Router();

  router.get('/status', wrapRoute(async (_req, res) => {
    const payload = await service.getStatus();
    res.json({
      ok: true,
      config: payload.config,
      runtime: payload.runtime,
      bindings: payload.bindings,
    });
  }));

  router.put('/config', wrapRoute(async (req, res) => {
    const body = readBody(req);
    const mode = parseMode(body.mode);
    if (body.mode !== undefined && !mode) {
      throw new AppError('mode must be "lark-cli" or "sdk"', {
        code: 'INVALID_BRIDGE_MODE',
        statusCode: 400,
      });
    }
    const defaultSyncMode = parseSyncMode(body.defaultSyncMode);
    if (body.defaultSyncMode !== undefined && !defaultSyncMode) {
      throw new AppError('defaultSyncMode must be "all" or "important"', {
        code: 'INVALID_SYNC_MODE',
        statusCode: 400,
      });
    }

    const result = await service.updateConfig({
      ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
      ...(mode ? { mode } : {}),
      ...(typeof body.appId === 'string' ? { appId: body.appId } : {}),
      ...(typeof body.appSecret === 'string' ? { appSecret: body.appSecret } : {}),
      ...(typeof body.ownerOpenId === 'string' ? { ownerOpenId: body.ownerOpenId } : {}),
      ...(typeof body.ownerName === 'string' ? { ownerName: body.ownerName } : {}),
      ...(defaultSyncMode ? { defaultSyncMode } : {}),
      ...(typeof body.p2pTargetChannelId === 'string' ? { p2pTargetChannelId: body.p2pTargetChannelId } : {}),
    });

    res.json({
      ok: true,
      config: result.config,
      runtime: result.runtime,
    });
  }));

  router.post('/test', wrapRoute(async (req, res) => {
    const body = readBody(req);
    const hasOverride =
      body.mode !== undefined || body.appId !== undefined || body.appSecret !== undefined;
    const mode = parseMode(body.mode);
    if (body.mode !== undefined && !mode) {
      throw new AppError('mode must be "lark-cli" or "sdk"', {
        code: 'INVALID_BRIDGE_MODE',
        statusCode: 400,
      });
    }

    const info = await service.testConnection(
      hasOverride
        ? {
            ...(mode ? { mode } : {}),
            ...(typeof body.appId === 'string' ? { appId: body.appId } : {}),
            ...(typeof body.appSecret === 'string' ? { appSecret: body.appSecret } : {}),
          }
        : undefined,
    );

    res.json({
      ok: true,
      reachable: info.reachable,
      botName: info.botName,
      botOpenId: info.botOpenId,
      ownerOpenId: info.ownerOpenId,
      ownerName: info.ownerName,
      ...(info.error ? { error: info.error } : {}),
    });
  }));

  router.get('/chats', wrapRoute(async (_req, res) => {
    const chats = await service.listChats();
    res.json({
      ok: true,
      chats,
    });
  }));

  router.post('/bindings', wrapRoute(async (req, res) => {
    const body = readBody(req);
    const syncMode = parseSyncMode(body.syncMode);
    if (body.syncMode !== undefined && !syncMode) {
      throw new AppError('syncMode must be "all" or "important"', {
        code: 'INVALID_SYNC_MODE',
        statusCode: 400,
      });
    }
    const fridayChannelKind = parseChannelKind(body.fridayChannelKind);

    const binding = await service.createBinding({
      fridayChannelId: typeof body.fridayChannelId === 'string' ? body.fridayChannelId : '',
      externalChatId: typeof body.externalChatId === 'string' ? body.externalChatId : '',
      externalChatName: typeof body.externalChatName === 'string' ? body.externalChatName : undefined,
      fridayChannelTitle: typeof body.fridayChannelTitle === 'string' ? body.fridayChannelTitle : undefined,
      fridayChannelKind,
      syncMode,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
    });

    res.status(201).json({
      ok: true,
      binding,
    });
  }));

  router.patch('/bindings/:id', wrapRoute(async (req, res) => {
    const id = parsePositiveIntId(String(req.params.id));
    const body = readBody(req);
    const syncMode = parseSyncMode(body.syncMode);
    if (body.syncMode !== undefined && !syncMode) {
      throw new AppError('syncMode must be "all" or "important"', {
        code: 'INVALID_SYNC_MODE',
        statusCode: 400,
      });
    }

    const binding = service.updateBinding(id, {
      ...(syncMode ? { syncMode } : {}),
      ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
      ...(typeof body.externalChatName === 'string' ? { externalChatName: body.externalChatName } : {}),
      ...(typeof body.fridayChannelTitle === 'string' ? { fridayChannelTitle: body.fridayChannelTitle } : {}),
    });

    res.json({
      ok: true,
      binding,
    });
  }));

  router.delete('/bindings/:id', wrapRoute(async (req, res) => {
    const id = parsePositiveIntId(String(req.params.id));
    service.deleteBinding(id);
    res.json({ ok: true });
  }));

  router.post('/sync-channel', wrapRoute(async (req, res) => {
    const body = readBody(req);
    const syncMode = parseSyncMode(body.syncMode);
    if (body.syncMode !== undefined && !syncMode) {
      throw new AppError('syncMode must be "all" or "important"', {
        code: 'INVALID_SYNC_MODE',
        statusCode: 400,
      });
    }

    const result = await service.syncChannel({
      fridayChannelId: typeof body.fridayChannelId === 'string' ? body.fridayChannelId : '',
      syncMode,
      chatName: typeof body.chatName === 'string' ? body.chatName : undefined,
    });

    res.json({
      ok: true,
      binding: result.binding,
      created: result.created,
    });
  }));

  router.post('/sync-all-projects', wrapRoute(async (req, res) => {
    const body = readBody(req);
    const syncMode = parseSyncMode(body.syncMode);
    if (body.syncMode !== undefined && !syncMode) {
      throw new AppError('syncMode must be "all" or "important"', {
        code: 'INVALID_SYNC_MODE',
        statusCode: 400,
      });
    }

    const result = await service.syncAllProjects({ syncMode });
    res.json({
      ok: true,
      synced: result.synced,
      errors: result.errors,
    });
  }));

  return router;
}
