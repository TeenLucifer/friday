import express from 'express';

import type { RuntimeHealthCleanupMode } from '@shared/runtime-ops-contract.js';
import type { LanDiscoveryService } from '@/modules/nodes/nodes.discovery.js';
import type { NodesService } from '@/modules/nodes/nodes.service.js';
import {
  createRuntimeHealthService,
  type RuntimeHealthService,
} from '@/modules/nodes/runtime-health.service.js';
import { AppError } from '@/shared/index.js';

export type NodesRouterOptions = {
  discovery?: LanDiscoveryService;
  runtimeHealth?: RuntimeHealthService;
};

/** Express management routes mounted at /api/nodes for listing, pairing, discovery, P2P handshake, CRUD and connectivity testing. */
export function createNodesRouter(service: NodesService, options: NodesRouterOptions = {}): express.Router {
  const router = express.Router();
  const runtimeHealth = options.runtimeHealth ?? createRuntimeHealthService({ nodesService: service });

  router.get('/', async (_req, res, next) => {
    try {
      const nodes = await service.listNodes();
      res.json({
        success: true,
        selfPeerId: service.getSelfId(),
        selfName: service.getSelfDisplayName(),
        selfPlatform: service.getLocalPlatform(),
        nodes,
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/self', (_req, res, next) => {
    try {
      const self = service.getSelfPairingInfo();
      res.json({ success: true, ...self });
    } catch (error) {
      next(error);
    }
  });

  router.get('/discovered', (_req, res, next) => {
    try {
      const peers = options.discovery ? options.discovery.getDiscoveredUnpairedPeers() : [];
      res.json({ success: true, peers });
    } catch (error) {
      next(error);
    }
  });

  router.get('/local/runtime-health', async (_req, res, next) => {
    try {
      const snapshot = await runtimeHealth.getRuntimeHealthSnapshot();
      res.setHeader('Cache-Control', 'no-store');
      res.json(snapshot);
    } catch (error) {
      next(error);
    }
  });

  router.post('/local/runtime-health/cleanup-ptys', async (req, res, next) => {
    try {
      const rawBody = req.body;
      if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
        throw new AppError('Request body must be a JSON object', {
          code: 'INVALID_CLEANUP_REQUEST',
          statusCode: 400,
        });
      }
      const body = rawBody as Record<string, unknown>;
      const rawMode = body.mode;
      if (rawMode !== 'orphans' && rawMode !== 'selected') {
        throw new AppError('mode must be "orphans" or "selected"', {
          code: 'INVALID_CLEANUP_REQUEST',
          statusCode: 400,
        });
      }
      const mode: RuntimeHealthCleanupMode = rawMode;
      let ptyKeys: string[] | undefined;
      if (body.ptyKeys !== undefined) {
        if (!Array.isArray(body.ptyKeys) || !body.ptyKeys.every((entry) => typeof entry === 'string')) {
          throw new AppError('ptyKeys must be an array of strings', {
            code: 'INVALID_CLEANUP_REQUEST',
            statusCode: 400,
          });
        }
        ptyKeys = body.ptyKeys.map((entry) => entry.trim()).filter(Boolean);
      }
      if (mode === 'selected' && (!ptyKeys || ptyKeys.length === 0)) {
        throw new AppError('ptyKeys must be a non-empty array when mode is "selected"', {
          code: 'INVALID_CLEANUP_REQUEST',
          statusCode: 400,
        });
      }
      const response = await runtimeHealth.cleanupPtys({ mode, ptyKeys });
      res.setHeader('Cache-Control', 'no-store');
      res.json(response);
    } catch (error) {
      next(error);
    }
  });

  router.post('/peer-handshake', async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {
        peerId?: string;
        name?: string;
        remoteHostname?: string;
        platform?: string;
        urls?: string[];
        token?: string;
        insecureTls?: boolean;
      };
      const result = await service.handlePeerHandshake({
        peerId: body.peerId ?? '',
        name: body.name,
        remoteHostname: body.remoteHostname,
        platform: body.platform,
        urls: Array.isArray(body.urls) ? body.urls : [],
        token: body.token ?? '',
        insecureTls: body.insecureTls,
      });
      res.json({ success: true, ...result });
    } catch (error) {
      next(error);
    }
  });

  router.post('/test', async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {
        url?: string;
        token?: string;
        nodeId?: string;
        insecureTls?: boolean;
      };
      const result = await service.testConnection({
        url: body.url ?? '',
        token: body.token,
        nodeId: body.nodeId,
        insecureTls: body.insecureTls,
      });
      res.json({ success: true, ...result });
    } catch (error) {
      next(error);
    }
  });

  router.post('/', async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {
        name?: string;
        url?: string;
        token?: string;
        insecureTls?: boolean;
      };
      const node = await service.createNode({
        name: body.name,
        url: body.url ?? '',
        token: body.token ?? '',
        insecureTls: body.insecureTls,
      });
      res.status(201).json({ success: true, node });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:nodeId', (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {
        name?: string;
        url?: string;
        token?: string;
        insecureTls?: boolean;
      };
      const node = service.updateNode(req.params.nodeId, {
        name: body.name,
        url: body.url,
        token: body.token,
        insecureTls: body.insecureTls,
      });
      res.json({ success: true, node });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/:nodeId', (req, res, next) => {
    try {
      const result = service.deleteNode(req.params.nodeId);
      res.json({ success: true, ...result });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
