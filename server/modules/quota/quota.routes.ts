import express from 'express';

import type { QuotaService } from '@/modules/quota/quota.service.js';
import type { QuotaScope } from '@/modules/quota/quota.types.js';

/** Express routes mounted at `/api/quota` returning cached or refreshed coding agent quota snapshots. */
export function createQuotaRouter(service: QuotaService): express.Router {
  const router = express.Router();

  router.get('/', async (req, res, next) => {
    try {
      const scope: QuotaScope = req.query.scope === 'all' ? 'all' : 'local';
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const payload = await service.getQuota({ scope, refresh });
      res.json(payload);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
