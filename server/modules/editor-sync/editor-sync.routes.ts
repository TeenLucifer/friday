import express from 'express';

import type { EditorSyncService } from '@/modules/editor-sync/editor-sync.service.js';
import { readObjectRecord } from '@/shared/utils.js';

/**
 * Express router mounted at `/api/editor-sync` (and transparently proxied for remote nodes via
 * `/api/nodes/:nodeId/proxy/api/editor-sync/*`).
 */
export function createEditorSyncRouter(service: EditorSyncService): express.Router {
  const router = express.Router();

  router.get('/capabilities', async (req, res, next) => {
    try {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const capabilities = await service.probeCapabilities(refresh);
      res.json(capabilities);
    } catch (error) {
      next(error);
    }
  });

  router.post('/prepare', async (req, res, next) => {
    try {
      const body = readObjectRecord(req.body);
      const syncSessionId = typeof body?.syncSessionId === 'string' ? body.syncSessionId : '';
      const filePath = typeof body?.filePath === 'string' ? body.filePath : '';
      const rawLine = body?.line;
      const line =
        typeof rawLine === 'number' && Number.isFinite(rawLine)
          ? rawLine
          : typeof rawLine === 'string' && rawLine.trim()
            ? Number.parseInt(rawLine, 10)
            : undefined;

      const result = await service.prepareSession({
        syncSessionId,
        filePath,
        ...(typeof line === 'number' && Number.isFinite(line) ? { line } : {}),
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
