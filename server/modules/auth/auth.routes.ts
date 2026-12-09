import express from 'express';
import type { RequestHandler } from 'express';

import { verifyNodeToken as defaultVerifyNodeToken } from './auth.middleware.js';
import type { createAuthService } from './auth.service.js';
import {
  isAllowedLocalAutoAuthRequest,
  isAllowedTokenLoginRequest,
} from './origin-policy.js';

type AuthenticatedRequest = express.Request & { user?: unknown };

export type AuthRouterOptions = {
  verifyNodeToken?: (candidateToken: unknown) => boolean;
};

/**
 * Creates the Auth transport adapter. Handlers only parse request data and
 * delegate authentication behavior to the injected application service.
 */
export function createAuthRouter(
  service: ReturnType<typeof createAuthService>,
  authenticateToken: RequestHandler,
  options: AuthRouterOptions = {},
): express.Router {
  const router = express.Router();
  const verifyNodeToken = options.verifyNodeToken ?? defaultVerifyNodeToken;

  router.get('/status', (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const authCheck = isAllowedLocalAutoAuthRequest(req, {
        allowedOriginsEnv: process.env.FRIDAY_ALLOWED_ORIGINS,
        allowLanAutoAuth: process.env.FRIDAY_LAN_AUTO_AUTH?.trim().toLowerCase() === 'true',
      });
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

  router.post('/token-login', (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const originCheck = isAllowedTokenLoginRequest(req, {
        allowedOriginsEnv: process.env.FRIDAY_ALLOWED_ORIGINS,
      });
      if (!originCheck.ok) {
        res.status(403).json({
          error: originCheck.message,
          code: originCheck.code,
        });
        return;
      }

      const rawToken = typeof req.body === 'object' && req.body !== null
        ? (req.body as { token?: unknown }).token
        : undefined;
      const candidateToken = typeof rawToken === 'string' ? rawToken.trim() : '';
      if (!candidateToken) {
        res.status(400).json({
          error: 'Node token is required.',
          code: 'AUTH_TOKEN_REQUIRED',
        });
        return;
      }

      if (!verifyNodeToken(candidateToken)) {
        res.status(401).json({
          error: 'Invalid node token.',
          code: 'NODE_TOKEN_INVALID',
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
