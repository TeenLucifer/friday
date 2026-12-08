import type { VerifyClientCallbackSync } from 'ws';

import { isAllowedOrigin } from '@/modules/auth/index.js';
import type { AuthenticatedWebSocketRequest } from '@/shared/types.js';

type WebSocketAuthDependencies = {
  isPlatform: boolean;
  authenticateWebSocket: (token: string | null) => {
    id?: string | number;
    userId?: string | number;
    username?: string;
    [key: string]: unknown;
  } | null;
  authenticateNodeToken?: (token: string | null) => {
    id?: string | number;
    userId?: string | number;
    username?: string;
    [key: string]: unknown;
  } | null;
  allowedOriginsEnv?: string | null;
};

/**
 * Authenticates websocket upgrade requests before the `connection` handler runs.
 */
export function verifyWebSocketClient(
  info: Parameters<VerifyClientCallbackSync<AuthenticatedWebSocketRequest>>[0],
  dependencies: WebSocketAuthDependencies
): boolean {
  const request = info.req as AuthenticatedWebSocketRequest;
  const origin =
    (typeof info.origin === 'string' && info.origin.trim())
    || (typeof request.headers?.origin === 'string' ? request.headers.origin.trim() : '');
  const requestHost = typeof request.headers?.host === 'string' ? request.headers.host : undefined;
  if (origin && !isAllowedOrigin(origin, { requestHost, allowedOriginsEnv: dependencies.allowedOriginsEnv })) {
    console.log('[WARN] WebSocket connection rejected due to disallowed Origin:', origin);
    return false;
  }

  const upgradeUrl = new URL(request.url ?? '/', 'http://localhost');
  const loggedUrl = new URL(upgradeUrl);
  if (loggedUrl.searchParams.has('token')) {
    loggedUrl.searchParams.set('token', 'REDACTED');
  }

  console.log('WebSocket connection attempt to:', `${loggedUrl.pathname}${loggedUrl.search}`);

  // Paired Hub-to-Node proxy authentication via X-Node-Token header.
  const rawNodeHeader = request.headers['x-node-token'];
  const nodeToken = typeof rawNodeHeader === 'string' ? rawNodeHeader.trim() : '';
  if (nodeToken && dependencies.authenticateNodeToken) {
    const nodeUser = dependencies.authenticateNodeToken(nodeToken);
    if (!nodeUser) {
      console.log('[WARN] WebSocket node token authentication failed');
      return false;
    }
    request.user = nodeUser;
    console.log('[OK] WebSocket authenticated via node token for user:', nodeUser.username);
    return true;
  }

  // Platform mode: use the first DB user and skip token checks.
  if (dependencies.isPlatform) {
    const user = dependencies.authenticateWebSocket(null);
    if (!user) {
      console.log('[WARN] Platform mode: No user found in database');
      return false;
    }

    request.user = user;
    console.log('[OK] Platform mode WebSocket authenticated for user:', user.username);
    return true;
  }

  // OSS mode: read JWT from query string first, then Authorization header.
  const token =
    upgradeUrl.searchParams.get('token') ??
    request.headers.authorization?.split(' ')[1] ??
    null;

  const user = dependencies.authenticateWebSocket(token);
  if (!user) {
    console.log('[WARN] WebSocket authentication failed');
    return false;
  }

  request.user = user;
  console.log('[OK] WebSocket authenticated for user:', user.username);
  return true;
}
