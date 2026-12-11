import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';

import {
  authenticateNodeWebSocket,
  authenticateToken,
  getOrCreateNodeToken,
  verifyNodeToken,
} from '@/modules/auth/index.js';
import {
  buildProxyTargetUrl,
  collectLocalLanUrls,
  createLanDiscoveryService,
  createNodeHttpProxyRouter,
  createNodesRouter,
  createNodesService,
  deriveNodeDisplayName,
  getLocalMachineName,
  handleNodeShellProxyConnection,
  parseDiscoveryBeacon,
  validateNodeUrl,
} from '@/modules/nodes/index.js';
import { verifyWebSocketClient } from '@/modules/websocket/index.js';
import type { AuthenticatedWebSocketRequest } from '@/shared/types.js';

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

test('X-Node-Token authenticates HTTP and WebSocket upgrades with constant-time verification', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-node-auth-'));
  const tokenFile = path.join(tmpDir, 'node-token');
  const prevEnv = process.env.CLOUDCLI_NODE_TOKEN_PATH;
  process.env.CLOUDCLI_NODE_TOKEN_PATH = tokenFile;

  const app = express();
  app.get('/api/protected', authenticateToken, (req, res) => {
    const user = (req as express.Request & { user?: { username?: string } }).user;
    res.json({ ok: true, username: user?.username ?? null });
  });
  const server = http.createServer(app);

  try {
    const token = getOrCreateNodeToken(tokenFile);
    assert.equal(token.length, 64);
    assert.equal(getOrCreateNodeToken(tokenFile), token);
    assert.equal(verifyNodeToken(token, tokenFile), true);
    assert.equal(verifyNodeToken('wrong-token', tokenFile), false);

    const port = await listenServer(server);

    const validRes = await fetch(`http://127.0.0.1:${port}/api/protected`, {
      headers: { 'X-Node-Token': token },
    });
    assert.equal(validRes.status, 200);
    const validBody = (await validRes.json()) as { ok: boolean };
    assert.equal(validBody.ok, true);

    const invalidRes = await fetch(`http://127.0.0.1:${port}/api/protected`, {
      headers: { 'X-Node-Token': 'bad-token-value' },
    });
    assert.equal(invalidRes.status, 401);
    assert.equal(invalidRes.headers.get('x-auth-error'), null);

    // WebSocket verifyWebSocketClient check
    const goodReq = {
      url: '/shell',
      headers: { 'x-node-token': token },
    } as unknown as AuthenticatedWebSocketRequest;
    const badReq = {
      url: '/shell',
      headers: { 'x-node-token': 'invalid' },
    } as unknown as AuthenticatedWebSocketRequest;

    assert.equal(
      verifyWebSocketClient(
        { origin: '', secure: false, req: goodReq },
        {
          isPlatform: false,
          authenticateWebSocket: () => null,
          authenticateNodeToken: (candidate) => authenticateNodeWebSocket(candidate, tokenFile),
        },
      ),
      true,
    );
    assert.equal(
      verifyWebSocketClient(
        { origin: '', secure: false, req: badReq },
        {
          isPlatform: false,
          authenticateWebSocket: () => null,
          authenticateNodeToken: (candidate) => authenticateNodeWebSocket(candidate, tokenFile),
        },
      ),
      false,
    );
  } finally {
    await closeServer(server);
    if (prevEnv === undefined) delete process.env.CLOUDCLI_NODE_TOKEN_PATH;
    else process.env.CLOUDCLI_NODE_TOKEN_PATH = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('nodes service manages nodes.json CRUD, validates URLs, and never exposes remote tokens in listNodes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-nodes-crud-'));
  const nodesFile = path.join(tmpDir, 'nodes.json');

  try {
    assert.throws(() => validateNodeUrl('file:///etc/passwd'), /http:\/\/ and https:\/\//i);
    assert.throws(() => validateNodeUrl('ftp://10.0.0.1:21'), /http:\/\/ and https:\/\//i);
    assert.throws(() => validateNodeUrl('http://user:pass@10.0.0.1:3001'), /credentials/i);
    assert.equal(validateNodeUrl('https://192.0.2.10:3443/'), 'https://192.0.2.10:3443');

    const service = createNodesService({
      nodesFilePath: nodesFile,
      serverPort: 3001,
      getLocalNodeToken: () => 'local-secret-token-1234567890abcdef1234567890abcdef1234567890ab',
      getLocalMachineName: () => 'Dev-MacBook-Air',
      getLocalPlatform: () => 'darwin',
      probeNode: async (target) => ({
        ok: target.url.includes('online'),
        statusCode: target.url.includes('online') ? 200 : 502,
        latencyMs: 5,
        ...(target.url.includes('online') ? { machineName: 'DESKTOP-TAC2FP7', platform: 'win32' } : {}),
      }),
    });

    const created = await service.createNode({
      name: 'Win工作机',
      url: 'https://online.internal:3443/',
      token: 'super-secret-remote-token',
      insecureTls: true,
    });
    assert.equal(created.displayName, 'Win工作机');
    assert.equal(created.remoteHostname, 'DESKTOP-TAC2FP7');
    assert.equal(created.platform, 'win32');
    assert.equal(created.hasToken, true);
    assert.equal('token' in created, false);

    // Offline unnamed node without cached remoteHostname falls back to host:port
    const unnamed = await service.createNode({
      url: 'http://192.0.2.10:3001',
      token: 'second-secret-token',
    });
    assert.equal(unnamed.displayName, '192.0.2.10:3001');
    assert.equal(unnamed.insecureTls, false);

    // Updating name without token preserves stored secret token; clearing name reverts to cached remoteHostname
    service.updateNode(created.id, { name: 'Windows 主力机' });
    assert.equal(service.getStoredNodeById(created.id)?.token, 'super-secret-remote-token');

    const list = await service.listNodes();
    assert.equal(list.length, 3);
    assert.equal(list[0]?.id, service.getSelfId());
    assert.equal(list[0]?.peerId, service.getSelfId());
    assert.equal(list[0]?.isLocal, true);
    assert.equal(list[0]?.displayName, 'Dev-MacBook-Air');
    assert.equal(list[0]?.machineName, 'Dev-MacBook-Air');
    assert.equal(list[0]?.platform, 'darwin');
    assert.equal(list[1]?.displayName, 'Windows 主力机');
    assert.equal(list[1]?.platform, 'win32');
    assert.equal(list[1]?.status, 'online');
    assert.equal('token' in list[1], false);
    assert.equal(list[2]?.status, 'offline');
    assert.equal('token' in list[2], false);

    // Manual local alias overrides machineName, and clearing restores default real machine name
    const renamedLocal = service.updateNode(service.getSelfId(), { name: '主力本' });
    assert.equal(renamedLocal.displayName, '主力本');
    const restoredLocal = service.updateNode(service.getSelfId(), { name: '' });
    assert.equal(restoredLocal.displayName, 'Dev-MacBook-Air');

    // Clearing manual remote alias reverts displayName to cached remoteHostname
    const revertedRemote = service.updateNode(created.id, { name: '' });
    assert.equal(revertedRemote.displayName, 'DESKTOP-TAC2FP7');

    const selfInfo = service.getSelfPairingInfo();
    assert.equal(selfInfo.port, 3001);
    assert.equal(selfInfo.machineName, 'Dev-MacBook-Air');
    assert.equal(selfInfo.platform, 'darwin');
    assert.equal(selfInfo.nodeToken, 'local-secret-token-1234567890abcdef1234567890abcdef1234567890ab');

    service.deleteNode(unnamed.id);
    const afterDelete = await service.listNodes();
    assert.equal(afterDelete.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getLocalMachineName and remote machine name discovery handle macOS/Windows, offline caching, and legacy nodes', async () => {
  assert.equal(
    getLocalMachineName({
      platform: 'darwin',
      readMacComputerName: () => 'Dev-MacBook-Air',
      hostname: () => 'WangMac.local',
    }),
    'Dev-MacBook-Air',
  );
  assert.equal(
    getLocalMachineName({
      platform: 'darwin',
      readMacComputerName: () => null,
      hostname: () => 'WangMac.local',
    }),
    'WangMac',
  );
  assert.equal(
    getLocalMachineName({
      platform: 'win32',
      hostname: () => 'DESKTOP-TAC2FP7',
    }),
    'DESKTOP-TAC2FP7',
  );
  assert.equal(deriveNodeDisplayName('手动别名', 'https://192.0.2.10:3443', 'DESKTOP-TAC2FP7'), '手动别名');
  assert.equal(deriveNodeDisplayName(undefined, 'https://192.0.2.10:3443', 'DESKTOP-TAC2FP7'), 'DESKTOP-TAC2FP7');
  assert.equal(deriveNodeDisplayName(undefined, 'https://192.0.2.10:3443', undefined), '192.0.2.10:3443');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-nodes-hostname-'));
  const nodesFile = path.join(tmpDir, 'nodes.json');
  const token = 'remote-token-cccccccccccccccccccccccccccccccccccccccccccccccccccc';

  // Modern remote node exposing /api/nodes/self with machineName
  const modernApp = express();
  modernApp.get('/api/nodes/self', (req, res) => {
    if (req.headers['x-node-token'] !== token) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    res.json({ success: true, id: 'local', machineName: 'DESKTOP-TAC2FP7', hostname: 'DESKTOP-TAC2FP7', platform: 'win32', port: 3001, nodeToken: token });
  });
  const modernServer = http.createServer(modernApp);
  const modernPort = await listenServer(modernServer);

  // Legacy remote node without /api/nodes/self (404), only /api/auth/user
  const legacyApp = express();
  legacyApp.get('/api/auth/user', (req, res) => {
    if (req.headers['x-node-token'] !== token) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    res.json({ user: { id: 1, username: 'legacy' } });
  });
  const legacyServer = http.createServer(legacyApp);
  const legacyPort = await listenServer(legacyServer);

  try {
    const service = createNodesService({ nodesFilePath: nodesFile, serverPort: 3001, probeTimeoutMs: 1500 });

    const testModern = await service.testConnection({ url: `http://127.0.0.1:${modernPort}`, token });
    assert.equal(testModern.ok, true);
    assert.equal(testModern.machineName, 'DESKTOP-TAC2FP7');
    assert.equal(testModern.platform, 'win32');

    // Create unnamed node -> auto-discovers and caches remoteHostname & platform
    const createdModern = await service.createNode({ url: `http://127.0.0.1:${modernPort}`, token });
    assert.equal(createdModern.displayName, 'DESKTOP-TAC2FP7');
    assert.equal(createdModern.remoteHostname, 'DESKTOP-TAC2FP7');
    assert.equal(createdModern.platform, 'win32');

    // Legacy node without /api/nodes/self still passes online check and falls back to host:port
    const createdLegacy = await service.createNode({ url: `http://127.0.0.1:${legacyPort}`, token });
    assert.equal(createdLegacy.status, 'online');
    assert.equal(createdLegacy.displayName, `127.0.0.1:${legacyPort}`);
    assert.equal(createdLegacy.platform, undefined);

    // Stop modern remote server -> cached remoteHostname & platform still render while offline
    await closeServer(modernServer);
    const listAfterOffline = await service.listNodes();
    const offlineModern = listAfterOffline.find((item) => item.id === createdModern.id);
    assert.equal(offlineModern?.status, 'offline');
    assert.equal(offlineModern?.displayName, 'DESKTOP-TAC2FP7');
    assert.equal(offlineModern?.remoteHostname, 'DESKTOP-TAC2FP7');
    assert.equal(offlineModern?.platform, 'win32');
  } finally {
    await closeServer(modernServer).catch(() => undefined);
    await closeServer(legacyServer);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP reverse proxy attaches X-Node-Token, relays body/query/status, and returns 502 when remote is offline', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-nodes-http-proxy-'));
  const nodesFile = path.join(tmpDir, 'nodes.json');
  const remoteToken = 'remote-secret-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  // Mock remote Node server
  const remoteApp = express();
  remoteApp.use(express.json());
  remoteApp.get('/api/auth/user', (req, res) => {
    if (req.headers['x-node-token'] !== remoteToken) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    res.json({ user: { id: 1, username: 'remote' } });
  });
  remoteApp.post('/api/tasks/demo/dispatch', (req, res) => {
    res.setHeader('X-Auth-Error', 'should-be-stripped');
    res.status(201).json({
      receivedNodeToken: req.headers['x-node-token'],
      receivedAuthHeader: req.headers['authorization'] ?? null,
      queryFoo: req.query.foo ?? null,
      body: req.body,
    });
  });
  const remoteServer = http.createServer(remoteApp);
  const remotePort = await listenServer(remoteServer);

  // Mock Hub server
  const service = createNodesService({ nodesFilePath: nodesFile, serverPort: 3001 });
  const onlineNode = await service.createNode({
    name: 'RemoteOnline',
    url: `http://127.0.0.1:${remotePort}`,
    token: remoteToken,
    insecureTls: true,
  });
  const offlineNode = await service.createNode({
    name: 'RemoteOffline',
    url: 'http://127.0.0.1:1',
    token: remoteToken,
    insecureTls: true,
  });

  const hubApp = express();
  hubApp.use('/api/nodes/:nodeId/proxy', createNodeHttpProxyRouter(service, { timeoutMs: 1500 }));
  hubApp.use('/api/nodes', express.json(), createNodesRouter(service));
  const hubServer = http.createServer(hubApp);
  const hubPort = await listenServer(hubServer);

  try {
    // 1. Live HTTP proxy POST with query + JSON body
    const proxied = await fetch(
      `http://127.0.0.1:${hubPort}/api/nodes/${onlineNode.id}/proxy/api/tasks/demo/dispatch?foo=bar`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer browser-jwt-must-not-leak',
        },
        body: JSON.stringify({ provider: 'agy', prompt: 'hello remote' }),
      },
    );
    assert.equal(proxied.status, 201);
    assert.equal(proxied.headers.get('x-auth-error'), null);
    const proxiedJson = (await proxied.json()) as {
      receivedNodeToken: string;
      receivedAuthHeader: string | null;
      queryFoo: string;
      body: { provider: string; prompt: string };
    };
    assert.equal(proxiedJson.receivedNodeToken, remoteToken);
    assert.equal(proxiedJson.receivedAuthHeader, null);
    assert.equal(proxiedJson.queryFoo, 'bar');
    assert.deepEqual(proxiedJson.body, { provider: 'agy', prompt: 'hello remote' });

    // 2. Connectivity test endpoint
    const testRes = await fetch(`http://127.0.0.1:${hubPort}/api/nodes/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `http://127.0.0.1:${remotePort}`, token: remoteToken }),
    });
    assert.equal(testRes.status, 200);
    const testJson = (await testRes.json()) as { ok: boolean };
    assert.equal(testJson.ok, true);

    // 3. Offline node returns structured 502 JSON
    const offlineRes = await fetch(`http://127.0.0.1:${hubPort}/api/nodes/${offlineNode.id}/proxy/api/tasks`);
    assert.equal(offlineRes.status, 502);
    const offlineJson = (await offlineRes.json()) as { success: boolean; error: { code: string } };
    assert.equal(offlineJson.success, false);
    assert.equal(offlineJson.error.code, 'NODE_UNREACHABLE');
  } finally {
    await closeServer(hubServer);
    await closeServer(remoteServer);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WebSocket /ws/nodes/:nodeId/shell transparently relays frames with X-Node-Token', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-nodes-ws-proxy-'));
  const nodesFile = path.join(tmpDir, 'nodes.json');
  const remoteToken = 'ws-remote-token-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  // Mock remote Node WebSocket /shell server
  const remoteServer = http.createServer();
  const remoteWss = new WebSocketServer({ server: remoteServer, path: '/shell' });
  let capturedHeaderToken = '';
  remoteWss.on('connection', (ws, req) => {
    capturedHeaderToken = String(req.headers['x-node-token'] ?? '');
    ws.on('message', (data) => {
      const text = data.toString('utf8');
      ws.send(JSON.stringify({ type: 'output', echo: text }));
    });
  });
  const remotePort = await listenServer(remoteServer);

  // Mock Hub WebSocket server
  const service = createNodesService({ nodesFilePath: nodesFile, serverPort: 3001 });
  const node = await service.createNode({
    name: 'RemoteWS',
    url: `http://127.0.0.1:${remotePort}`,
    token: remoteToken,
    insecureTls: true,
  });

  const hubServer = http.createServer();
  const hubWss = new WebSocketServer({ server: hubServer });
  hubWss.on('connection', (clientWs, req) => {
    const parsed = new URL(req.url ?? '/', 'http://localhost');
    const match = /^\/ws\/nodes\/([^/]+)\/shell$/.exec(parsed.pathname);
    if (!match) {
      clientWs.close(1008);
      return;
    }
    handleNodeShellProxyConnection(clientWs, decodeURIComponent(match[1]), parsed.search, service);
  });
  const hubPort = await listenServer(hubServer);

  try {
    const clientWs = new WebSocket(`ws://127.0.0.1:${hubPort}/ws/nodes/${node.id}/shell?token=browser-jwt`);
    const received = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS relay timeout')), 5000);
      clientWs.on('open', () => {
        // Send immediately on open to verify early-frame buffering before upstream handshake finishes.
        clientWs.send(JSON.stringify({ type: 'init', projectPath: 'D:/workbench' }));
      });
      clientWs.on('message', (data) => {
        clearTimeout(timer);
        resolve(data.toString('utf8'));
      });
      clientWs.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const parsed = JSON.parse(received) as { type: string; echo: string };
    assert.equal(parsed.type, 'output');
    assert.ok(parsed.echo.includes('D:/workbench'));
    assert.equal(capturedHeaderToken, remoteToken);
    clientWs.close();
  } finally {
    hubWss.close();
    remoteWss.close();
    await closeServer(hubServer);
    await closeServer(remoteServer);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('nodes proxy & service block SSRF target overrides, cloud metadata URLs, cross-origin token reuse, and default insecureTls to false while preserving legacy stored flags', async () => {
  // 1. buildProxyTargetUrl allows only /api(/...) and /health on the exact node origin
  assert.equal(
    buildProxyTargetUrl('https://192.0.2.10:3443', '/api/tasks?limit=5').href,
    'https://192.0.2.10:3443/api/tasks?limit=5',
  );
  assert.equal(
    buildProxyTargetUrl('https://192.0.2.10:3443', '/health').href,
    'https://192.0.2.10:3443/health',
  );
  // Windows paths in query string (percent-encoded %5C or raw \) are allowed while path-part stays strict
  const winEncodedTarget = buildProxyTargetUrl(
    'https://192.0.2.10:3443',
    '/api/git/status?project=wb-win&path=D%3A%5Cworkbench%5Cmaas-workflow',
  );
  assert.equal(winEncodedTarget.pathname, '/api/git/status');
  assert.equal(winEncodedTarget.searchParams.get('project'), 'wb-win');
  assert.equal(winEncodedTarget.searchParams.get('path'), 'D:\\workbench\\maas-workflow');

  const winRawTarget = buildProxyTargetUrl(
    'https://192.0.2.10:3443',
    '/api/git/status?project=wb-win&path=D:\\workbench\\maas-workflow',
  );
  assert.equal(winRawTarget.pathname, '/api/git/status');
  assert.equal(winRawTarget.searchParams.get('path'), 'D:\\workbench\\maas-workflow');

  for (const maliciousPath of [
    '//attacker.example/api/tasks',
    '//evil.com/api/git/status?path=D%3A%5Cworkbench%5Crepo',
    '/\\attacker.example/api/tasks',
    '/api/\\evil?path=D%3A%5Cworkbench%5Crepo',
    '/%5cattacker.example/api/tasks',
    '/api/%5cevil?path=D%3A%5Cworkbench%5Crepo',
    '/api/tasks/../../etc/passwd',
    '/api/tasks\r\nX-Injected: 1',
    '/api/git/status?path=D%3A%5Cworkbench\r\nX-Injected: 1',
    '/mcp/group',
    '/etc/passwd',
  ]) {
    assert.throws(() => buildProxyTargetUrl('https://192.0.2.10:3443', maliciousPath));
  }
  // Base-path escape via `..` must also be rejected
  assert.throws(() => buildProxyTargetUrl('https://192.0.2.10:3443/sub', '/api/../../api/tasks'));

  // 2. validateNodeUrl blocks cloud metadata endpoints
  for (const metadataUrl of [
    'http://169.254.169.254/latest/meta-data',
    'http://metadata.google.internal/',
    'http://[::ffff:169.254.169.254]:80',
  ]) {
    assert.throws(() => validateNodeUrl(metadataUrl), /metadata/i);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-nodes-sec-'));
  const nodesFile = path.join(tmpDir, 'nodes.json');
  const remoteToken = 'remote-secret-token-dddddddddddddddddddddddddddddddddddddddddddd';
  let upstreamHits = 0;

  const remoteApp = express();
  remoteApp.get('/api/auth/user', (req, res) => {
    upstreamHits += 1;
    res.json({ ok: true, token: req.headers['x-node-token'] ?? null });
  });
  remoteApp.get('/api/git/status', (req, res) => {
    upstreamHits += 1;
    res.json({
      branch: 'main',
      modified: ['src/app.ts'],
      receivedProject: req.query.project ?? null,
      receivedPath: req.query.path ?? null,
    });
  });
  const remoteServer = http.createServer(remoteApp);
  const remotePort = await listenServer(remoteServer);

  const probedCalls: Array<{ url: string; token: string; insecureTls: boolean }> = [];
  const service = createNodesService({
    nodesFilePath: nodesFile,
    serverPort: 3001,
    probeNode: async (target) => {
      probedCalls.push({ url: target.url, token: target.token, insecureTls: target.insecureTls });
      return { ok: true, statusCode: 200, latencyMs: 3 };
    },
  });

  const storedNode = await service.createNode({
    name: 'OriginNode',
    url: `http://127.0.0.1:${remotePort}`,
    token: remoteToken,
    insecureTls: true,
  });

  const hubApp = express();
  hubApp.use('/api/nodes/:nodeId/proxy', createNodeHttpProxyRouter(service, { timeoutMs: 1500 }));
  const hubServer = http.createServer(hubApp);
  const hubPort = await listenServer(hubServer);

  try {
    // 3. HTTP proxy rejects SSRF & non-API paths with 400 INVALID_PROXY_URL without touching upstream
    for (const badPath of ['//attacker.example/api/tasks', '/%5cevil/api/tasks', '/mcp/group']) {
      const res = await fetch(`http://127.0.0.1:${hubPort}/api/nodes/${storedNode.id}/proxy${badPath}`);
      assert.equal(res.status, 400);
      const body = (await res.json()) as { success: boolean; error: { code: string } };
      assert.equal(body.success, false);
      assert.equal(body.error.code, 'INVALID_PROXY_URL');
    }
    assert.equal(upstreamHits, 0);

    // 3b. HTTP proxy forwards /api/git/status with Windows backslash path in query string intact
    const winGitRes = await fetch(
      `http://127.0.0.1:${hubPort}/api/nodes/${storedNode.id}/proxy/api/git/status?project=wb-win&path=D%3A%5Cworkbench%5Cmaas-workflow`,
    );
    assert.equal(winGitRes.status, 200);
    const winGitBody = (await winGitRes.json()) as {
      branch: string;
      modified: string[];
      receivedProject: string;
      receivedPath: string;
    };
    assert.equal(winGitBody.branch, 'main');
    assert.deepEqual(winGitBody.modified, ['src/app.ts']);
    assert.equal(winGitBody.receivedProject, 'wb-win');
    assert.equal(winGitBody.receivedPath, 'D:\\workbench\\maas-workflow');
    assert.equal(upstreamHits, 1);

    // 4. testConnection reuses existing.token ONLY when the target URL has the exact same origin
    probedCalls.length = 0;
    await service.testConnection({
      nodeId: storedNode.id,
      url: `http://127.0.0.1:${remotePort}/`,
    });
    assert.equal(probedCalls.length, 1);
    assert.equal(probedCalls[0]?.token, remoteToken);
    assert.equal(probedCalls[0]?.insecureTls, true);

    probedCalls.length = 0;
    await assert.rejects(
      () => service.testConnection({
        nodeId: storedNode.id,
        url: 'http://10.10.24.99:3001',
      }),
      /token is required/i,
    );
    assert.equal(probedCalls.length, 0, 'must not probe or leak existing node token to a different origin');

    // Different origin with an explicit token uses ONLY the explicit token and does not inherit insecureTls: true
    await service.testConnection({
      nodeId: storedNode.id,
      url: 'http://10.10.24.99:3001',
      token: 'explicit-new-origin-token',
    });
    assert.equal(probedCalls.length, 1);
    assert.equal(probedCalls[0]?.token, 'explicit-new-origin-token');
    assert.equal(probedCalls[0]?.insecureTls, false);

    // 5. Persisted insecureTls: true survives reload from nodes.json, while new nodes default to false
    const reloaded = createNodesService({ nodesFilePath: nodesFile, serverPort: 3001 });
    assert.equal(reloaded.getStoredNodeById(storedNode.id)?.insecureTls, true);
  } finally {
    await closeServer(hubServer);
    await closeServer(remoteServer);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('nodes service prevents lost-update on concurrent listNodes/createNode/updateNode, writes atomically with 0600, preserves online status, and notifies on local rename', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-nodes-concurrent-'));
  const nodesFile = path.join(tmpDir, 'nodes.json');

  let releaseSlowProbe!: () => void;
  const slowProbeReady = new Promise<void>((resolve) => {
    releaseSlowProbe = resolve;
  });
  let slowProbeStarted!: () => void;
  const waitSlowProbeStarted = new Promise<void>((resolve) => {
    slowProbeStarted = resolve;
  });
  let probeCallCount = 0;

  const service = createNodesService({
    nodesFilePath: nodesFile,
    serverPort: 3001,
    getLocalMachineName: () => 'Dev-MacBook-Air',
    probeNode: async (target) => {
      probeCallCount += 1;
      if (target.url.includes('node-a.internal') && probeCallCount === 2) {
        // Second probe happens inside listNodes(): suspend so concurrent mutations land in between!
        slowProbeStarted();
        await slowProbeReady;
        return {
          ok: true,
          statusCode: 200,
          latencyMs: 12,
          machineName: 'NODE-A-DISCOVERED',
          platform: 'linux',
        };
      }
      return {
        ok: true,
        statusCode: 200,
        latencyMs: 4,
        machineName: target.url.includes('node-b.internal') ? 'NODE-B-HOST' : undefined,
        platform: target.url.includes('node-b.internal') ? 'win32' : undefined,
      };
    },
  });

  try {
    let changeNotifications = 0;
    const unsubscribe = service.onNodesChanged(() => {
      changeNotifications += 1;
    });

    const nodeA = await service.createNode({
      url: 'https://node-a.internal:3443',
      token: 'token-a-123456',
    });
    assert.equal(nodeA.status, 'online');

    // Renaming an online remote node preserves its live online status instead of hardcoding offline.
    const renamedA = service.updateNode(nodeA.id, { name: 'Node A Alias' });
    assert.equal(renamedA.status, 'online');

    // Start listNodes() -> suspends mid-probe for Node A.
    const listPromise = service.listNodes();
    await waitSlowProbeStarted;

    // While listNodes() is awaiting Node A's probe, concurrently create Node B and rename local node!
    const nodeB = await service.createNode({
      name: 'Node B',
      url: 'https://node-b.internal:3443',
      token: 'token-b-789012',
    });
    const notificationsBeforeLocalRename = changeNotifications;
    const updatedLocal = service.updateNode(service.getSelfId(), { name: 'Custom Local Alias' });
    assert.equal(updatedLocal.displayName, 'Custom Local Alias');
    assert.equal(changeNotifications, notificationsBeforeLocalRename + 1, 'updating local node name must emitNodesChanged');

    // Resume Node A's slow probe -> listNodes() patches Node A's remoteHostname without losing Node B or Custom Local Alias!
    releaseSlowProbe();
    const listResult = await listPromise;
    assert.equal(listResult[0]?.displayName, 'Custom Local Alias');

    const storedAfter = service.listStoredRemoteNodes();
    assert.equal(storedAfter.length, 2, 'Concurrent createNode(Node B) must not be lost by listNodes() metadata write-back');
    const storedA = storedAfter.find((n) => n.id === nodeA.id);
    const storedB = storedAfter.find((n) => n.id === nodeB.id);
    assert.equal(storedA?.remoteHostname, 'NODE-A-DISCOVERED');
    assert.equal(storedA?.platform, 'linux');
    assert.equal(storedB?.name, 'Node B');

    // Verify atomic write left no temp files and preserved 0o600 permissions on POSIX.
    const filesInDir = fs.readdirSync(tmpDir);
    assert.deepEqual(filesInDir, ['nodes.json']);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(nodesFile).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    unsubscribe();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P2P peerId persistence, bidirectional peer-handshake on pairing & boot, idempotent upsert, and one-way firewall fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-p2p-handshake-'));
  const fileA = path.join(tmpDir, 'nodes-a.json');
  const fileB = path.join(tmpDir, 'nodes-b.json');
  const tokenA = 'token-peer-a-1111111111111111111111111111111111111111111111111111';
  const tokenB = 'token-peer-b-2222222222222222222222222222222222222222222222222222';

  let portA = 0;
  let portB = 0;

  const serviceA = createNodesService({
    nodesFilePath: fileA,
    getLocalNodeToken: () => tokenA,
    getLocalMachineName: () => 'Mac-Peer-A',
    getLocalPlatform: () => 'darwin',
    getLocalLanUrls: () => (portA ? [`http://127.0.0.1:${portA}`] : []),
  });

  const serviceB = createNodesService({
    nodesFilePath: fileB,
    getLocalNodeToken: () => tokenB,
    getLocalMachineName: () => 'Win-Peer-B',
    getLocalPlatform: () => 'win32',
    getLocalLanUrls: () => (portB ? [`http://127.0.0.1:${portB}`] : []),
  });

  const makePeerApp = (service: ReturnType<typeof createNodesService>, expectedToken: string) => {
    const app = express();
    app.use(express.json());
    app.use('/api/nodes', (req, res, next) => {
      if (req.headers['x-node-token'] !== expectedToken) {
        res.status(401).json({ success: false, error: 'Unauthorized' });
        return;
      }
      next();
    }, createNodesRouter(service));
    app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      const status = (err as { statusCode?: number })?.statusCode ?? 500;
      const code = (err as { code?: string })?.code ?? 'INTERNAL_ERROR';
      res.status(status).json({ success: false, error: { code, message: err instanceof Error ? err.message : String(err) } });
    });
    return app;
  };

  const serverA = http.createServer(makePeerApp(serviceA, tokenA));
  const serverB = http.createServer(makePeerApp(serviceB, tokenB));

  try {
    portA = await listenServer(serverA);
    portB = await listenServer(serverB);

    // 1. Stable selfId is generated, persisted to nodes.json, and exposed in getSelfPairingInfo() & listNodes().
    const selfA1 = serviceA.getSelfId();
    const selfB = serviceB.getSelfId();
    assert.match(selfA1, /^node-[0-9a-f]{12}$/);
    assert.match(selfB, /^node-[0-9a-f]{12}$/);
    assert.notEqual(selfA1, selfB);

    const selfInfoA = serviceA.getSelfPairingInfo();
    assert.equal(selfInfoA.peerId, selfA1);
    assert.deepEqual(selfInfoA.urls, [`http://127.0.0.1:${portA}`]);

    const restartedServiceA = createNodesService({
      nodesFilePath: fileA,
      getLocalNodeToken: () => tokenA,
      getLocalMachineName: () => 'Mac-Peer-A',
      getLocalPlatform: () => 'darwin',
      getLocalLanUrls: () => [`http://127.0.0.1:${portA}`],
    });
    assert.equal(restartedServiceA.getSelfId(), selfA1);

    // 2. Pairing B from A uses B's authoritative peerId AND automatically registers A in B's nodes.json!
    const createdOnA = await serviceA.createNode({
      url: `http://127.0.0.1:${portB}`,
      token: tokenB,
    });
    assert.equal(createdOnA.id, selfB);
    assert.equal(createdOnA.status, 'online');
    assert.equal(createdOnA.remoteHostname, 'Win-Peer-B');
    assert.equal(createdOnA.platform, 'win32');

    // Peer B now symmetrically stores Peer A with Peer A's peerId, URL, token, and platform!
    const storedOnB = serviceB.listStoredRemoteNodes();
    assert.equal(storedOnB.length, 1);
    assert.equal(storedOnB[0]?.id, selfA1);
    assert.equal(storedOnB[0]?.peerId, selfA1);
    assert.equal(storedOnB[0]?.url, `http://127.0.0.1:${portA}`);
    assert.equal(storedOnB[0]?.token, tokenA);
    assert.equal(storedOnB[0]?.remoteHostname, 'Mac-Peer-A');
    assert.equal(storedOnB[0]?.platform, 'darwin');

    // 3. Re-pairing the same URL/peerId on A is idempotent (no duplicate entries).
    const upsertedOnA = await serviceA.createNode({
      name: '主力 Win',
      url: `http://127.0.0.1:${portB}`,
      token: tokenB,
    });
    assert.equal(upsertedOnA.id, selfB);
    assert.equal(upsertedOnA.displayName, '主力 Win');
    assert.equal(serviceA.listStoredRemoteNodes().length, 1);

    // 4. Self-handshake is strictly rejected with 400.
    const selfHandshakeRes = await fetch(`http://127.0.0.1:${portB}/api/nodes/peer-handshake`, {
      method: 'POST',
      headers: {
        'X-Node-Token': tokenB,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        peerId: selfB,
        urls: [`http://127.0.0.1:${portB}`],
        token: tokenB,
      }),
    });
    assert.equal(selfHandshakeRes.status, 400);

    // 5. One-way firewall handshake (unreachable URLs) still records the first valid URL with offline status.
    const firewallRes = await fetch(`http://127.0.0.1:${portB}/api/nodes/peer-handshake`, {
      method: 'POST',
      headers: {
        'X-Node-Token': tokenB,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        peerId: 'node-firewalled01',
        remoteHostname: 'Behind-NAT-Linux',
        platform: 'linux',
        urls: ['http://127.0.0.1:1'],
        token: 'firewalled-secret-token',
      }),
    });
    assert.equal(firewallRes.status, 200);
    const firewallBody = (await firewallRes.json()) as { ok: boolean; node: { id: string; status: string }; self: { peerId: string } };
    assert.equal(firewallBody.ok, true);
    assert.equal(firewallBody.node.id, 'node-firewalled01');
    assert.equal(firewallBody.node.status, 'offline');
    assert.equal(firewallBody.self.peerId, selfB);

    // 6. Boot sync automatically backfills a peer that had its side deleted (legacy one-way pairing upgrade).
    serviceB.deleteNode(selfA1);
    assert.equal(serviceB.getStoredNodeById(selfA1), null);
    await serviceA.syncPairedPeersOnBoot();
    assert.equal(serviceB.getStoredNodeById(selfA1)?.url, `http://127.0.0.1:${portA}`);
  } finally {
    await closeServer(serverA);
    await closeServer(serverB);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('LAN discovery never broadcasts secrets, exposes unpaired peers with TTL expiry, and chases DHCP IP changes for paired offline peers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-lan-discovery-'));
  const nodesFile = path.join(tmpDir, 'nodes.json');
  const remoteToken = 'remote-dhcp-secret-3333333333333333333333333333333333333333333333';
  const remotePeerId = 'node-dhcp00112233';

  // Verify collectLocalLanUrls orders private RFC1918 LAN IPs before CGNAT/public and excludes loopback/link-local.
  const collectedUrls = collectLocalLanUrls({
    protocol: 'http',
    port: 3001,
    publicUrl: '',
    networkInterfaces: () => ({
      lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
      en0: [{ address: '192.168.1.42', netmask: '255.255.255.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: '192.168.1.42/24' }],
      utun0: [{ address: '100.88.1.5', netmask: '255.192.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '100.88.1.5/10' }],
      apipa: [{ address: '169.254.10.2', netmask: '255.255.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '169.254.10.2/16' }],
    }),
  });
  assert.deepEqual(collectedUrls, ['http://192.168.1.42:3001', 'http://100.88.1.5:3001']);

  const remoteApp = express();
  remoteApp.use(express.json());
  remoteApp.get('/api/nodes/self', (req, res) => {
    if (req.headers['x-node-token'] !== remoteToken) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    res.json({
      success: true,
      id: 'local',
      peerId: remotePeerId,
      machineName: 'XiaoXin-Linux',
      hostname: 'xiaoxin',
      platform: 'linux',
      port: 3001,
      urls: [],
      nodeToken: remoteToken,
    });
  });
  remoteApp.post('/api/nodes/peer-handshake', (_req, res) => {
    res.json({ ok: true });
  });
  const remoteServer = http.createServer(remoteApp);

  try {
    const newRemotePort = await listenServer(remoteServer);
    const newRemoteUrl = `http://127.0.0.1:${newRemotePort}`;

    let nowMs = 1_000_000;
    const service = createNodesService({
      nodesFilePath: nodesFile,
      selfId: 'node-macself112233',
      getLocalNodeToken: () => 'super-secret-local-token-never-broadcast',
      getLocalMachineName: () => 'Dev-MacBook',
      getLocalPlatform: () => 'darwin',
      getLocalLanUrls: () => ['http://192.168.1.42:3001'],
    });
    const discovery = createLanDiscoveryService({
      nodesService: service,
      peerTtlMs: 20_000,
      now: () => nowMs,
    });

    // 1. Self beacon contains only non-sensitive metadata (NEVER token/nodeToken).
    const selfBeacon = discovery.buildSelfBeacon();
    assert.equal(selfBeacon.service, 'friday-peer');
    assert.equal(selfBeacon.version, 1);
    assert.equal(selfBeacon.peerId, 'node-macself112233');
    assert.equal('token' in selfBeacon, false);
    assert.equal('nodeToken' in selfBeacon, false);
    assert.equal(JSON.stringify(selfBeacon).includes('super-secret-local-token'), false);

    // Self beacons are ignored on receive.
    assert.equal(await discovery.handleBeaconMessage(JSON.stringify(selfBeacon)), null);
    assert.equal(parseDiscoveryBeacon('not-json'), null);

    // 2. Unpaired LAN peer appears in GET /api/nodes/discovered and expires cleanly after TTL.
    await discovery.handleBeaconMessage(
      JSON.stringify({
        service: 'friday-peer',
        version: 1,
        peerId: 'node-unpaired998877',
        machineName: 'Office-Win-PC',
        platform: 'win32',
        urls: ['http://192.168.1.99:3001'],
        port: 3001,
        protocol: 'http',
      }),
    );

    const localApp = express();
    localApp.use('/api/nodes', createNodesRouter(service, { discovery }));
    const localServer = http.createServer(localApp);
    const localPort = await listenServer(localServer);
    try {
      const discRes = await fetch(`http://127.0.0.1:${localPort}/api/nodes/discovered`);
      assert.equal(discRes.status, 200);
      const discJson = (await discRes.json()) as {
        success: boolean;
        peers: Array<{ peerId: string; machineName: string; url: string }>;
      };
      assert.equal(discJson.success, true);
      assert.equal(discJson.peers.length, 1);
      assert.equal(discJson.peers[0]?.peerId, 'node-unpaired998877');
      assert.equal(discJson.peers[0]?.machineName, 'Office-Win-PC');
      assert.equal(discJson.peers[0]?.url, 'http://192.168.1.99:3001');

      // Advance time beyond 20s TTL -> expired peer disappears.
      nowMs += 25_000;
      assert.equal(discovery.getDiscoveredUnpairedPeers().length, 0);
    } finally {
      await closeServer(localServer);
    }

    // 3. DHCP IP-chase: paired peer stored with dead old URL auto-updates when LAN beacon advertises its new live URL!
    fs.writeFileSync(
      nodesFile,
      JSON.stringify({
        selfId: 'node-macself112233',
        nodes: [
          {
            id: remotePeerId,
            peerId: remotePeerId,
            remoteHostname: 'XiaoXin-Linux',
            platform: 'linux',
            url: 'http://127.0.0.1:1',
            token: remoteToken,
            insecureTls: false,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      }),
      'utf8',
    );

    // Mark as offline via listNodes probe.
    const beforeList = await service.listNodes();
    assert.equal(beforeList.find((n) => n.id === remotePeerId)?.status, 'offline');

    // Receive UDP beacon advertising the peer's new DHCP URL -> auto-probes with stored token and updates nodes.json!
    await discovery.handleBeaconMessage(
      JSON.stringify({
        service: 'friday-peer',
        version: 1,
        peerId: remotePeerId,
        machineName: 'XiaoXin-Linux',
        platform: 'linux',
        urls: [newRemoteUrl],
        port: newRemotePort,
        protocol: 'http',
      }),
    );

    const storedAfterChase = service.getStoredNodeById(remotePeerId);
    assert.equal(storedAfterChase?.url, newRemoteUrl);
    assert.equal(service.getLastKnownStatus(remotePeerId), 'online');
    // Paired peers are NEVER duplicated into the unpaired discovered list.
    assert.equal(discovery.getDiscoveredUnpairedPeers().some((p) => p.peerId === remotePeerId), false);
  } finally {
    await closeServer(remoteServer);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.9.0 nodes parity: markNodeStatus emits transitions, handlePeerHandshake preserves working URL on probe failure, listNodes emits onNodesChanged on metadata patch, and UDP chases IP even when stale online', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-nodes-v290-'));
  const nodesFile = path.join(tmpDir, 'nodes.json');
  const peerToken = 'v290-peer-secret-token-123456789012345678901234567890';
  const peerId = 'node-v290peer01';

  const remoteApp = express();
  remoteApp.use(express.json());
  remoteApp.get('/api/nodes/self', (req, res) => {
    if (req.headers['x-node-token'] !== peerToken) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    res.json({
      success: true,
      id: 'local',
      peerId,
      machineName: 'Win-Workstation-V290',
      hostname: 'win-v290',
      platform: 'win32',
      port: 3001,
      urls: [],
      nodeToken: peerToken,
    });
  });
  remoteApp.post('/api/nodes/peer-handshake', (_req, res) => {
    res.json({ ok: true });
  });
  const remoteServer = http.createServer(remoteApp);
  const newRemoteServer = http.createServer(remoteApp);

  try {
    const port1 = await listenServer(remoteServer);
    const port2 = await listenServer(newRemoteServer);
    const url1 = `http://127.0.0.1:${port1}`;
    const url2 = `http://127.0.0.1:${port2}`;

    // Pre-seed legacy stored node missing peerId/platform/remoteHostname.
    fs.writeFileSync(
      nodesFile,
      JSON.stringify({
        selfId: 'node-macselfv290',
        nodes: [
          {
            id: 'node-legacy-win',
            url: url1,
            token: peerToken,
            insecureTls: false,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      }),
      'utf8',
    );

    const statusEvents: Array<{ nodeId: string; status: 'online' | 'offline' }> = [];
    let nodesChangedCount = 0;
    let nowMs = 5_000_000;

    const service = createNodesService({
      nodesFilePath: nodesFile,
      selfId: 'node-macselfv290',
      getLocalNodeToken: () => 'local-tok-v290',
      getLocalMachineName: () => 'Mac-V290',
      getLocalPlatform: () => 'darwin',
      getLocalLanUrls: () => ['http://192.168.1.50:3001'],
    });
    service.onNodeStatusChanged((ev) => statusEvents.push({ nodeId: ev.nodeId, status: ev.status }));
    service.onNodesChanged(() => {
      nodesChangedCount += 1;
    });

    // 1. listNodes backfills peerId/platform/remoteHostname (unifying id === peerId) and emits onNodesChanged + onNodeStatusChanged('online').
    const listed = await service.listNodes();
    assert.equal(listed.find((n) => n.id === peerId)?.status, 'online');
    assert.equal(nodesChangedCount, 1);
    assert.equal(service.getStoredNodeById(peerId)?.peerId, peerId);
    assert.deepEqual(statusEvents.at(-1), { nodeId: peerId, status: 'online' });

    // 2. markNodeStatus resolves by peerId and emits only on actual status transitions.
    assert.equal(service.markNodeStatus(peerId, 'online'), false);
    assert.equal(service.markNodeStatus(peerId, 'offline'), true);
    assert.deepEqual(statusEvents.at(-1), { nodeId: peerId, status: 'offline' });
    assert.equal(service.markNodeStatus(peerId, 'online'), true);
    assert.deepEqual(statusEvents.at(-1), { nodeId: peerId, status: 'online' });

    // 3. handlePeerHandshake with unreachable URLs must NOT overwrite existing working url1!
    const failedHandshake = await service.handlePeerHandshake({
      peerId,
      urls: ['http://127.0.0.1:1'],
      token: peerToken,
      remoteHostname: 'Win-Workstation-V290',
      platform: 'win32',
    });
    assert.equal(failedHandshake.ok, true);
    assert.equal(service.getStoredNodeById(peerId)?.url, url1);

    // 4. UDP IP chasing: even when currentStatus is stale `'online'`, a beacon whose URLs do NOT
    //    include stored url1 still chases and switches to url2!
    service.markNodeStatus(peerId, 'online');
    assert.equal(service.getLastKnownStatus(peerId), 'online');
    const discovery = createLanDiscoveryService({
      nodesService: service,
      now: () => nowMs,
    });
    await discovery.handleBeaconMessage(
      JSON.stringify({
        service: 'friday-peer',
        version: 1,
        peerId,
        machineName: 'Win-Workstation-V290',
        platform: 'win32',
        urls: [url2],
        port: port2,
        protocol: 'http',
      }),
    );
    assert.equal(service.getStoredNodeById(peerId)?.url, url2);
    nowMs += 1_000;
  } finally {
    await closeServer(remoteServer);
    await closeServer(newRemoteServer);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('anti-false-offline: client aborts and active /ws/group-sync connections prevent transient HTTP/WS failures from marking peer offline, while genuine offline still marks offline', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-anti-false-offline-'));
  const nodesFile = path.join(tmpDir, 'nodes.json');
  const peerId = 'node-win-live-guard';
  const deadPeerId = 'node-win-dead-port';

  // Slow upstream HTTP server whose `/api/slow` never responds immediately so we can test
  // both client abort and upstream proxy timeout deterministically.
  const hangingResponses: http.ServerResponse[] = [];
  const hangingUpgradeSockets: import('node:stream').Duplex[] = [];
  const slowUpstream = http.createServer((req, res) => {
    if (req.url === '/api/slow') {
      hangingResponses.push(res);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  // Hold WS upgrade handshakes open so shell proxy client-close deterministically hits
  // `clientWs.close -> safeClose(upstreamWs) -> upstreamWs.on('error')` while CONNECTING.
  slowUpstream.on('upgrade', (_req, socket) => {
    hangingUpgradeSockets.push(socket);
  });
  // Separate server closed immediately to get a guaranteed refused port for connection-error tests.
  const tempClosedServer = http.createServer();
  const refusedPort = await listenServer(tempClosedServer);
  await closeServer(tempClosedServer);

  const slowPort = await listenServer(slowUpstream);

  const liveSyncPeers = new Set<string>([peerId, deadPeerId]);
  let probeOk = false;

  fs.writeFileSync(
    nodesFile,
    JSON.stringify(
      {
        selfId: 'node-mac-hub-guard',
        nodes: [
          {
            id: peerId,
            peerId,
            name: 'Win-Slow',
            url: `http://127.0.0.1:${slowPort}`,
            token: 'tok-slow',
            insecureTls: false,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          {
            id: deadPeerId,
            peerId: deadPeerId,
            name: 'Win-Refused',
            url: `http://127.0.0.1:${refusedPort}`,
            token: 'tok-dead',
            insecureTls: false,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  const service = createNodesService({
    nodesFilePath: nodesFile,
    selfId: 'node-mac-hub-guard',
    probeNode: async () => ({
      ok: probeOk,
      latencyMs: 5,
      ...(probeOk ? { peerId } : { error: 'ETIMEDOUT' }),
    }),
  });
  service.setLiveSyncConnectionChecker((pid) => liveSyncPeers.has(pid));

  const statusEvents: Array<{ nodeId: string; status: 'online' | 'offline' }> = [];
  service.onNodeStatusChanged((ev) => statusEvents.push({ nodeId: ev.nodeId, status: ev.status }));

  // Mount proxy router + shell WS proxy on an ephemeral local Hub server.
  const hubApp = express();
  hubApp.use('/api/nodes/:nodeId/proxy', createNodeHttpProxyRouter(service, { timeoutMs: 120 }));
  const hubServer = http.createServer(hubApp);
  const hubWss = new WebSocketServer({ server: hubServer });
  hubWss.on('connection', (ws, req) => {
    const parsed = new URL(req.url ?? '/', 'http://localhost');
    const match = /^\/ws\/nodes\/([^/]+)\/shell$/.exec(parsed.pathname);
    if (match) {
      handleNodeShellProxyConnection(ws, decodeURIComponent(match[1]), parsed.search, service);
    } else {
      ws.close();
    }
  });
  const hubPort = await listenServer(hubServer);

  try {
    // Seed both peers online.
    service.markNodeStatus(peerId, 'online');
    service.markNodeStatus(deadPeerId, 'online');
    statusEvents.length = 0;

    // 1. Active `/ws/group-sync` keeps node online when HTTP probe fails in listNodes / syncPairedPeersOnBoot / testConnection.
    probeOk = false;
    assert.equal(service.hasLiveSyncConnection(peerId), true);
    const listedWhileLive = await service.listNodes();
    assert.equal(listedWhileLive.find((n) => n.id === peerId)?.status, 'online');
    assert.equal(service.getLastKnownStatus(peerId), 'online');
    assert.equal(statusEvents.filter((e) => e.status === 'offline').length, 0);

    await service.syncPairedPeersOnBoot();
    assert.equal(service.getLastKnownStatus(peerId), 'online');

    const testRes = await service.testConnection({ url: `http://127.0.0.1:${slowPort}`, nodeId: peerId });
    assert.equal(testRes.ok, false);
    assert.equal(service.getLastKnownStatus(peerId), 'online');
    assert.equal(statusEvents.filter((e) => e.status === 'offline').length, 0);

    // 2. Active `/ws/group-sync` prevents HTTP proxy timeout & connection error from marking peer offline.
    const timeoutRes = await fetch(`http://127.0.0.1:${hubPort}/api/nodes/${peerId}/proxy/api/slow`);
    assert.equal(timeoutRes.status, 502);
    assert.equal(service.getLastKnownStatus(peerId), 'online');

    const errRes = await fetch(`http://127.0.0.1:${hubPort}/api/nodes/${deadPeerId}/proxy/api/ping`);
    assert.equal(errRes.status, 502);
    assert.equal(service.getLastKnownStatus(deadPeerId), 'online');

    // Active `/ws/group-sync` prevents shell WS proxy upstream error from marking peer offline.
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hubPort}/ws/nodes/${deadPeerId}/shell`);
      ws.once('close', () => resolve());
      ws.once('error', () => resolve());
    });
    assert.equal(service.getLastKnownStatus(deadPeerId), 'online');
    assert.equal(statusEvents.filter((e) => e.status === 'offline').length, 0);

    // 3. Even WITHOUT a live `/ws/group-sync` connection, browser/client abort MUST NOT mark peer offline!
    liveSyncPeers.clear();
    assert.equal(service.hasLiveSyncConnection(peerId), false);
    service.markNodeStatus(peerId, 'online');
    statusEvents.length = 0;

    // 3a. HTTP proxy client abort mid-flight.
    const ac = new AbortController();
    const abortReq = fetch(`http://127.0.0.1:${hubPort}/api/nodes/${peerId}/proxy/api/slow`, {
      signal: ac.signal,
    }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 30));
    ac.abort();
    await abortReq;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(service.getLastKnownStatus(peerId), 'online');
    assert.equal(statusEvents.filter((e) => e.nodeId === peerId && e.status === 'offline').length, 0);

    // 3b. Shell WS proxy client closes while upstream WS is still CONNECTING (triggers upstreamWs.on('error')).
    service.markNodeStatus(peerId, 'online');
    statusEvents.length = 0;
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hubPort}/ws/nodes/${peerId}/shell`);
      ws.once('open', () => {
        ws.close(1000, 'browser closed tab');
      });
      ws.once('close', () => resolve());
      ws.once('error', () => resolve());
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(service.getLastKnownStatus(peerId), 'online');
    assert.equal(statusEvents.filter((e) => e.nodeId === peerId && e.status === 'offline').length, 0);

    // 4. Genuine offline (NO live `/ws/group-sync`, NOT client-aborted):
    // 4a. listNodes probe failure marks offline.
    const listedWhenDead = await service.listNodes();
    assert.equal(listedWhenDead.find((n) => n.id === peerId)?.status, 'offline');
    assert.equal(service.getLastKnownStatus(peerId), 'offline');

    // 4b. HTTP proxy timeout without live sync marks offline.
    service.markNodeStatus(peerId, 'online');
    const realTimeoutRes = await fetch(`http://127.0.0.1:${hubPort}/api/nodes/${peerId}/proxy/api/slow`);
    assert.equal(realTimeoutRes.status, 502);
    assert.equal(service.getLastKnownStatus(peerId), 'offline');

    // 4c. Shell WS proxy upstream error without live sync & without client close marks offline.
    service.markNodeStatus(deadPeerId, 'online');
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hubPort}/ws/nodes/${deadPeerId}/shell`);
      ws.once('close', () => resolve());
      ws.once('error', () => resolve());
    });
    assert.equal(service.getLastKnownStatus(deadPeerId), 'offline');
  } finally {
    for (const s of hangingUpgradeSockets) {
      try {
        s.destroy();
      } catch {
        // Ignore cleanup errors.
      }
    }
    for (const r of hangingResponses) {
      try {
        r.destroy();
      } catch {
        // Ignore cleanup errors.
      }
    }
    for (const client of hubWss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => hubWss.close(() => resolve()));
    await closeServer(hubServer);
    await closeServer(slowUpstream);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
