import express from 'express';
import type { NextFunction, Request, Response } from 'express';

import type { FeishuBridgeMode } from '@/modules/database/index.js';
import type { ImBridgeService } from '@/modules/im-bridge/im-bridge.service.js';
import { AppError, asyncHandler, readBody } from '@/shared/utils.js';

function parseMode(raw: unknown): FeishuBridgeMode | undefined {
  if (raw === 'lark-cli' || raw === 'sdk') return raw;
  return undefined;
}

/**
 * Creates the Express router mounted at `/api/im/feishu` exposing the coordinator-1v1
 * REST endpoints (`GET /status`, `GET /setup-template`, `PUT /config`, `POST /test`,
 * `POST /test-message`, `GET /diagnostics`, `POST /reset-owner`).
 * All retired group-binding endpoints (`/chats`, `/bindings*`, `/sync-channel`, `/sync-all-projects`)
 * return 404 JSON. Consumed by `server/modules/im-bridge/index.ts`.
 */
export function createImBridgeRouter(service: ImBridgeService): express.Router {
  const router = express.Router();

  router.get('/status', asyncHandler(async (_req, res) => {
    const payload = await service.getStatus();
    res.json({
      ok: true,
      config: payload.config,
      coordinator: payload.coordinator,
      runtime: payload.runtime,
    });
  }));

  router.get('/setup-template', asyncHandler(async (_req, res) => {
    const template = service.getSetupTemplate();
    res.json({
      ok: true,
      template,
    });
  }));

  router.put('/config', asyncHandler(async (req, res) => {
    const body = readBody(req);
    const mode = parseMode(body.mode);
    if (body.mode !== undefined && !mode) {
      throw new AppError('mode must be "lark-cli" or "sdk"', {
        code: 'INVALID_BRIDGE_MODE',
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
      ...(typeof body.force === 'boolean' ? { force: body.force } : {}),
    });

    res.json({
      ok: true,
      config: result.config,
      coordinator: result.coordinator,
      runtime: result.runtime,
    });
  }));

  router.post('/test', asyncHandler(async (req, res) => {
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

  router.post('/test-message', asyncHandler(async (_req, res) => {
    const result = await service.sendTestMessage();
    res.json({
      ok: true,
      ...result,
    });
  }));

  router.get('/diagnostics', asyncHandler(async (_req, res) => {
    const diagnostics = await service.getDiagnostics();
    res.json({
      ok: true,
      diagnostics,
    });
  }));

  router.post('/reset-owner', asyncHandler(async (_req, res) => {
    const result = service.resetOwner();
    res.json({
      ok: true,
      config: result.config,
      coordinator: result.coordinator,
      runtime: result.runtime,
    });
  }));

  // Explicitly return JSON 404 for all retired group-binding endpoints (`/chats`, `/bindings*`, `/sync-*`).
  router.use((_req, res) => {
    res.status(404).json({
      ok: false,
      code: 'IM_ROUTE_NOT_FOUND',
      error: 'Not found',
    });
  });

  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AppError) {
      const detailsObj =
        error.details && typeof error.details === 'object'
          ? (error.details as Record<string, unknown>)
          : null;
      res.status(error.statusCode).json({
        ok: false,
        code: error.code,
        error: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
        ...(detailsObj && Array.isArray(detailsObj.conflicts)
          ? { conflicts: detailsObj.conflicts }
          : {}),
      });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    res.status(500).json({
      ok: false,
      code: 'IM_BRIDGE_ERROR',
      error: message,
    });
  });

  return router;
}
