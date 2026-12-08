// @ts-nocheck -- JWT request augmentation is narrowed by Auth route contracts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import jwt from 'jsonwebtoken';

import { resolveFridayDataDir } from '@/shared/data-dir.js';
import { IS_PLATFORM, secretsMatch } from '@/shared/utils.js';

import { userDb, appConfigDb } from '../database/index.js';

const LOCAL_DISPATCH_TOKEN_FILENAME = 'local-dispatch-token';
const NODE_TOKEN_FILENAME = 'node-token';
let cachedLocalDispatchToken = null;
let cachedNodeToken = null;

function getDefaultLocalDispatchTokenPath() {
  return process.env.FRIDAY_DISPATCH_TOKEN_PATH
    || process.env.CLOUDCLI_DISPATCH_TOKEN_PATH
    || path.join(resolveFridayDataDir(), LOCAL_DISPATCH_TOKEN_FILENAME);
}

function getDefaultNodeTokenPath() {
  return process.env.FRIDAY_NODE_TOKEN_PATH
    || process.env.CLOUDCLI_NODE_TOKEN_PATH
    || path.join(resolveFridayDataDir(), NODE_TOKEN_FILENAME);
}

function readOrCreatePersistentSecret(tokenPath, defaultPath, getCached, setCached, label) {
  if (tokenPath === defaultPath && getCached()) {
    return getCached();
  }

  try {
    if (fs.existsSync(tokenPath)) {
      const existing = fs.readFileSync(tokenPath, 'utf8').trim();
      if (existing.length >= 32) {
        if (tokenPath === defaultPath) {
          setCached(existing);
        }
        return existing;
      }
    }
  } catch {
    // Regenerate below if unreadable.
  }

  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
    fs.writeFileSync(tokenPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch (error) {
    console.warn(
      `[WARN] Auth: failed to persist ${label}:`,
      error instanceof Error ? error.message : String(error),
    );
  }
  if (tokenPath === defaultPath) {
    setCached(generated);
  }
  return generated;
}

/**
 * Ensures a per-host random secret exists at ~/.cloudcli/local-dispatch-token (0600) so
 * local automation (e.g. Friday dispatching managed PTYs on 127.0.0.1:3001) can authenticate
 * safely without relying on spoofable Host headers or short-lived browser JWTs.
 */
function getOrCreateLocalDispatchToken(tokenPath = getDefaultLocalDispatchTokenPath()) {
  return readOrCreatePersistentSecret(
    tokenPath,
    getDefaultLocalDispatchTokenPath(),
    () => cachedLocalDispatchToken,
    (value) => { cachedLocalDispatchToken = value; },
    LOCAL_DISPATCH_TOKEN_FILENAME,
  );
}

/**
 * Ensures a per-host pairing secret exists at ~/.cloudcli/node-token (0600) so a trusted
 * Hub server can proxy authenticated HTTP and /shell WebSocket traffic to this Node via X-Node-Token.
 */
function getOrCreateNodeToken(tokenPath = getDefaultNodeTokenPath()) {
  return readOrCreatePersistentSecret(
    tokenPath,
    getDefaultNodeTokenPath(),
    () => cachedNodeToken,
    (value) => { cachedNodeToken = value; },
    NODE_TOKEN_FILENAME,
  );
}

function verifyNodeToken(candidateToken, tokenPath = getDefaultNodeTokenPath()) {
  if (typeof candidateToken !== 'string') return false;
  const trimmed = candidateToken.trim();
  if (!trimmed) return false;
  return secretsMatch(trimmed, getOrCreateNodeToken(tokenPath));
}

function resolveFirstDbUserFallback(fallbackUsername) {
  let localUser = null;
  try {
    localUser = userDb.getFirstUser();
  } catch {
    // Standalone tests or pre-init environments may not have the users table initialized.
  }
  return localUser ?? { id: 0, username: fallbackUsername };
}

const authenticateNodeWebSocket = (token, tokenPath = getDefaultNodeTokenPath()) => {
  if (!verifyNodeToken(token, tokenPath)) {
    return null;
  }
  const user = resolveFirstDbUserFallback('remote-node');
  return { id: user.id, userId: user.id, username: user.username, isNodeAuth: true };
};

function isLoopbackAddress(address) {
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

function isSseQueryTokenRoute(req) {
  if (typeof req?.method !== 'string' || req.method.toUpperCase() !== 'GET') {
    return false;
  }
  const cleanPath = typeof req.path === 'string' ? req.path.replace(/\/+$/, '') : '';
  const cleanBase = typeof req.baseUrl === 'string' ? req.baseUrl.replace(/\/+$/, '') : '';
  const fullPath = `${cleanBase}${cleanPath}`;
  return SSE_QUERY_TOKEN_PATHS.has(fullPath) || SSE_QUERY_TOKEN_PATHS.has(cleanPath);
}

function hasForwardedForHeader(req) {
  const header = req?.headers?.['x-forwarded-for'];
  if (typeof header === 'string') return header.trim().length > 0;
  if (Array.isArray(header)) return header.some((entry) => typeof entry === 'string' && entry.trim().length > 0);
  return false;
}

// Use env var if set, otherwise auto-generate a unique secret per installation
const JWT_SECRET = process.env.JWT_SECRET || appConfigDb.getOrCreateJwtSecret();

// Optional API key middleware
const validateApiKey = (req, res, next) => {
  // Skip API key validation if not configured
  if (!process.env.API_KEY) {
    return next();
  }
  
  if (!secretsMatch(req.headers['x-api-key'], process.env.API_KEY)) {
    return res.status(401).json({ error: 'Invalid API key' });
  }
  next();
};

// JWT authentication middleware (also accepts valid X-Node-Token from a paired Hub proxy)
const authenticateToken = async (req, res, next) => {
  const nodeHeader = typeof req.headers['x-node-token'] === 'string'
    ? req.headers['x-node-token'].trim()
    : '';
  if (nodeHeader) {
    if (verifyNodeToken(nodeHeader)) {
      req.user = resolveFirstDbUserFallback('remote-node');
      req.isNodeAuth = true;
      return next();
    }
    return res.status(401).json({
      error: 'Invalid node token',
      code: 'NODE_TOKEN_INVALID',
    });
  }

  // Platform mode:  use single database user
  if (IS_PLATFORM) {
    try {
      const user = userDb.getFirstUser();
      if (!user) {
        return res.status(500).json({ error: 'Platform mode: No user found in database' });
      }
      req.user = user;
      return next();
    } catch (error) {
      console.error('Platform mode error:', error);
      return res.status(500).json({ error: 'Platform mode: Failed to fetch user' });
    }
  }

  // Normal OSS JWT validation
  const authHeader = req.headers['authorization'];
  let token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN

  // Only allow ?token= query authentication on GET SSE/EventSource endpoints (EventSource cannot set custom headers).
  if (!token && isSseQueryTokenRoute(req) && typeof req.query?.token === 'string' && req.query.token.trim()) {
    token = req.query.token.trim();
  }

  if (!token) {
    res.setHeader('X-Auth-Error', 'invalid-token');
    return res.status(401).json({
      error: 'Access denied. No token provided.',
      code: 'AUTH_TOKEN_INVALID',
    });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);

    // Verify user still exists and is active
    const user = userDb.getUserById(decoded.userId);
    if (!user) {
      res.setHeader('X-Auth-Error', 'invalid-token');
      return res.status(401).json({
        error: 'Invalid token. User not found.',
        code: 'AUTH_TOKEN_INVALID',
      });
    }

    // Auto-refresh: if token is past halfway through its lifetime, issue a new one
    if (decoded.exp && decoded.iat) {
      const now = Math.floor(Date.now() / 1000);
      const halfLife = (decoded.exp - decoded.iat) / 2;
      if (now > decoded.iat + halfLife) {
        const newToken = generateToken(user);
        res.setHeader('X-Refreshed-Token', newToken);
      }
    }

    req.user = user;
    next();
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      res.setHeader('X-Auth-Error', 'session-expired');
      return res.status(401).json({
        error: 'Session expired. Please log in again.',
        code: 'AUTH_TOKEN_EXPIRED',
      });
    }

    console.warn(
      'Token verification failed:',
      error instanceof Error ? error.message : String(error),
    );
    res.setHeader('X-Auth-Error', 'invalid-token');
    return res.status(401).json({
      error: 'Invalid token',
      code: 'AUTH_TOKEN_INVALID',
    });
  }
};

// Generate JWT token
const generateToken = (user) => {
  return jwt.sign(
    {
      userId: user.id,
      username: user.username
    },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
};

// WebSocket authentication function
const authenticateWebSocket = (token) => {
  // Platform mode: bypass token validation, return first user
  if (IS_PLATFORM) {
    try {
      const user = userDb.getFirstUser();
      if (user) {
        return { id: user.id, userId: user.id, username: user.username };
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
    // Verify user actually exists in database (matches REST authenticateToken behavior)
    const user = userDb.getUserById(decoded.userId);
    if (!user) {
      return null;
    }
    return { userId: user.id, username: user.username };
  } catch (error) {
    if (!(error instanceof jwt.TokenExpiredError)) {
      console.warn(
        'WebSocket token verification failed:',
        error instanceof Error ? error.message : String(error),
      );
    }
    return null;
  }
};

// Allows either standard JWT auth or loopback requests carrying ~/.cloudcli/local-dispatch-token.
const authenticateTokenOrLocalDispatch = async (req, res, next) => {
  const headerToken = typeof req.headers['x-dispatch-token'] === 'string'
    ? req.headers['x-dispatch-token'].trim()
    : '';
  if (headerToken) {
    if (!isLoopbackAddress(req.socket?.remoteAddress ?? req.ip) || hasForwardedForHeader(req)) {
      return res.status(401).json({
        error: 'Local dispatch token is restricted to direct loopback requests',
        code: 'DISPATCH_TOKEN_FORBIDDEN',
      });
    }
    const expectedToken = getOrCreateLocalDispatchToken();
    if (secretsMatch(headerToken, expectedToken)) {
      let localUser = null;
      try {
        localUser = userDb.getFirstUser();
      } catch {
        // Standalone tests or pre-init environments may not have the users table initialized.
      }
      req.user = localUser ?? { id: 0, username: 'local-dispatch' };
      req.isLocalDispatch = true;
      return next();
    }
    return res.status(401).json({
      error: 'Invalid local dispatch token',
      code: 'DISPATCH_TOKEN_INVALID',
    });
  }

  return authenticateToken(req, res, next);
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
  JWT_SECRET
};
