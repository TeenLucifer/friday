import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';

import { resolveFridayDataDir } from '@/shared/data-dir.js';
import { IS_PLATFORM, secretsMatch } from '@/shared/utils.js';

import { userDb, appConfigDb } from '../database/index.js';

import {
  extractMcpActorTokenFromHeaders,
  isMcpActorTokenString,
  redactMcpActorTokens,
  verifyMcpActorToken,
  type McpActorIdentity,
} from './mcp-actor-token.js';

type AuthUserRecord = {
  id: number | bigint;
  username: string;
  [key: string]: unknown;
};

export type AuthenticatedRequest = Request & {
  user?: AuthUserRecord;
  isNodeAuth?: boolean;
  isLocalDispatch?: boolean;
  isMcpEndpoint?: boolean;
  isActorEndpoint?: boolean;
  mcpActor?: McpActorIdentity;
};

type AuthenticatedWebSocketIdentity = {
  id?: number;
  userId: number;
  username: string;
  isNodeAuth?: boolean;
};

const LOCAL_DISPATCH_TOKEN_FILENAME = 'local-dispatch-token';
const NODE_TOKEN_FILENAME = 'node-token';
let cachedLocalDispatchToken: { path: string; value: string } | null = null;
let cachedNodeToken: { path: string; value: string } | null = null;

function getDefaultLocalDispatchTokenPath(): string {
  return process.env.FRIDAY_DISPATCH_TOKEN_PATH?.trim()
    || path.join(resolveFridayDataDir(), LOCAL_DISPATCH_TOKEN_FILENAME);
}

function getDefaultNodeTokenPath(): string {
  return process.env.FRIDAY_NODE_TOKEN_PATH?.trim()
    || path.join(resolveFridayDataDir(), NODE_TOKEN_FILENAME);
}

function readOrCreatePersistentSecret(
  tokenPath: string,
  defaultPath: string,
  getCached: () => { path: string; value: string } | null,
  setCached: (entry: { path: string; value: string }) => void,
  label: string,
): string {
  const existingCached = tokenPath === defaultPath ? getCached() : null;
  if (existingCached && existingCached.path === tokenPath) {
    return existingCached.value;
  }

  try {
    if (fs.existsSync(tokenPath)) {
      const existing = fs.readFileSync(tokenPath, 'utf8').trim();
      if (existing.length >= 32) {
        if (tokenPath === defaultPath) {
          setCached({ path: tokenPath, value: existing });
        }
        return existing;
      }
    }
  } catch {
    // Regenerate below if unreadable.
  }

  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tokenPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch (error) {
    console.warn(
      `[WARN] Auth: failed to persist ${label}:`,
      error instanceof Error ? error.message : String(error),
    );
  }
  if (tokenPath === defaultPath) {
    setCached({ path: tokenPath, value: generated });
  }
  return generated;
}

/**
 * Ensures a per-host random secret exists at `<data-dir>/local-dispatch-token` (0600) so
 * local automation (e.g. Friday desktop / MCP on 127.0.0.1:3001) can authenticate
 * safely without relying on spoofable Host headers or short-lived browser JWTs.
 */
function getOrCreateLocalDispatchToken(tokenPath = getDefaultLocalDispatchTokenPath()): string {
  return readOrCreatePersistentSecret(
    tokenPath,
    getDefaultLocalDispatchTokenPath(),
    () => cachedLocalDispatchToken,
    (entry) => { cachedLocalDispatchToken = entry; },
    LOCAL_DISPATCH_TOKEN_FILENAME,
  );
}

/**
 * Ensures a per-host pairing secret exists at `<data-dir>/node-token` (0600) so a trusted
 * Hub server can proxy authenticated HTTP and /shell WebSocket traffic to this Node via X-Node-Token.
 */
function getOrCreateNodeToken(tokenPath = getDefaultNodeTokenPath()): string {
  return readOrCreatePersistentSecret(
    tokenPath,
    getDefaultNodeTokenPath(),
    () => cachedNodeToken,
    (entry) => { cachedNodeToken = entry; },
    NODE_TOKEN_FILENAME,
  );
}

function verifyNodeToken(candidateToken: unknown, tokenPath = getDefaultNodeTokenPath()): boolean {
  if (typeof candidateToken !== 'string') return false;
  const trimmed = candidateToken.trim();
  if (!trimmed) return false;
  return secretsMatch(trimmed, getOrCreateNodeToken(tokenPath));
}

function resolveFirstDbUserFallback(fallbackUsername: string): AuthUserRecord {
  let localUser: AuthUserRecord | null = null;
  try {
    localUser = (userDb.getFirstUser() as AuthUserRecord | null | undefined) ?? null;
  } catch {
    // Standalone tests or pre-init environments may not have the users table initialized.
  }
  return localUser ?? { id: 0, username: fallbackUsername };
}

const authenticateNodeWebSocket = (
  token: unknown,
  tokenPath = getDefaultNodeTokenPath(),
): AuthenticatedWebSocketIdentity | null => {
  if (!verifyNodeToken(token, tokenPath)) {
    return null;
  }
  const user = resolveFirstDbUserFallback('remote-node');
  const numericId = Number(user.id);
  return { id: numericId, userId: numericId, username: user.username, isNodeAuth: true };
};

function isLoopbackAddress(address: unknown): boolean {
  if (typeof address !== 'string') return false;
  const normalized = address.trim().toLowerCase();
  return normalized === '127.0.0.1'
    || normalized === '::1'
    || normalized === '::ffff:127.0.0.1';
}

const SSE_QUERY_TOKEN_PATHS = new Set([
  '/api/group/notifications/stream',
  '/notifications/stream',
  '/api/providers/search/sessions',
  '/search/sessions',
]);

const HTML_PREVIEW_QUERY_TOKEN_REGEX =
  /^(?:\/api\/nodes\/[^/\r\n]+\/proxy)?(?:\/api\/file-tree)?\/projects\/[^/\r\n]+\/files\/html-preview$/;
const HTML_PREVIEW_TICKET_SCOPE = 'html-preview';
const HTML_PREVIEW_TICKET_TTL = '5m';

function resolveNormalizedRequestPath(req: Request): string {
  const cleanPath = typeof req.path === 'string' ? req.path.replace(/\/+$/, '') : '';
  const cleanBase = typeof req.baseUrl === 'string' ? req.baseUrl.replace(/\/+$/, '') : '';
  return `${cleanBase}${cleanPath}`;
}

function isSseQueryTokenRoute(req: Request): boolean {
  if (typeof req?.method !== 'string' || req.method.toUpperCase() !== 'GET') {
    return false;
  }
  const cleanPath = typeof req.path === 'string' ? req.path.replace(/\/+$/, '') : '';
  const fullPath = resolveNormalizedRequestPath(req);
  return SSE_QUERY_TOKEN_PATHS.has(fullPath) || SSE_QUERY_TOKEN_PATHS.has(cleanPath);
}

function isHtmlPreviewQueryRoute(req: Request): boolean {
  if (typeof req?.method !== 'string' || req.method.toUpperCase() !== 'GET') {
    return false;
  }
  const fullPath = resolveNormalizedRequestPath(req);
  return HTML_PREVIEW_QUERY_TOKEN_REGEX.test(fullPath);
}

function mintHtmlPreviewTicket(
  user: Pick<AuthUserRecord, 'id' | 'username'>,
  routePath: string,
  filePath: string,
): string {
  return jwt.sign(
    {
      scope: HTML_PREVIEW_TICKET_SCOPE,
      userId: Number(user.id),
      username: user.username,
      routePath,
      filePath,
    },
    JWT_SECRET,
    { expiresIn: HTML_PREVIEW_TICKET_TTL },
  );
}

function hasForwardedForHeader(req: Request): boolean {
  const header = req?.headers?.['x-forwarded-for'];
  if (typeof header === 'string') return header.trim().length > 0;
  if (Array.isArray(header)) return header.some((entry) => typeof entry === 'string' && entry.trim().length > 0);
  return false;
}

// Use env var if set, otherwise auto-generate a unique secret per installation
const JWT_SECRET: string = process.env.JWT_SECRET || appConfigDb.getOrCreateJwtSecret();

// Optional API key middleware
const validateApiKey = (req: Request, res: Response, next: NextFunction): void => {
  // Skip API key validation if not configured
  if (!process.env.API_KEY) {
    next();
    return;
  }

  const rawHeader = req.headers['x-api-key'];
  const providedKey = typeof rawHeader === 'string' ? rawHeader : undefined;
  if (!secretsMatch(providedKey, process.env.API_KEY)) {
    res.status(401).json({ error: 'Invalid API key' });
    return;
  }
  next();
};

// Generate JWT token
const generateToken = (user: Pick<AuthUserRecord, 'id' | 'username'>): string => {
  return jwt.sign(
    {
      userId: Number(user.id),
      username: user.username,
    },
    JWT_SECRET,
    { expiresIn: '7d' },
  );
};

function isActorScopedPath(value: string): boolean {
  const pathOnly = value.split('?')[0] ?? '';
  return (
    pathOnly === '/mcp'
    || pathOnly.startsWith('/mcp/')
    || pathOnly === '/actor'
    || pathOnly.startsWith('/actor/')
  );
}

function isActorScopedRequest(req: AuthenticatedRequest): boolean {
  if (req.isMcpEndpoint === true || req.isActorEndpoint === true) return true;
  const base = typeof req.baseUrl === 'string' ? req.baseUrl : '';
  if (base) {
    return isActorScopedPath(base);
  }
  const orig = typeof req.originalUrl === 'string' ? req.originalUrl : '';
  return isActorScopedPath(orig);
}

function hasActorTokenOnRequest(req: Request): boolean {
  if (typeof req.headers['x-friday-actor-token'] === 'string' && req.headers['x-friday-actor-token'].trim()) {
    return true;
  }
  const authHeader = req.headers['authorization'];
  if (typeof authHeader === 'string' && authHeader.trim().toLowerCase().startsWith('bearer ')) {
    const token = authHeader.trim().slice('bearer '.length).trim();
    if (isMcpActorTokenString(token)) {
      return true;
    }
  }
  if (typeof req.query?.token === 'string' && isMcpActorTokenString(req.query.token.trim())) {
    return true;
  }
  return false;
}

// JWT authentication middleware (also accepts valid X-Node-Token from a paired Hub proxy).
// Strictly rejects FRIDAY_ACTOR_TOKEN on non-MCP/non-Actor `/api/*` admin routes (domain scope isolation).
const authenticateToken = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  if (!isActorScopedRequest(req) && hasActorTokenOnRequest(req)) {
    res.status(403).json({
      ok: false,
      error: 'FRIDAY_ACTOR_TOKEN is strictly scoped to local /mcp/* and /actor/* endpoints and cannot access /api/* routes.',
      code: 'ACTOR_TOKEN_SCOPE_FORBIDDEN',
    });
    return;
  }

  const nodeHeader = typeof req.headers['x-node-token'] === 'string'
    ? req.headers['x-node-token'].trim()
    : '';
  if (nodeHeader) {
    if (verifyNodeToken(nodeHeader)) {
      req.user = resolveFirstDbUserFallback('remote-node');
      req.isNodeAuth = true;
      next();
      return;
    }
    res.status(401).json({
      error: 'Invalid node token',
      code: 'NODE_TOKEN_INVALID',
    });
    return;
  }

  // Platform mode: use single database user
  if (IS_PLATFORM) {
    try {
      const user = userDb.getFirstUser() as AuthUserRecord | null | undefined;
      if (!user) {
        res.status(500).json({ error: 'Platform mode: No user found in database' });
        return;
      }
      req.user = user;
      next();
      return;
    } catch (error) {
      console.error('Platform mode error:', error);
      res.status(500).json({ error: 'Platform mode: Failed to fetch user' });
      return;
    }
  }

  // Normal OSS JWT validation
  const authHeader = req.headers['authorization'];
  let token = typeof authHeader === 'string' ? authHeader.split(' ')[1] : undefined;
  const htmlPreviewRoute = isHtmlPreviewQueryRoute(req);

  // Scoped single-file ticket for browser HTML preview tabs (prevents leaking the long-lived user JWT into window.location.search).
  if (!token && htmlPreviewRoute && typeof req.query?.previewTicket === 'string' && req.query.previewTicket.trim()) {
    try {
      const decoded = jwt.verify(req.query.previewTicket.trim(), JWT_SECRET);
      const payload = typeof decoded === 'object' && decoded !== null ? decoded : null;
      const expectedRoute = resolveNormalizedRequestPath(req);
      const rawFilePath = typeof req.query?.path === 'string' ? req.query.path : null;
      const userId = typeof payload?.userId === 'number' ? payload.userId : null;
      if (
        !payload
        || payload.scope !== HTML_PREVIEW_TICKET_SCOPE
        || payload.routePath !== expectedRoute
        || !rawFilePath
        || payload.filePath !== rawFilePath
        || userId === null
      ) {
        res.setHeader('X-Auth-Error', 'invalid-token');
        res.status(401).json({
          error: 'Invalid HTML preview ticket',
          code: 'AUTH_TOKEN_INVALID',
        });
        return;
      }
      const user = userDb.getUserById(userId) as AuthUserRecord | null | undefined;
      if (!user) {
        res.setHeader('X-Auth-Error', 'invalid-token');
        res.status(401).json({
          error: 'Invalid token. User not found.',
          code: 'AUTH_TOKEN_INVALID',
        });
        return;
      }
      req.user = user;
      next();
      return;
    } catch (error) {
      if (error instanceof jwt.TokenExpiredError) {
        res.setHeader('X-Auth-Error', 'session-expired');
        res.status(401).json({
          error: 'HTML preview link expired. Please reopen from FRIDAY.',
          code: 'AUTH_TOKEN_EXPIRED',
        });
        return;
      }
      res.setHeader('X-Auth-Error', 'invalid-token');
      res.status(401).json({
        error: 'Invalid HTML preview ticket',
        code: 'AUTH_TOKEN_INVALID',
      });
      return;
    }
  }

  let usedHtmlPreviewQueryToken = false;
  // Only allow ?token= query authentication on GET SSE endpoints or HTML preview ticket-exchange.
  if (!token && (isSseQueryTokenRoute(req) || htmlPreviewRoute) && typeof req.query?.token === 'string' && req.query.token.trim()) {
    token = req.query.token.trim();
    usedHtmlPreviewQueryToken = htmlPreviewRoute;
  }

  if (!token) {
    res.setHeader('X-Auth-Error', 'invalid-token');
    res.status(401).json({
      error: 'Access denied. No token provided.',
      code: 'AUTH_TOKEN_INVALID',
    });
    return;
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const decodedPayload = typeof decoded === 'object' && decoded !== null ? decoded : null;
    if (decodedPayload?.scope === HTML_PREVIEW_TICKET_SCOPE) {
      res.setHeader('X-Auth-Error', 'invalid-token');
      res.status(401).json({
        error: 'HTML preview tickets cannot be used for general API access.',
        code: 'AUTH_TOKEN_INVALID',
      });
      return;
    }
    const userId = typeof decodedPayload?.userId === 'number' ? decodedPayload.userId : null;

    // Verify user still exists and is active
    const user = userId !== null
      ? (userDb.getUserById(userId) as AuthUserRecord | null | undefined)
      : null;
    if (!user) {
      res.setHeader('X-Auth-Error', 'invalid-token');
      res.status(401).json({
        error: 'Invalid token. User not found.',
        code: 'AUTH_TOKEN_INVALID',
      });
      return;
    }

    // Exchange ?token= on GET html-preview into a short-lived single-file ticket so the HTML document
    // never sees the long-lived user JWT in window.location.search or browser history.
    if (usedHtmlPreviewQueryToken && typeof req.query?.path === 'string' && req.query.path.trim()) {
      const routePath = resolveNormalizedRequestPath(req);
      const ticket = mintHtmlPreviewTicket(user, routePath, req.query.path);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.redirect(
        302,
        `${routePath}?path=${encodeURIComponent(req.query.path)}&previewTicket=${encodeURIComponent(ticket)}`,
      );
      return;
    }

    // Auto-refresh: if token is past halfway through its lifetime, issue a new one (never on HTML preview responses)
    if (!htmlPreviewRoute && decodedPayload && typeof decodedPayload.exp === 'number' && typeof decodedPayload.iat === 'number') {
      const now = Math.floor(Date.now() / 1000);
      const halfLife = (decodedPayload.exp - decodedPayload.iat) / 2;
      if (now > decodedPayload.iat + halfLife) {
        const newToken = generateToken(user);
        res.setHeader('X-Refreshed-Token', newToken);
      }
    }

    req.user = user;
    next();
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      res.setHeader('X-Auth-Error', 'session-expired');
      res.status(401).json({
        error: 'Session expired. Please log in again.',
        code: 'AUTH_TOKEN_EXPIRED',
      });
      return;
    }

    console.warn(
      'Token verification failed:',
      error instanceof Error ? error.message : String(error),
    );
    res.setHeader('X-Auth-Error', 'invalid-token');
    res.status(401).json({
      error: 'Invalid token',
      code: 'AUTH_TOKEN_INVALID',
    });
  }
};

// WebSocket authentication function
const authenticateWebSocket = (token: string | null | undefined): AuthenticatedWebSocketIdentity | null => {
  // Platform mode: bypass token validation, return first user
  if (IS_PLATFORM) {
    try {
      const user = userDb.getFirstUser() as AuthUserRecord | null | undefined;
      if (user) {
        const numericId = Number(user.id);
        return { id: numericId, userId: numericId, username: user.username };
      }
      return null;
    } catch (error) {
      console.error('Platform mode WebSocket error:', error);
      return null;
    }
  }

  // Normal OSS JWT validation
  if (!token) {
    return null;
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const decodedPayload = typeof decoded === 'object' && decoded !== null ? decoded : null;
    if (decodedPayload?.scope === HTML_PREVIEW_TICKET_SCOPE) {
      return null;
    }
    const userId = typeof decodedPayload?.userId === 'number'
      ? decodedPayload.userId
      : null;
    if (userId === null) {
      return null;
    }
    // Verify user actually exists in database (matches REST authenticateToken behavior)
    const user = userDb.getUserById(userId) as AuthUserRecord | null | undefined;
    if (!user) {
      return null;
    }
    return { userId: Number(user.id), username: user.username };
  } catch (error) {
    if (!(error instanceof jwt.TokenExpiredError)) {
      console.warn(
        'WebSocket token verification failed:',
        redactMcpActorTokens(error instanceof Error ? error.message : String(error)),
      );
    }
    return null;
  }
};

// Allows standard JWT auth, loopback `X-Dispatch-Token`, or (strictly on `/mcp/*` and `/actor/*`) verified `FRIDAY_ACTOR_TOKEN`.
const authenticateTokenOrLocalDispatch = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  const actorScoped = isActorScopedRequest(req);
  const rawActorToken = extractMcpActorTokenFromHeaders(req.headers);
  if (rawActorToken) {
    if (!actorScoped) {
      res.status(403).json({
        ok: false,
        error: 'FRIDAY_ACTOR_TOKEN is strictly scoped to local /mcp/* and /actor/* endpoints and cannot access /api/* routes.',
        code: 'ACTOR_TOKEN_SCOPE_FORBIDDEN',
      });
      return;
    }
    if (!isLoopbackAddress(req.socket?.remoteAddress ?? req.ip) || hasForwardedForHeader(req)) {
      res.status(401).json({
        ok: false,
        error: 'FRIDAY_ACTOR_TOKEN is restricted to direct loopback MCP/Actor requests',
        code: 'ACTOR_TOKEN_FORBIDDEN',
      });
      return;
    }
    const dispatchSecret = getOrCreateLocalDispatchToken();
    const headerDispatchToken = typeof req.headers['x-dispatch-token'] === 'string'
      ? req.headers['x-dispatch-token'].trim()
      : '';
    if (headerDispatchToken && !secretsMatch(headerDispatchToken, dispatchSecret)) {
      res.status(401).json({
        ok: false,
        error: 'Invalid local dispatch token',
        code: 'DISPATCH_TOKEN_INVALID',
      });
      return;
    }
    const verifiedActor = verifyMcpActorToken(rawActorToken, dispatchSecret);
    if (!verifiedActor) {
      res.status(401).json({
        ok: false,
        error: 'Invalid or tampered FRIDAY_ACTOR_TOKEN',
        code: 'INVALID_ACTOR_TOKEN',
      });
      return;
    }
    req.mcpActor = verifiedActor;
    req.user = resolveFirstDbUserFallback('mcp-actor');
    req.isLocalDispatch = true;
    next();
    return;
  }

  const headerToken = typeof req.headers['x-dispatch-token'] === 'string'
    ? req.headers['x-dispatch-token'].trim()
    : '';
  if (headerToken) {
    if (!isLoopbackAddress(req.socket?.remoteAddress ?? req.ip) || hasForwardedForHeader(req)) {
      res.status(401).json({
        error: 'Local dispatch token is restricted to direct loopback requests',
        code: 'DISPATCH_TOKEN_FORBIDDEN',
      });
      return;
    }
    const expectedToken = getOrCreateLocalDispatchToken();
    if (secretsMatch(headerToken, expectedToken)) {
      req.user = resolveFirstDbUserFallback('local-dispatch');
      req.isLocalDispatch = true;
      next();
      return;
    }
    res.status(401).json({
      error: 'Invalid local dispatch token',
      code: 'DISPATCH_TOKEN_INVALID',
    });
    return;
  }

  await authenticateToken(req, res, next);
};

export {
  validateApiKey,
  authenticateToken,
  authenticateTokenOrLocalDispatch,
  getOrCreateLocalDispatchToken,
  getOrCreateNodeToken,
  verifyNodeToken,
  authenticateNodeWebSocket,
  isLoopbackAddress,
  generateToken,
  authenticateWebSocket,
  JWT_SECRET,
};
