import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';
import { WebSocketServer } from 'ws';

import {
  createGroupChatRepository,
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  SYNC_V3_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import {
  createGroupChatService,
  createGroupChatSyncManager,
} from '@/modules/group-chat/index.js';
import type { StoredRemoteNode } from '@/modules/nodes/index.js';
import {
  createSyncBlobStore,
  createSyncRepository,
  createSyncRouter,
  createSyncService,
  MAX_SYNC_BLOB_BYTES,
} from '@/modules/sync/index.js';

function createTestDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
  db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
  db.exec(SYNC_V3_TABLES_SCHEMA_SQL);
  return db;
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeSamplePng(label: string): { buffer: Buffer; sha256: string } {
  const buffer = Buffer.from(`\x89PNG\r\n\x1a\nV343-PROACTIVE-PUSH-${label}-${crypto.randomBytes(16).toString('hex')}`, 'binary');
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  return { buffer, sha256 };
}

test('v3.4.3 Track A: PUT /api/sync/blobs/:sha256 enforces node-token auth, SHA-256 integrity, 20MB cap, idempotency, and self-heals empty shells', async (t) => {
  const tmpDir = makeTempDir('friday-v343-put-');
  const db = createTestDb();
  t.after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const sharedToken = 'node-token-v343-secret';
  const repository = createSyncRepository(() => db);
  const blobStore = createSyncBlobStore({
    repository,
    blobsDir: path.join(tmpDir, 'blobs'),
    getSelfPeerId: () => 'node-xiaoxin',
  });
  const syncService = createSyncService({
    getSelfPeerId: () => 'node-xiaoxin',
    repository,
    blobStore,
  });

  let deltaCount = 0;
  let blobReadyCount = 0;
  syncService.onSyncDelta((delta) => {
    if (delta.domains.includes('blob')) deltaCount += 1;
  });
  blobStore.onBlobReady(() => {
    blobReadyCount += 1;
  });

  const app = express();
  app.use('/api/sync', (req, res, next) => {
    const provided = req.header('x-node-token') ?? '';
    if (provided !== sharedToken) {
      res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Invalid node token' } });
      return;
    }
    next();
  }, createSyncRouter(syncService));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    blobStore.stop();
    server.close();
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const { buffer: pngBytes, sha256 } = makeSamplePng('put-validation');

  // Seed a corrupt empty-shell row (`status='ready', size_bytes=0, local_path=''`) like the live XiaoXin incident.
  repository.upsertBlob({
    sha256,
    localPath: '',
    mimeType: 'image/png',
    sizeBytes: 0,
    status: 'ready',
  });
  assert.equal(repository.listMissingBlobs(20).some((b) => b.sha256 === sha256), true);

  // 1. Missing token -> 401
  const unauthRes = await fetch(`${baseUrl}/api/sync/blobs/${sha256}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'image/png' },
    body: new Uint8Array(pngBytes),
  });
  assert.equal(unauthRes.status, 401);

  // 2. Invalid SHA-256 -> 400
  const badHashRes = await fetch(`${baseUrl}/api/sync/blobs/not-a-sha256`, {
    method: 'PUT',
    headers: { 'X-Node-Token': sharedToken, 'Content-Type': 'image/png' },
    body: new Uint8Array(pngBytes),
  });
  assert.equal(badHashRes.status, 400);

  // 3. Empty body -> 400
  const emptyRes = await fetch(`${baseUrl}/api/sync/blobs/${sha256}`, {
    method: 'PUT',
    headers: { 'X-Node-Token': sharedToken, 'Content-Type': 'image/png' },
    body: new Uint8Array(0),
  });
  assert.equal(emptyRes.status, 400);

  // 4. Digest mismatch -> 400
  const wrongRes = await fetch(`${baseUrl}/api/sync/blobs/${sha256}`, {
    method: 'PUT',
    headers: { 'X-Node-Token': sharedToken, 'Content-Type': 'image/png' },
    body: new Uint8Array(Buffer.from('corrupted-payload')),
  });
  assert.equal(wrongRes.status, 400);

  // 5. Declared Content-Length > 20 MB -> 413
  const oversizeStatus = await new Promise<number>((resolve, reject) => {
    const req = http.request(
      `${baseUrl}/api/sync/blobs/${sha256}`,
      {
        method: 'PUT',
        headers: {
          'X-Node-Token': sharedToken,
          'Content-Type': 'image/png',
          'Content-Length': String(MAX_SYNC_BLOB_BYTES + 1024),
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(oversizeStatus, 413);

  // 6. Valid PUT self-heals the empty shell -> 201 and emits exactly one sync_delta + one onBlobReady
  const firstPut = await fetch(`${baseUrl}/api/sync/blobs/${sha256}`, {
    method: 'PUT',
    headers: { 'X-Node-Token': sharedToken, 'Content-Type': 'image/png' },
    body: new Uint8Array(pngBytes),
  });
  assert.equal(firstPut.status, 201);
  const firstJson = (await firstPut.json()) as { ok: boolean; alreadyReady: boolean; sizeBytes: number };
  assert.equal(firstJson.ok, true);
  assert.equal(firstJson.alreadyReady, false);
  assert.equal(firstJson.sizeBytes, pngBytes.length);
  assert.equal(deltaCount, 1);
  assert.equal(blobReadyCount, 1);

  const healed = blobStore.getReadyBlob(sha256);
  assert.ok(healed);
  assert.equal(healed.sizeBytes, pngBytes.length);
  assert.deepEqual(fs.readFileSync(healed.localPath), pngBytes);

  // 7. Duplicate PUT is idempotent -> 200 { alreadyReady: true } with zero duplicate events
  const dupPut = await fetch(`${baseUrl}/api/sync/blobs/${sha256}`, {
    method: 'PUT',
    headers: { 'X-Node-Token': sharedToken, 'Content-Type': 'image/png' },
    body: new Uint8Array(pngBytes),
  });
  assert.equal(dupPut.status, 200);
  const dupJson = (await dupPut.json()) as { ok: boolean; alreadyReady: boolean };
  assert.equal(dupJson.ok, true);
  assert.equal(dupJson.alreadyReady, true);
  assert.equal(deltaCount, 1);
  assert.equal(blobReadyCount, 1);

  // 8. GET serves exact bytes
  const getRes = await fetch(`${baseUrl}/api/sync/blobs/${sha256}`, {
    headers: { 'X-Node-Token': sharedToken },
  });
  assert.equal(getRes.status, 200);
  assert.deepEqual(Buffer.from(await getRes.arrayBuffer()), pngBytes);
});

test('v3.4.3 Track A: 2-node unidirectional outbound (Mac -> XiaoXin) proactively pushes live images, heals empty shells via WS blob_request, pushes catch-up batches, and falls back to WS blob_push', async (t) => {
  const tmpDir = makeTempDir('friday-v343-2node-');
  const dbMac = createTestDb();
  const dbXiaoXin = createTestDb();
  t.after(() => {
    dbMac.close();
    dbXiaoXin.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const sharedToken = 'token-mac-to-xiaoxin-v343';
  const macPeerId = 'node-mac-outbound-only';
  const xiaoXinPeerId = 'node-xiaoxin-hub';

  // --- Setup Node B (XiaoXin): reachable HTTP + WS server, CANNOT reverse-connect to Mac (port 1 = ECONNREFUSED) ---
  const repoB = createSyncRepository(() => dbXiaoXin);
  const blobStoreB = createSyncBlobStore({
    repository: repoB,
    blobsDir: path.join(tmpDir, 'blobs-xiaoxin'),
    getSelfPeerId: () => xiaoXinPeerId,
  });
  const syncServiceB = createSyncService({
    getSelfPeerId: () => xiaoXinPeerId,
    repository: repoB,
    blobStore: blobStoreB,
    getOnlinePeers: () => [
      // Intentionally unreachable reverse HTTP URL simulating Mac bound to 127.0.0.1!
      { peerId: macPeerId, url: 'http://127.0.0.1:1', token: sharedToken, insecureTls: false },
    ],
  });
  const groupRepoB = createGroupChatRepository(() => dbXiaoXin);
  const groupServiceB = createGroupChatService({
    repository: groupRepoB,
    syncService: syncServiceB,
    getNodeId: () => xiaoXinPeerId,
    getNodeName: () => 'XiaoXin',
  });

  // Capture all `/ws/group` browser frames emitted on XiaoXin
  const browserFramesB: Array<Record<string, unknown>> = [];
  groupServiceB.handleWebSocketConnection({
    readyState: 1,
    send: (raw: string) => {
      try {
        browserFramesB.push(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        // Ignore non-JSON frames
      }
    },
    on: () => undefined,
  } as unknown as Parameters<typeof groupServiceB.handleWebSocketConnection>[0]);

  const nowIso = new Date().toISOString();
  const xiaoXinStoredNodes: StoredRemoteNode[] = [
    {
      id: macPeerId,
      peerId: macPeerId,
      name: 'MacBook',
      url: 'http://127.0.0.1:1', // Unreachable! Reverse GET/PUT from XiaoXin -> Mac will ECONNREFUSED.
      token: sharedToken,
      insecureTls: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];

  const syncManagerB = createGroupChatSyncManager({
    groupChatService: groupServiceB,
    syncService: syncServiceB,
    nodesService: {
      getSelfId: () => xiaoXinPeerId,
      listStoredRemoteNodes: () => xiaoXinStoredNodes,
      onNodesChanged: () => () => undefined,
      getSelfDisplayName: () => 'XiaoXin',
      getLocalPlatform: () => 'linux',
      markNodeStatus: () => false,
      isPeerOnline: () => true,
      isPeerReachable: () => true,
    },
  });

  let putRequestsOnB = 0;
  const appB = express();
  appB.use(
    '/api/sync',
    (req, res, next) => {
      if ((req.header('x-node-token') ?? '') !== sharedToken) {
        res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Invalid token' } });
        return;
      }
      if (req.method === 'PUT' && req.path.startsWith('/blobs/')) {
        putRequestsOnB += 1;
      }
      next();
    },
    createSyncRouter(syncServiceB),
  );
  const serverB = http.createServer(appB);
  const wssB = new WebSocketServer({ noServer: true });
  serverB.on('upgrade', (request, socket, head) => {
    const reqUrl = new URL(request.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== '/ws/group-sync') {
      socket.destroy();
      return;
    }
    const token = request.headers['x-node-token'] || reqUrl.searchParams.get('token');
    if (token !== sharedToken) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wssB.handleUpgrade(request, socket, head, (ws) => {
      syncManagerB.handleSyncConnection(ws);
    });
  });

  await new Promise<void>((resolve) => serverB.listen(0, '127.0.0.1', resolve));
  const portB = (serverB.address() as AddressInfo).port;
  const baseUrlB = `http://127.0.0.1:${portB}`;

  // --- Setup Node A (Mac): NO HTTP listener at all; outbound-only to XiaoXin ---
  const repoA = createSyncRepository(() => dbMac);
  const blobStoreA = createSyncBlobStore({
    repository: repoA,
    blobsDir: path.join(tmpDir, 'blobs-mac'),
    getSelfPeerId: () => macPeerId,
  });
  const syncServiceA = createSyncService({
    getSelfPeerId: () => macPeerId,
    repository: repoA,
    blobStore: blobStoreA,
    getOnlinePeers: () => [
      { peerId: xiaoXinPeerId, url: baseUrlB, token: sharedToken, insecureTls: false },
    ],
  });
  const groupRepoA = createGroupChatRepository(() => dbMac);
  const groupServiceA = createGroupChatService({
    repository: groupRepoA,
    syncService: syncServiceA,
    getNodeId: () => macPeerId,
    getNodeName: () => 'MacBook',
  });

  const macStoredNodes: StoredRemoteNode[] = [
    {
      id: xiaoXinPeerId,
      peerId: xiaoXinPeerId,
      name: 'XiaoXin',
      url: baseUrlB,
      token: sharedToken,
      insecureTls: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];

  const syncManagerA = createGroupChatSyncManager({
    groupChatService: groupServiceA,
    syncService: syncServiceA,
    nodesService: {
      getSelfId: () => macPeerId,
      listStoredRemoteNodes: () => macStoredNodes,
      onNodesChanged: () => () => undefined,
      getSelfDisplayName: () => 'MacBook',
      getLocalPlatform: () => 'darwin',
      markNodeStatus: () => false,
      isPeerOnline: () => true,
      isPeerReachable: () => true,
    },
  });

  t.after(() => {
    syncManagerA.stop();
    syncManagerB.stop();
    blobStoreA.stop();
    blobStoreB.stop();
    wssB.close();
    serverB.close();
  });

  // --- Pre-seed Scenario 2 (Empty-shell historical images) & Scenario 3 (Offline backlog) BEFORE connecting ---
  const historicalEmptyShell1 = makeSamplePng('historical-ready-0byte');
  const historicalEmptyShell2 = makeSamplePng('historical-missing-0byte');
  const offlineCatchupImg = makeSamplePng('offline-catchup-batch');
  const onDemandWsImg = makeSamplePng('ondemand-get-via-ws');

  blobStoreA.saveBlobBuffer(historicalEmptyShell1.buffer, 'image/png', historicalEmptyShell1.sha256);
  blobStoreA.saveBlobBuffer(historicalEmptyShell2.buffer, 'image/png', historicalEmptyShell2.sha256);
  blobStoreA.saveBlobBuffer(offlineCatchupImg.buffer, 'image/png', offlineCatchupImg.sha256);
  blobStoreA.saveBlobBuffer(onDemandWsImg.buffer, 'image/png', onDemandWsImg.sha256);

  // Seed broken 0-byte empty shells on XiaoXin (simulating pre-v3.4.3 failed reverse-pull rows)
  repoB.upsertBlob({
    sha256: historicalEmptyShell1.sha256,
    localPath: '',
    mimeType: 'image/png',
    sizeBytes: 0,
    status: 'ready',
  });
  repoB.upsertBlob({
    sha256: historicalEmptyShell2.sha256,
    localPath: '',
    mimeType: 'image/png',
    sizeBytes: 0,
    status: 'missing',
  });

  // Emit offline backlog message on Mac while disconnected
  const offlineMsgUid = `msg-offline-${crypto.randomUUID()}`;
  syncServiceA.emitLocalOp({
    domain: 'message',
    entityKey: offlineMsgUid,
    opType: 'append',
    payload: {
      msgUid: offlineMsgUid,
      channelId: 'group:global',
      senderType: 'user',
      senderId: 'user:global',
      senderNodeId: macPeerId,
      senderName: 'Boss',
      content: 'Offline screenshot from Mac',
      mentions: [],
      attachments: [
        {
          id: 'att-offline',
          kind: 'image',
          name: 'offline.png',
          mimeType: 'image/png',
          sizeBytes: offlineCatchupImg.buffer.length,
          sha256: offlineCatchupImg.sha256,
          url: `/api/sync/blobs/${offlineCatchupImg.sha256}`,
        },
      ],
      createdAt: new Date().toISOString(),
    },
  });

  // Start XiaoXin & Mac sync managers (Mac connects outbound to XiaoXin)
  syncManagerB.start();
  syncManagerA.start();

  // Wait for:
  // 1) Offline catch-up batch image pushed via PUT
  // 2) Both historical empty shells self-healed via WS blob_request -> PUT
  await waitFor(
    () =>
      Boolean(blobStoreB.getReadyBlob(offlineCatchupImg.sha256))
      && Boolean(blobStoreB.getReadyBlob(historicalEmptyShell1.sha256))
      && Boolean(blobStoreB.getReadyBlob(historicalEmptyShell2.sha256)),
    5_000,
  );

  assert.deepEqual(
    fs.readFileSync(blobStoreB.getReadyBlob(offlineCatchupImg.sha256)!.localPath),
    offlineCatchupImg.buffer,
  );
  assert.deepEqual(
    fs.readFileSync(blobStoreB.getReadyBlob(historicalEmptyShell1.sha256)!.localPath),
    historicalEmptyShell1.buffer,
  );
  assert.deepEqual(
    fs.readFileSync(blobStoreB.getReadyBlob(historicalEmptyShell2.sha256)!.localPath),
    historicalEmptyShell2.buffer,
  );

  // --- Scenario 1: Live image message sent from Mac -> proactively PUT to XiaoXin ---
  const liveImg = makeSamplePng('live-mac-to-xiaoxin');
  blobStoreA.saveBlobBuffer(liveImg.buffer, 'image/png', liveImg.sha256);

  const liveMsgUid = `msg-live-${crypto.randomUUID()}`;
  const putCountBeforeLive = putRequestsOnB;
  syncServiceA.emitLocalOp({
    domain: 'message',
    entityKey: liveMsgUid,
    opType: 'append',
    payload: {
      msgUid: liveMsgUid,
      channelId: 'group:global',
      senderType: 'user',
      senderId: 'user:global',
      senderNodeId: macPeerId,
      senderName: 'Boss',
      content: 'Live photo from Mac',
      mentions: [],
      attachments: [
        {
          id: 'att-live',
          kind: 'image',
          name: 'live.png',
          mimeType: 'image/png',
          sizeBytes: liveImg.buffer.length,
          sha256: liveImg.sha256,
          url: `/api/sync/blobs/${liveImg.sha256}`,
        },
      ],
      createdAt: new Date().toISOString(),
    },
  });

  await waitFor(() => Boolean(blobStoreB.getReadyBlob(liveImg.sha256)), 4_000);
  await waitFor(
    () =>
      browserFramesB.some(
        (frame) => frame.type === 'group_chat.blob_ready' && frame.sha256 === liveImg.sha256,
      ),
    4_000,
  );
  await waitFor(
    () =>
      browserFramesB.some(
        (frame) =>
          frame.type === 'sync_delta'
          && Array.isArray(frame.domains)
          && frame.domains.includes('blob'),
      ),
    4_000,
  );

  assert.ok(putRequestsOnB > putCountBeforeLive, 'Expected live image to arrive via HTTP PUT /api/sync/blobs/:sha256');
  const getLiveRes = await fetch(`${baseUrlB}/api/sync/blobs/${liveImg.sha256}`, {
    headers: { 'X-Node-Token': sharedToken },
  });
  assert.equal(getLiveRes.status, 200);
  assert.deepEqual(Buffer.from(await getLiveRes.arrayBuffer()), liveImg.buffer);

  // --- Scenario 3: On-demand GET /api/sync/blobs/:sha256 on XiaoXin triggers forced WS blob_request -> Mac PUTs -> 200 OK on first request ---
  assert.equal(blobStoreB.getReadyBlob(onDemandWsImg.sha256), null);
  const onDemandRes = await fetch(`${baseUrlB}/api/sync/blobs/${onDemandWsImg.sha256}`, {
    headers: { 'X-Node-Token': sharedToken },
  });
  assert.equal(onDemandRes.status, 200);
  assert.deepEqual(Buffer.from(await onDemandRes.arrayBuffer()), onDemandWsImg.buffer);

  // --- Scenario 4: Reverse direction (XiaoXin -> outbound-only Mac) falls back to WS blob_push when HTTP PUT gets ECONNREFUSED ---
  const reverseImg = makeSamplePng('xiaoxin-to-mac-ws-fallback');
  blobStoreB.saveBlobBuffer(reverseImg.buffer, 'image/png', reverseImg.sha256);

  const reverseMsgUid = `msg-rev-${crypto.randomUUID()}`;
  syncServiceB.emitLocalOp({
    domain: 'message',
    entityKey: reverseMsgUid,
    opType: 'append',
    payload: {
      msgUid: reverseMsgUid,
      channelId: 'group:global',
      senderType: 'user',
      senderId: 'user:global',
      senderNodeId: xiaoXinPeerId,
      senderName: 'Boss Mobile',
      content: 'Photo from phone on XiaoXin',
      mentions: [],
      attachments: [
        {
          id: 'att-rev',
          kind: 'image',
          name: 'mobile.png',
          mimeType: 'image/png',
          sizeBytes: reverseImg.buffer.length,
          sha256: reverseImg.sha256,
          url: `/api/sync/blobs/${reverseImg.sha256}`,
        },
      ],
      createdAt: new Date().toISOString(),
    },
  });

  await waitFor(() => Boolean(blobStoreA.getReadyBlob(reverseImg.sha256)), 4_000);
  assert.deepEqual(
    fs.readFileSync(blobStoreA.getReadyBlob(reverseImg.sha256)!.localPath),
    reverseImg.buffer,
  );
});

test('v3.4.3 Track A Gate 1: heals 65 historical empty shells behind 10 unsourced head-of-line rows without reconnect and demotes corrupt ready shells on message ingest', async (t) => {
  const tmpDir = makeTempDir('friday-v343-backlog65-');
  const dbMac = createTestDb();
  const dbXiaoXin = createTestDb();
  t.after(() => {
    dbMac.close();
    dbXiaoXin.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const sharedToken = 'token-v343-backlog65';
  const macPeerId = 'node-mac-backlog';
  const xiaoXinPeerId = 'node-xiaoxin-backlog';
  const nowIso = new Date().toISOString();

  const repoB = createSyncRepository(() => dbXiaoXin);
  const blobStoreB = createSyncBlobStore({
    repository: repoB,
    blobsDir: path.join(tmpDir, 'blobs-b'),
    getSelfPeerId: () => xiaoXinPeerId,
  });
  const syncServiceB = createSyncService({
    getSelfPeerId: () => xiaoXinPeerId,
    repository: repoB,
    blobStore: blobStoreB,
    getOnlinePeers: () => [{ peerId: macPeerId, url: 'http://127.0.0.1:1', token: sharedToken, insecureTls: false }],
  });
  const groupServiceB = createGroupChatService({
    repository: createGroupChatRepository(() => dbXiaoXin),
    syncService: syncServiceB,
    getNodeId: () => xiaoXinPeerId,
    getNodeName: () => 'XiaoXin',
  });
  const syncManagerB = createGroupChatSyncManager({
    groupChatService: groupServiceB,
    syncService: syncServiceB,
    nodesService: {
      getSelfId: () => xiaoXinPeerId,
      listStoredRemoteNodes: () => [
        { id: macPeerId, peerId: macPeerId, name: 'MacBook', url: 'http://127.0.0.1:1', token: sharedToken, insecureTls: false, createdAt: nowIso, updatedAt: nowIso },
      ],
      onNodesChanged: () => () => undefined,
      getSelfDisplayName: () => 'XiaoXin',
      getLocalPlatform: () => 'linux',
      markNodeStatus: () => false,
      isPeerOnline: () => true,
      isPeerReachable: () => true,
    },
  });

  // P2-2 check: applying a message referencing an existing corrupt ready 0-byte row demotes it to missing & returns it in missingBlobs.
  const corruptShell = makeSamplePng('p2-corrupt-ingest');
  repoB.upsertBlob({ sha256: corruptShell.sha256, localPath: '', mimeType: 'image/png', sizeBytes: 0, status: 'ready' });
  const applyRes = syncServiceB.applySyncOps(
    [
      {
        originPeerId: macPeerId,
        originEpoch: 'epoch-p2',
        originSeq: 1,
        hlc: syncServiceB.tickHlc(),
        domain: 'message',
        entityKey: 'msg-p2-corrupt',
        opType: 'append',
        payload: {
          msgUid: 'msg-p2-corrupt',
          channelId: 'group:global',
          senderType: 'user',
          senderId: 'user:global',
          senderNodeId: macPeerId,
          senderName: 'Boss',
          content: 'Corrupt shell test',
          mentions: [],
          attachments: [{ id: 'a1', kind: 'image', name: 'c.png', mimeType: 'image/png', sizeBytes: 123, sha256: corruptShell.sha256, url: `/api/sync/blobs/${corruptShell.sha256}` }],
          createdAt: nowIso,
        },
      },
    ],
    { isReplay: true },
  );
  assert.equal(applyRes.missingBlobs.some((b) => b.sha256 === corruptShell.sha256), true);
  const demotedStatus = repoB.getBlob(corruptShell.sha256)?.status;
  assert.ok(
    demotedStatus === 'missing' || demotedStatus === 'fetching',
    `Expected corrupt ready shell to be demoted immediately (missing/fetching), got ${demotedStatus}`,
  );

  let putCountOnB = 0;
  const appB = express();
  appB.use(
    '/api/sync',
    (req, res, next) => {
      if ((req.header('x-node-token') ?? '') !== sharedToken) {
        res.status(401).end();
        return;
      }
      if (req.method === 'PUT' && req.path.startsWith('/blobs/')) putCountOnB += 1;
      next();
    },
    createSyncRouter(syncServiceB),
  );
  const serverB = http.createServer(appB);
  const wssB = new WebSocketServer({ noServer: true });
  serverB.on('upgrade', (request, socket, head) => {
    wssB.handleUpgrade(request, socket, head, (ws) => syncManagerB.handleSyncConnection(ws));
  });
  await new Promise<void>((resolve) => serverB.listen(0, '127.0.0.1', resolve));
  const baseUrlB = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}`;

  const repoA = createSyncRepository(() => dbMac);
  const blobStoreA = createSyncBlobStore({
    repository: repoA,
    blobsDir: path.join(tmpDir, 'blobs-a'),
    getSelfPeerId: () => macPeerId,
  });
  const syncServiceA = createSyncService({
    getSelfPeerId: () => macPeerId,
    repository: repoA,
    blobStore: blobStoreA,
    getOnlinePeers: () => [{ peerId: xiaoXinPeerId, url: baseUrlB, token: sharedToken, insecureTls: false }],
  });
  const groupServiceA = createGroupChatService({
    repository: createGroupChatRepository(() => dbMac),
    syncService: syncServiceA,
    getNodeId: () => macPeerId,
    getNodeName: () => 'MacBook',
  });
  const syncManagerA = createGroupChatSyncManager({
    groupChatService: groupServiceA,
    syncService: syncServiceA,
    nodesService: {
      getSelfId: () => macPeerId,
      listStoredRemoteNodes: () => [
        { id: xiaoXinPeerId, peerId: xiaoXinPeerId, name: 'XiaoXin', url: baseUrlB, token: sharedToken, insecureTls: false, createdAt: nowIso, updatedAt: nowIso },
      ],
      onNodesChanged: () => () => undefined,
      getSelfDisplayName: () => 'MacBook',
      getLocalPlatform: () => 'darwin',
      markNodeStatus: () => false,
      isPeerOnline: () => true,
      isPeerReachable: () => true,
    },
  });

  t.after(() => {
    syncManagerA.stop();
    syncManagerB.stop();
    blobStoreA.stop();
    blobStoreB.stop();
    wssB.close();
    serverB.close();
  });

  // Seed 10 unsourced empty shells FIRST (oldest updated_at -> head-of-line!) that Node A does NOT have.
  for (let i = 0; i < 10; i += 1) {
    const unsourcedHash = crypto.createHash('sha256').update(`unsourced-${i}`).digest('hex');
    repoB.upsertBlob({ sha256: unsourcedHash, localPath: '', mimeType: 'image/png', sizeBytes: 0, status: 'ready' });
  }

  // Seed 65 sourced empty shells on Node B that Node A DOES hold.
  const sourcedBlobs: Array<{ buffer: Buffer; sha256: string }> = [];
  for (let i = 0; i < 65; i += 1) {
    const sample = makeSamplePng(`backlog-${i}`);
    sourcedBlobs.push(sample);
    blobStoreA.saveBlobBuffer(sample.buffer, 'image/png', sample.sha256);
    repoB.upsertBlob({ sha256: sample.sha256, localPath: '', mimeType: 'image/png', sizeBytes: 0, status: 'ready' });
  }

  syncManagerB.start();
  syncManagerA.start();

  // Wait for ALL 65 sourced blobs to heal automatically across multiple 32-item batches (zero reconnect, zero manual GET).
  await waitFor(
    () => sourcedBlobs.every((item) => Boolean(blobStoreB.getReadyBlob(item.sha256))),
    6_000,
  );

  assert.equal(putCountOnB, 65);
  for (const item of sourcedBlobs) {
    const ready = blobStoreB.getReadyBlob(item.sha256);
    assert.ok(ready);
    assert.deepEqual(fs.readFileSync(ready.localPath), item.buffer);
  }
});

test('v3.4.3 Track A Gate 1: pure WS blob_push delivers 2 KiB and 15 MiB attachments in exactly 1 WS frame each when HTTP GET is 503 and PUT is unreachable', async (t) => {
  const tmpDir = makeTempDir('friday-v343-ws15mb-');
  const dbMac = createTestDb();
  const dbXiaoXin = createTestDb();
  t.after(() => {
    dbMac.close();
    dbXiaoXin.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const sharedToken = 'token-v343-ws15mb';
  const macPeerId = 'node-mac-ws15mb';
  const xiaoXinPeerId = 'node-xiaoxin-ws15mb';
  const nowIso = new Date().toISOString();

  const repoB = createSyncRepository(() => dbXiaoXin);
  const blobStoreB = createSyncBlobStore({
    repository: repoB,
    blobsDir: path.join(tmpDir, 'blobs-b'),
    getSelfPeerId: () => xiaoXinPeerId,
  });
  const syncServiceB = createSyncService({
    getSelfPeerId: () => xiaoXinPeerId,
    repository: repoB,
    blobStore: blobStoreB,
    getOnlinePeers: () => [{ peerId: macPeerId, url: 'http://127.0.0.1:1', token: sharedToken, insecureTls: false }],
  });
  const groupServiceB = createGroupChatService({
    repository: createGroupChatRepository(() => dbXiaoXin),
    syncService: syncServiceB,
    getNodeId: () => xiaoXinPeerId,
    getNodeName: () => 'XiaoXin',
  });
  const syncManagerB = createGroupChatSyncManager({
    groupChatService: groupServiceB,
    syncService: syncServiceB,
    nodesService: {
      getSelfId: () => xiaoXinPeerId,
      listStoredRemoteNodes: () => [
        { id: macPeerId, peerId: macPeerId, name: 'MacBook', url: 'http://127.0.0.1:1', token: sharedToken, insecureTls: false, createdAt: nowIso, updatedAt: nowIso },
      ],
      onNodesChanged: () => () => undefined,
      getSelfDisplayName: () => 'XiaoXin',
      getLocalPlatform: () => 'linux',
      markNodeStatus: () => false,
      isPeerOnline: () => true,
      isPeerReachable: () => true,
    },
  });

  // Block HTTP GET /blobs/* with 503 so Node A CANNOT pull via HTTP and MUST rely strictly on WS blob_push!
  const appB = express();
  appB.use('/api/sync', (req, res, next) => {
    if (req.method === 'GET' && req.path.startsWith('/blobs/')) {
      res.status(503).json({ success: false, error: { code: 'FORCED_503', message: 'GET disabled for WS test' } });
      return;
    }
    next();
  }, createSyncRouter(syncServiceB));

  const wsPushFramesBySha = new Map<string, number>();
  let serverSocketRef: { readyState: number } | null = null;
  const getServerSocketReadyState = () => serverSocketRef?.readyState;
  const serverB = http.createServer(appB);
  const wssB = new WebSocketServer({ noServer: true });
  serverB.on('upgrade', (request, socket, head) => {
    wssB.handleUpgrade(request, socket, head, (ws) => {
      serverSocketRef = ws;
      const origSend = ws.send.bind(ws);
      ws.send = ((data: unknown, ...rest: unknown[]) => {
        if (typeof data === 'string' && data.includes('"blob_push"')) {
          try {
            const parsed = JSON.parse(data) as { type?: string; sha256?: string };
            if (parsed.type === 'blob_push' && parsed.sha256) {
              wsPushFramesBySha.set(parsed.sha256, (wsPushFramesBySha.get(parsed.sha256) ?? 0) + 1);
            }
          } catch {
            // Ignore
          }
        }
        return (origSend as (...args: unknown[]) => unknown)(data, ...rest);
      }) as typeof ws.send;
      syncManagerB.handleSyncConnection(ws);
    });
  });
  await new Promise<void>((resolve) => serverB.listen(0, '127.0.0.1', resolve));
  const baseUrlB = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}`;

  const repoA = createSyncRepository(() => dbMac);
  const blobStoreA = createSyncBlobStore({
    repository: repoA,
    blobsDir: path.join(tmpDir, 'blobs-a'),
    getSelfPeerId: () => macPeerId,
  });
  const syncServiceA = createSyncService({
    getSelfPeerId: () => macPeerId,
    repository: repoA,
    blobStore: blobStoreA,
    getOnlinePeers: () => [{ peerId: xiaoXinPeerId, url: baseUrlB, token: sharedToken, insecureTls: false }],
  });
  const groupServiceA = createGroupChatService({
    repository: createGroupChatRepository(() => dbMac),
    syncService: syncServiceA,
    getNodeId: () => macPeerId,
    getNodeName: () => 'MacBook',
  });
  const syncManagerA = createGroupChatSyncManager({
    groupChatService: groupServiceA,
    syncService: syncServiceA,
    nodesService: {
      getSelfId: () => macPeerId,
      listStoredRemoteNodes: () => [
        { id: xiaoXinPeerId, peerId: xiaoXinPeerId, name: 'XiaoXin', url: baseUrlB, token: sharedToken, insecureTls: false, createdAt: nowIso, updatedAt: nowIso },
      ],
      onNodesChanged: () => () => undefined,
      getSelfDisplayName: () => 'MacBook',
      getLocalPlatform: () => 'darwin',
      markNodeStatus: () => false,
      isPeerOnline: () => true,
      isPeerReachable: () => true,
    },
  });

  t.after(() => {
    syncManagerA.stop();
    syncManagerB.stop();
    blobStoreA.stop();
    blobStoreB.stop();
    wssB.close();
    serverB.close();
  });

  syncManagerB.start();
  syncManagerA.start();
  await waitFor(() => Boolean(serverSocketRef && serverSocketRef.readyState === 1), 3_000);
  // Wait for hello/hello_ack handshake completion
  await waitFor(() => syncManagerA.getStatusSnapshots()[0]?.state === 'connected', 3_000);

  const payloads = [
    { label: '2KiB', buffer: crypto.randomBytes(2 * 1024) },
    { label: '15MiB', buffer: crypto.randomBytes(15 * 1024 * 1024) },
  ];

  for (const item of payloads) {
    const sha256 = crypto.createHash('sha256').update(item.buffer).digest('hex');
    blobStoreB.saveBlobBuffer(item.buffer, 'image/png', sha256);
    const msgUid = `msg-ws-${item.label}-${crypto.randomUUID()}`;
    syncServiceB.emitLocalOp({
      domain: 'message',
      entityKey: msgUid,
      opType: 'append',
      payload: {
        msgUid,
        channelId: 'group:global',
        senderType: 'user',
        senderId: 'user:global',
        senderNodeId: xiaoXinPeerId,
        senderName: 'Boss',
        content: `WS fallback ${item.label}`,
        mentions: [],
        attachments: [{ id: `att-${item.label}`, kind: 'image', name: `${item.label}.png`, mimeType: 'image/png', sizeBytes: item.buffer.length, sha256, url: `/api/sync/blobs/${sha256}` }],
        createdAt: new Date().toISOString(),
      },
    });

    await waitFor(() => Boolean(blobStoreA.getReadyBlob(sha256)), 6_000);
    // Give any racing blob_request 150ms to prove deduplication suppresses duplicate frames.
    await new Promise((resolve) => setTimeout(resolve, 150));

    assert.equal(wsPushFramesBySha.get(sha256), 1, `Expected exactly 1 WS blob_push frame for ${item.label}`);
    const saved = blobStoreA.getReadyBlob(sha256);
    assert.ok(saved);
    assert.deepEqual(fs.readFileSync(saved.localPath), item.buffer);
    assert.equal(getServerSocketReadyState(), 1, 'WS connection must remain OPEN after 15 MiB blob_push');
  }
});

test('v3.4.3 Track A Gate 1 P1: GET /api/sync/blobs/:sha256 races WS proactive PUT concurrently against a 5s blackholed reverse HTTP GET (<1000ms)', async (t) => {
  const tmpDir = makeTempDir('friday-v343-blackhole-');
  const dbMac = createTestDb();
  const dbXiaoXin = createTestDb();
  t.after(() => {
    dbMac.close();
    dbXiaoXin.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const sharedToken = 'token-v343-blackhole';
  const macPeerId = 'node-mac-blackhole';
  const xiaoXinPeerId = 'node-xiaoxin-blackhole';
  const nowIso = new Date().toISOString();

  let slowGetCalls = 0;
  let blackholeTimer: ReturnType<typeof setTimeout> | null = null;
  const sample = makeSamplePng('blackhole-race');
  const repoB = createSyncRepository(() => dbXiaoXin);
  const blobStoreB = createSyncBlobStore({
    repository: repoB,
    blobsDir: path.join(tmpDir, 'blobs-b'),
    getSelfPeerId: () => xiaoXinPeerId,
    // Simulate a slow reverse HTTP GET that returns valid bytes AFTER proactive PUT has already succeeded
    // (proves both fast race <1s AND zero duplicate DB/delta/blob_ready notifications on dual-success).
    fetchBlobFromPeer: async () => {
      slowGetCalls += 1;
      return new Promise<{ buffer: Buffer; mimeType: string } | null>((resolve) => {
        blackholeTimer = setTimeout(() => resolve({ buffer: sample.buffer, mimeType: 'image/png' }), 220);
        blackholeTimer.unref?.();
      });
    },
  });
  const syncServiceB = createSyncService({
    getSelfPeerId: () => xiaoXinPeerId,
    repository: repoB,
    blobStore: blobStoreB,
    getOnlinePeers: () => [{ peerId: macPeerId, url: 'http://198.51.100.10:3001', token: sharedToken, insecureTls: false }],
  });
  const groupServiceB = createGroupChatService({
    repository: createGroupChatRepository(() => dbXiaoXin),
    syncService: syncServiceB,
    getNodeId: () => xiaoXinPeerId,
    getNodeName: () => 'XiaoXin',
  });
  const browserFramesB: Array<Record<string, unknown>> = [];
  groupServiceB.handleWebSocketConnection({
    readyState: 1,
    send: (raw: string) => {
      try {
        browserFramesB.push(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        // Ignore
      }
    },
    on: () => undefined,
  } as unknown as Parameters<typeof groupServiceB.handleWebSocketConnection>[0]);
  const syncManagerB = createGroupChatSyncManager({
    groupChatService: groupServiceB,
    syncService: syncServiceB,
    nodesService: {
      getSelfId: () => xiaoXinPeerId,
      listStoredRemoteNodes: () => [
        { id: macPeerId, peerId: macPeerId, name: 'MacBook', url: 'http://198.51.100.10:3001', token: sharedToken, insecureTls: false, createdAt: nowIso, updatedAt: nowIso },
      ],
      onNodesChanged: () => () => undefined,
      getSelfDisplayName: () => 'XiaoXin',
      getLocalPlatform: () => 'linux',
      markNodeStatus: () => false,
      isPeerOnline: () => true,
      isPeerReachable: () => true,
    },
  });

  const appB = express();
  appB.use('/api/sync', (req, res, next) => {
    if ((req.header('x-node-token') ?? '') !== sharedToken) {
      res.status(401).end();
      return;
    }
    next();
  }, createSyncRouter(syncServiceB));
  const serverB = http.createServer(appB);
  const wssB = new WebSocketServer({ noServer: true });
  serverB.on('upgrade', (request, socket, head) => {
    wssB.handleUpgrade(request, socket, head, (ws) => syncManagerB.handleSyncConnection(ws));
  });
  await new Promise<void>((resolve) => serverB.listen(0, '127.0.0.1', resolve));
  const baseUrlB = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}`;

  const repoA = createSyncRepository(() => dbMac);
  const blobStoreA = createSyncBlobStore({
    repository: repoA,
    blobsDir: path.join(tmpDir, 'blobs-a'),
    getSelfPeerId: () => macPeerId,
  });
  const syncServiceA = createSyncService({
    getSelfPeerId: () => macPeerId,
    repository: repoA,
    blobStore: blobStoreA,
    getOnlinePeers: () => [{ peerId: xiaoXinPeerId, url: baseUrlB, token: sharedToken, insecureTls: false }],
  });
  const groupServiceA = createGroupChatService({
    repository: createGroupChatRepository(() => dbMac),
    syncService: syncServiceA,
    getNodeId: () => macPeerId,
    getNodeName: () => 'MacBook',
  });
  const syncManagerA = createGroupChatSyncManager({
    groupChatService: groupServiceA,
    syncService: syncServiceA,
    nodesService: {
      getSelfId: () => macPeerId,
      listStoredRemoteNodes: () => [
        { id: xiaoXinPeerId, peerId: xiaoXinPeerId, name: 'XiaoXin', url: baseUrlB, token: sharedToken, insecureTls: false, createdAt: nowIso, updatedAt: nowIso },
      ],
      onNodesChanged: () => () => undefined,
      getSelfDisplayName: () => 'MacBook',
      getLocalPlatform: () => 'darwin',
      markNodeStatus: () => false,
      isPeerOnline: () => true,
      isPeerReachable: () => true,
    },
  });

  t.after(() => {
    if (blackholeTimer) clearTimeout(blackholeTimer);
    syncManagerA.stop();
    syncManagerB.stop();
    blobStoreA.stop();
    blobStoreB.stop();
    wssB.close();
    serverB.close();
  });

  blobStoreA.saveBlobBuffer(sample.buffer, 'image/png', sample.sha256);

  syncManagerB.start();
  syncManagerA.start();
  await waitFor(() => syncManagerA.getStatusSnapshots()[0]?.state === 'connected', 3_000);

  const seqBefore = syncServiceB.getLocalChangeSeq();
  const startedAt = Date.now();
  const res = await fetch(`${baseUrlB}/api/sync/blobs/${sample.sha256}`, {
    headers: { 'X-Node-Token': sharedToken },
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), sample.buffer);
  assert.equal(slowGetCalls, 1, 'Expected slow reverse GET to actually be invoked');
  assert.ok(elapsedMs < 180, `Expected WS proactive PUT to win race before slow GET (220ms), got ${elapsedMs}ms`);

  // Wait for the late reverse GET (220ms) to finish and confirm ZERO duplicate seq bump or WS notifications!
  await new Promise((resolve) => setTimeout(resolve, 320));
  assert.equal(syncServiceB.getLocalChangeSeq(), seqBefore + 1);
  assert.equal(
    browserFramesB.filter((f) => f.type === 'group_chat.blob_ready' && f.sha256 === sample.sha256).length,
    1,
  );
  assert.equal(
    browserFramesB.filter((f) => f.type === 'sync_delta' && Array.isArray(f.domains) && f.domains.includes('blob')).length,
    1,
  );
});
