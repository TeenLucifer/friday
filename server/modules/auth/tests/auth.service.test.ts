import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import cors from 'cors';
import express from 'express';

import { closeConnection, initializeDatabase, userDb } from '@/modules/database/index.js';
import { verifyWebSocketClient } from '@/modules/websocket/index.js';
import type { AuthenticatedWebSocketRequest } from '@/shared/types.js';

import { createAuthService } from '../auth.service.js';
import {
  authenticateGroupChatRequest,
  authenticateMcpRequest,
  authenticateToken,
  createAuthRouter,
  createStrictCorsOptionsDelegate,
  generateToken,
  getOrCreateLocalDispatchToken,
  getOrCreateNodeToken,
  isAllowedLocalAutoAuthRequest,
  isAllowedOrigin,
  isPrivateOrLanAddress,
} from '../index.js';

function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind ephemeral port'));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

function rawHttpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.body !== undefined && !('Content-Length' in headers) && !('content-length' in headers)) {
      headers['Content-Length'] = String(Buffer.byteLength(options.body));
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

test('opens the existing user without checking or replacing their password', () => {
  const service = createAuthService({
    users: {
      getFirstUser: () => ({ id: 7, username: 'existing-user' }),
      createUser: () => { throw new Error('existing data must be retained'); },
    },
    generateToken: user => { assert.equal(user.id, 7); return 'local-session'; },
  });
  assert.deepEqual(service.getStatus(), {
    needsSetup: false, isAuthenticated: true,
    user: { id: 7, username: 'existing-user' }, token: 'local-session',
  });
  assert.equal('login' in service, false);
  assert.equal('register' in service, false);
});
test('an empty installation gets a local identity without a setup form', () => {
  const service = createAuthService({
    users: {
      getFirstUser: () => undefined,
      createUser: (username, unusedPasswordHash) => {
        assert.equal(unusedPasswordHash, '');
        return { id: 1, username };
      },
    },
    generateToken: () => 'session',
  });
  assert.equal(service.getStatus().user.username, 'local-user');
});
test('internal session refresh retains the authenticated identity', () => {
  const service = createAuthService({
    users: { getFirstUser: () => undefined, createUser: () => ({ id: 1, username: 'local-user' }) },
    generateToken: user => { assert.equal(user.id, 7); return 'renewed'; },
  });
  assert.deepEqual(service.refreshSession({ id: 7, username: 'existing-user' }), { token: 'renewed' });
  assert.throws(() => service.refreshSession(null));
});

test('strict Origin policy and CORS whitelist loopback, tauri, same-Host LAN, and FRIDAY_ALLOWED_ORIGINS while rejecting cross-site origins', async () => {
  assert.equal(isAllowedOrigin(undefined), true);
  assert.equal(isAllowedOrigin('http://localhost:3001'), true);
  assert.equal(isAllowedOrigin('http://friday.localhost:3001'), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:5173'), true);
  assert.equal(isAllowedOrigin('tauri://localhost'), true);
  assert.equal(isAllowedOrigin('https://192.168.1.20:3443', { requestHost: '192.168.1.20:3443' }), true);
  assert.equal(isAllowedOrigin('https://custom.friday.dev', { allowedOriginsEnv: 'https://custom.friday.dev' }), true);
  assert.equal(isAllowedOrigin('https://evil.example', { requestHost: 'localhost:3001' }), false);
  assert.equal(isAllowedOrigin('null', { requestHost: 'localhost:3001' }), false);

  const app = express();
  app.use(cors(createStrictCorsOptionsDelegate('https://allowed.internal:8443')));
  app.get('/ping', (_req, res) => {
    res.json({ ok: true });
  });
  const server = http.createServer(app);
  const port = await listenServer(server);

  try {
    const allowedRes = await rawHttpRequest({
      port,
      path: '/ping',
      headers: { Host: `friday.localhost:${port}`, Origin: `http://friday.localhost:${port}` },
    });
    assert.equal(allowedRes.statusCode, 200);
    assert.equal(allowedRes.headers['access-control-allow-origin'], `http://friday.localhost:${port}`);

    const envAllowedRes = await rawHttpRequest({
      port,
      path: '/ping',
      headers: { Host: `127.0.0.1:${port}`, Origin: 'https://allowed.internal:8443' },
    });
    assert.equal(envAllowedRes.headers['access-control-allow-origin'], 'https://allowed.internal:8443');

    const deniedRes = await rawHttpRequest({
      port,
      path: '/ping',
      headers: { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example' },
    });
    assert.equal(deniedRes.headers['access-control-allow-origin'], undefined);
  } finally {
    await closeServer(server);
  }
});

test('/api/auth/status only auto-mints JWT for direct loopback same-origin requests and blocks cross-site/forwarded/rebinding calls', async () => {
  const authService = createAuthService({
    users: {
      getFirstUser: () => ({ id: 1, username: 'local-user' }),
      createUser: () => ({ id: 1, username: 'local-user' }),
    },
    generateToken: () => 'minted-local-jwt',
  });
  const app = express();
  app.use('/api/auth', createAuthRouter(authService, authenticateToken));
  const server = http.createServer(app);
  const port = await listenServer(server);

  try {
    const okRes = await rawHttpRequest({
      port,
      path: '/api/auth/status',
      headers: {
        Host: `friday.localhost:${port}`,
        Origin: `http://friday.localhost:${port}`,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    assert.equal(okRes.statusCode, 200);
    assert.equal(JSON.parse(okRes.body).token, 'minted-local-jwt');

    const evilOrigin = await rawHttpRequest({
      port,
      path: '/api/auth/status',
      headers: { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example' },
    });
    assert.equal(evilOrigin.statusCode, 403);
    assert.equal(JSON.parse(evilOrigin.body).code, 'AUTH_ORIGIN_FORBIDDEN');

    const crossSite = await rawHttpRequest({
      port,
      path: '/api/auth/status',
      headers: { Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(crossSite.statusCode, 403);
    assert.equal(JSON.parse(crossSite.body).code, 'AUTH_CROSS_SITE_FORBIDDEN');

    const forwarded = await rawHttpRequest({
      port,
      path: '/api/auth/status',
      headers: { Host: `127.0.0.1:${port}`, 'X-Forwarded-For': '203.0.113.10' },
    });
    assert.equal(forwarded.statusCode, 403);
    assert.equal(JSON.parse(forwarded.body).code, 'AUTH_FORWARDED_FORBIDDEN');

    const rebindingHost = await rawHttpRequest({
      port,
      path: '/api/auth/status',
      headers: { Host: 'rebind.evil.example' },
    });
    assert.equal(rebindingHost.statusCode, 403);
    assert.equal(JSON.parse(rebindingHost.body).code, 'AUTH_HOST_FORBIDDEN');

    // FRIDAY_ALLOWED_ORIGINS is forwarded to isAllowedLocalAutoAuthRequest in /api/auth/status
    const prevAllowedOrigins = process.env.FRIDAY_ALLOWED_ORIGINS;
    process.env.FRIDAY_ALLOWED_ORIGINS = 'https://friday.example.local:3443';
    try {
      const allowedOriginRes = await rawHttpRequest({
        port,
        path: '/api/auth/status',
        headers: {
          Host: 'friday.example.local:3443',
          Origin: 'https://friday.example.local:3443',
          'Sec-Fetch-Site': 'same-origin',
        },
      });
      assert.equal(allowedOriginRes.statusCode, 200);
      assert.equal(JSON.parse(allowedOriginRes.body).token, 'minted-local-jwt');
    } finally {
      if (prevAllowedOrigins === undefined) {
        delete process.env.FRIDAY_ALLOWED_ORIGINS;
      } else {
        process.env.FRIDAY_ALLOWED_ORIGINS = prevAllowedOrigins;
      }
    }
  } finally {
    await closeServer(server);
  }
});

test('isPrivateOrLanAddress and FRIDAY_LAN_AUTO_AUTH enforce controlled LAN auto-auth without weakening security guards', () => {
  assert.equal(isPrivateOrLanAddress('192.168.1.20'), true);
  assert.equal(isPrivateOrLanAddress('10.0.0.5'), true);
  assert.equal(isPrivateOrLanAddress('172.16.0.9'), true);
  assert.equal(isPrivateOrLanAddress('172.31.255.1'), true);
  assert.equal(isPrivateOrLanAddress('100.64.1.2'), true);
  assert.equal(isPrivateOrLanAddress('::ffff:192.168.1.20'), true);
  assert.equal(isPrivateOrLanAddress('fd12:3456::1'), true);
  assert.equal(isPrivateOrLanAddress('fe80::1%eth0'), true);
  assert.equal(isPrivateOrLanAddress('127.0.0.1'), false);
  assert.equal(isPrivateOrLanAddress('::1'), false);
  assert.equal(isPrivateOrLanAddress('203.0.113.10'), false);
  assert.equal(isPrivateOrLanAddress('172.32.0.1'), false);
  assert.equal(isPrivateOrLanAddress('::ffff:8.8.8.8'), false);

  const makeMockReq = (
    remoteAddress: string,
    headers: Record<string, string>,
  ) => ({
    headers,
    socket: { remoteAddress } as http.IncomingMessage['socket'],
  });

  // Default (allowLanAutoAuth off): LAN peer is rejected with AUTH_LOOPBACK_REQUIRED
  const defaultLanCheck = isAllowedLocalAutoAuthRequest(
    makeMockReq('192.168.1.50', {
      host: '192.168.1.20:3001',
      origin: 'http://192.168.1.20:3001',
      'sec-fetch-site': 'same-origin',
    }),
    { allowLanAutoAuth: false },
  );
  assert.equal(defaultLanCheck.ok, false);
  if (!defaultLanCheck.ok) {
    assert.equal(defaultLanCheck.code, 'AUTH_LOOPBACK_REQUIRED');
  }

  // Enabled (FRIDAY_LAN_AUTO_AUTH=true): direct LAN same-origin succeeds
  assert.deepEqual(
    isAllowedLocalAutoAuthRequest(
      makeMockReq('::ffff:192.168.1.50', {
        host: '192.168.1.20:3001',
        origin: 'http://192.168.1.20:3001',
        'sec-fetch-site': 'same-origin',
      }),
      { allowLanAutoAuth: true },
    ),
    { ok: true },
  );

  // Enabled: still blocks public peer, X-Forwarded-For, cross-site, and mismatched/evil Origin
  const publicPeer = isAllowedLocalAutoAuthRequest(
    makeMockReq('203.0.113.10', { host: '192.168.1.20:3001' }),
    { allowLanAutoAuth: true },
  );
  assert.equal(publicPeer.ok, false);
  if (!publicPeer.ok) assert.equal(publicPeer.code, 'AUTH_LOOPBACK_REQUIRED');

  const lanForwarded = isAllowedLocalAutoAuthRequest(
    makeMockReq('192.168.1.50', {
      host: '192.168.1.20:3001',
      'x-forwarded-for': '203.0.113.10',
    }),
    { allowLanAutoAuth: true },
  );
  assert.equal(lanForwarded.ok, false);
  if (!lanForwarded.ok) assert.equal(lanForwarded.code, 'AUTH_FORWARDED_FORBIDDEN');

  const lanCrossSite = isAllowedLocalAutoAuthRequest(
    makeMockReq('192.168.1.50', {
      host: '192.168.1.20:3001',
      'sec-fetch-site': 'cross-site',
    }),
    { allowLanAutoAuth: true },
  );
  assert.equal(lanCrossSite.ok, false);
  if (!lanCrossSite.ok) assert.equal(lanCrossSite.code, 'AUTH_CROSS_SITE_FORBIDDEN');

  const lanOtherHostOrigin = isAllowedLocalAutoAuthRequest(
    makeMockReq('192.168.1.50', {
      host: '192.168.1.20:3001',
      origin: 'http://192.168.1.99:8080',
    }),
    { allowLanAutoAuth: true },
  );
  assert.equal(lanOtherHostOrigin.ok, false);
  if (!lanOtherHostOrigin.ok) assert.equal(lanOtherHostOrigin.code, 'AUTH_ORIGIN_FORBIDDEN');
});

test('POST /api/auth/token-login verifies node-token in constant time and enforces Origin / cross-site guards', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-token-login-test-'));
  const prevNodeTokenPath = process.env.FRIDAY_NODE_TOKEN_PATH;
  const prevAllowedOrigins = process.env.FRIDAY_ALLOWED_ORIGINS;
  const tokenFile = path.join(tmpDir, 'node-token');
  process.env.FRIDAY_NODE_TOKEN_PATH = tokenFile;
  process.env.FRIDAY_ALLOWED_ORIGINS = 'https://headless.friday.internal';

  const expectedNodeToken = getOrCreateNodeToken();
  assert.equal(fs.readFileSync(tokenFile, 'utf8').trim(), expectedNodeToken);

  const authService = createAuthService({
    users: {
      getFirstUser: () => ({ id: 9, username: 'linux-user' }),
      createUser: () => ({ id: 9, username: 'linux-user' }),
    },
    generateToken: () => 'minted-token-login-jwt',
  });
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter(authService, authenticateToken));
  const server = http.createServer(app);
  const port = await listenServer(server);

  try {
    // 1. Valid node token on LAN Origin succeeds and matches /api/auth/status payload shape
    const okRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/token-login',
      headers: {
        'Content-Type': 'application/json',
        Host: '192.168.1.20:3001',
        Origin: 'http://192.168.1.20:3001',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ token: `  ${expectedNodeToken}  ` }),
    });
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(okRes.body), {
      needsSetup: false,
      isAuthenticated: true,
      user: { id: 9, username: 'linux-user' },
      token: 'minted-token-login-jwt',
    });

    // 2. Valid node token via FRIDAY_ALLOWED_ORIGINS domain succeeds
    const allowedDomainRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/token-login',
      headers: {
        'Content-Type': 'application/json',
        Host: 'headless.friday.internal',
        Origin: 'https://headless.friday.internal',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ token: expectedNodeToken }),
    });
    assert.equal(allowedDomainRes.statusCode, 200);

    // 3. Missing/empty token returns 400
    const emptyRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/token-login',
      headers: {
        'Content-Type': 'application/json',
        Host: '192.168.1.20:3001',
        Origin: 'http://192.168.1.20:3001',
      },
      body: JSON.stringify({ token: '   ' }),
    });
    assert.equal(emptyRes.statusCode, 400);
    assert.equal(JSON.parse(emptyRes.body).code, 'AUTH_TOKEN_REQUIRED');

    // 4. Invalid token returns 401
    const wrongRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/token-login',
      headers: {
        'Content-Type': 'application/json',
        Host: '192.168.1.20:3001',
        Origin: 'http://192.168.1.20:3001',
      },
      body: JSON.stringify({ token: 'wrong-node-token' }),
    });
    assert.equal(wrongRes.statusCode, 401);
    assert.equal(JSON.parse(wrongRes.body).code, 'NODE_TOKEN_INVALID');

    // 5. Cross-site request blocked with 403 even with valid token
    const crossSiteRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/token-login',
      headers: {
        'Content-Type': 'application/json',
        Host: '192.168.1.20:3001',
        Origin: 'http://192.168.1.20:3001',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ token: expectedNodeToken }),
    });
    assert.equal(crossSiteRes.statusCode, 403);
    assert.equal(JSON.parse(crossSiteRes.body).code, 'AUTH_CROSS_SITE_FORBIDDEN');

    // 6. Disallowed Origin blocked with 403 even with valid token
    const evilOriginRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/token-login',
      headers: {
        'Content-Type': 'application/json',
        Host: '192.168.1.20:3001',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ token: expectedNodeToken }),
    });
    assert.equal(evilOriginRes.statusCode, 403);
    assert.equal(JSON.parse(evilOriginRes.body).code, 'AUTH_ORIGIN_FORBIDDEN');

    // 7. DNS-rebinding Host blocked with 403 even with valid token
    const evilHostRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/token-login',
      headers: {
        'Content-Type': 'application/json',
        Host: 'rebind.evil.example',
      },
      body: JSON.stringify({ token: expectedNodeToken }),
    });
    assert.equal(evilHostRes.statusCode, 403);
    assert.equal(JSON.parse(evilHostRes.body).code, 'AUTH_HOST_FORBIDDEN');
  } finally {
    await closeServer(server);
    if (prevNodeTokenPath === undefined) {
      delete process.env.FRIDAY_NODE_TOKEN_PATH;
    } else {
      process.env.FRIDAY_NODE_TOKEN_PATH = prevNodeTokenPath;
    }
    if (prevAllowedOrigins === undefined) {
      delete process.env.FRIDAY_ALLOWED_ORIGINS;
    } else {
      process.env.FRIDAY_ALLOWED_ORIGINS = prevAllowedOrigins;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('query ?token= is restricted to GET SSE routes, MCP/group endpoints reject unauthenticated loopback & X-Forwarded-For bypass, and WS enforces Origin whitelist', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-auth-test-'));
  const prevDbPath = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(tmpDir, 'auth.db');
  await initializeDatabase();
  const dbUser = userDb.getFirstUser() ?? userDb.createUser('local-user', '');
  const jwtToken = generateToken(dbUser);
  const dispatchToken = getOrCreateLocalDispatchToken();

  const app = express();
  app.get('/api/tasks', authenticateToken, (_req, res) => res.json({ ok: true }));
  app.get('/api/providers/search/sessions', authenticateToken, (_req, res) => res.json({ ok: true }));
  app.post('/api/group/notifications/stream', authenticateGroupChatRequest, (_req, res) => res.json({ ok: true }));
  app.get('/api/group/notifications/stream', authenticateGroupChatRequest, (_req, res) => res.json({ ok: true }));
  app.post('/mcp/tasks', authenticateMcpRequest, (_req, res) => res.json({ ok: true }));
  const server = http.createServer(app);
  const port = await listenServer(server);

  try {
    // 1. ?token= rejected on normal REST route, accepted on GET SSE routes
    const restQueryToken = await rawHttpRequest({
      port,
      path: `/api/tasks?token=${encodeURIComponent(jwtToken)}`,
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(restQueryToken.statusCode, 401);

    const providerSse = await rawHttpRequest({
      port,
      path: `/api/providers/search/sessions?token=${encodeURIComponent(jwtToken)}`,
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(providerSse.statusCode, 200);

    const groupSseGet = await rawHttpRequest({
      port,
      path: `/api/group/notifications/stream?token=${encodeURIComponent(jwtToken)}`,
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(groupSseGet.statusCode, 200);

    const groupSsePost = await rawHttpRequest({
      port,
      method: 'POST',
      path: `/api/group/notifications/stream?token=${encodeURIComponent(jwtToken)}`,
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(groupSsePost.statusCode, 401);

    // 2. MCP endpoint rejects unauthenticated loopback, evil Origin, DNS-rebinding Host, and X-Forwarded-For + X-Dispatch-Token
    const mcpUnauth = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/mcp/tasks',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(mcpUnauth.statusCode, 401);

    const mcpEvilOrigin = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/mcp/tasks',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'https://evil.example',
        'X-Dispatch-Token': dispatchToken,
      },
    });
    assert.equal(mcpEvilOrigin.statusCode, 403);

    const mcpEvilHost = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/mcp/tasks',
      headers: {
        Host: 'attacker.example:3001',
        'X-Dispatch-Token': dispatchToken,
      },
    });
    assert.equal(mcpEvilHost.statusCode, 403);

    const mcpForwardedDispatch = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/mcp/tasks',
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Forwarded-For': '198.51.100.7',
        'X-Dispatch-Token': dispatchToken,
      },
    });
    assert.equal(mcpForwardedDispatch.statusCode, 401);

    const mcpValidDispatch = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/mcp/tasks',
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Dispatch-Token': dispatchToken,
      },
    });
    assert.equal(mcpValidDispatch.statusCode, 200);

    // 3. WebSocket verifyWebSocketClient enforces Origin whitelist
    const wsReqBase = {
      url: '/ws?token=valid-jwt',
      headers: { host: 'friday.localhost:3001' },
    } as unknown as AuthenticatedWebSocketRequest;
    const wsDeps = {
      isPlatform: false,
      authenticateWebSocket: () => ({ id: 1, username: 'local-user' }),
    };
    assert.equal(
      verifyWebSocketClient({ origin: 'http://friday.localhost:3001', secure: false, req: wsReqBase }, wsDeps),
      true,
    );
    assert.equal(
      verifyWebSocketClient({ origin: '', secure: false, req: wsReqBase }, wsDeps),
      true,
    );
    assert.equal(
      verifyWebSocketClient({ origin: 'https://evil.example', secure: false, req: wsReqBase }, wsDeps),
      false,
    );
    assert.equal(
      verifyWebSocketClient({ origin: 'null', secure: false, req: wsReqBase }, wsDeps),
      false,
    );
  } finally {
    await closeServer(server);
    closeConnection();
    if (prevDbPath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = prevDbPath;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
