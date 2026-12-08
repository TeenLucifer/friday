import express from 'express';
import type { RequestHandler } from 'express';

import type { createAuthService } from './auth.service.js';
import { isAllowedLocalAutoAuthRequest } from './origin-policy.js';

type AuthenticatedRequest = express.Request & { user?: unknown };

/**
 * Creates the Auth transport adapter. Handlers only parse request data and
 * delegate authentication behavior to the injected application service.
 */
export function createAuthRouter(
  service: ReturnType<typeof createAuthService>,
  authenticateToken: RequestHandler,
): express.Router {
  const router = express.Router();

  router.get('/status', (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const authCheck = isAllowedLocalAutoAuthRequest(req);
      if (!authCheck.ok) {
        res.status(403).json({
          error: authCheck.message,
          code: authCheck.code,
        });
        return;
      }
      res.json(service.getStatus());
    } catch (error) {
      next(error);
    }
  });

  router.get('/user', authenticateToken, (req, res) => {
    res.json(service.getCurrentUser((req as AuthenticatedRequest).user));
  });

  router.post('/refresh', authenticateToken, (req, res) => {
    res.json(service.refreshSession((req as AuthenticatedRequest).user));
  });

  return router;
}
