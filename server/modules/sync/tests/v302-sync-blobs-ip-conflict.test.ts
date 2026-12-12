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
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  SYNC_V3_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import { createGroupChatSyncManager } from '@/modules/group-chat/index.js';
import { createNodesService, type NodeProbeResult, type StoredRemoteNode } from '@/modules/nodes/index.js';
import {
  createSyncBlobStore,
  SYNC_BLOB_HOP_HEADER,
  SYNC_BLOB_VISITED_HEADER,
} from '@/modules/sync/sync.blobs.js';
import {
  createSyncRepository,
  createSyncRouter,
  createSyncService,
} from '@/modules/sync/index.js';
import type { SyncOpRecord } from '@shared/sync-contract.js';

function createSyncTestDb(): Database.Database {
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

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('B29: GET /api/sync/blobs/:sha256 performs single-flight on-demand fetch, deduplicates concurrent callers, and guards multi-hop loops', async (t) => {
  const tmpDir = makeTempDir('friday-b29-sf-');
  const db = createSyncTestDb();
  t.after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const pngBytes = Buffer.from('\x89PNG\r\n\x1a\nB29-SINGLE-FLIGHT-PAYLOAD', 'binary');
  const sha256 = crypto.createHash('sha256').update(pngBytes).digest('hex');

  let fetchCalls = 0;
  const seenRequestOpts: Array<{ peerId: string; hop?: number; visited?: readonly string[] }> = [];

  const repository = createSyncRepository(() => db);
  const blobStore = createSyncBlobStore({
    repository,
    blobsDir: path.join(tmpDir, 'blobs'),
    getSelfPeerId: () => 'node-beta',
    getOnlinePeers: () => [
      { peerId: 'node-alpha', url: 'http://10.0.0.1:3001', token: 'tok-a', insecureTls: false },
      { peerId: 'node-gamma', url: 'http://10.0.0.3:3001', token: 'tok-c', insecureTls: false },
    ],
    fetchBlobFromPeer: async (peer, hash, reqOpts) => {
      fetchCalls += 1;
      seenRequestOpts.push({
        peerId: peer.peerId,
        hop: reqOpts?.hop,
        visited: reqOpts?.visitedPeerIds,
      });
      await new Promise((resolve) => setTimeout(resolve, 35));
      if (peer.peerId === 'node-gamma' && hash === sha256) {
        return { buffer: pngBytes, mimeType: 'image/png' };
      }
      return null;
    },
  });

  const service = createSyncService({
    getSelfPeerId: () => 'node-beta',
    repository,
    blobStore,
  });

  const app = express();
  app.use('/api/sync', createSyncRouter(service));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    blobStore.stop();
    server.close();
  });
  const port = (server.address() as AddressInfo).port;

  // Fire two concurrent requests from node-alpha while node-beta has not downloaded the blob yet.
  const [res1, res2] = await Promise.all([
    fetch(`http://127.0.0.1:${port}/api/sync/blobs/${sha256}`, {
      headers: {
        [SYNC_BLOB_HOP_HEADER]: '1',
        [SYNC_BLOB_VISITED_HEADER]: 'node-alpha',
      },
    }),
    fetch(`http://127.0.0.1:${port}/api/sync/blobs/${sha256}`, {
      headers: {
        [SYNC_BLOB_HOP_HEADER]: '1',
        [SYNC_BLOB_VISITED_HEADER]: 'node-alpha',
      },
    }),
  ]);

  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  const body1 = Buffer.from(await res1.arrayBuffer());
  const body2 = Buffer.from(await res2.arrayBuffer());
  assert.deepEqual(body1, pngBytes);
  assert.deepEqual(body2, pngBytes);

  // Single-flight: only 1 upstream fetch occurred, and node-alpha was excluded because it was in visitedPeerIds!
  assert.equal(fetchCalls, 1);
  assert.equal(seenRequestOpts[0]?.peerId, 'node-gamma');
  assert.equal(seenRequestOpts[0]?.hop, 2);
  assert.ok(seenRequestOpts[0]?.visited?.includes('node-alpha'));
  assert.ok(seenRequestOpts[0]?.visited?.includes('node-beta'));

  // Hop cap guard: requesting an unknown hash with hop=3 must return 404 immediately without upstream fan-out.
  const unknownHash = crypto.createHash('sha256').update('does-not-exist').digest('hex');
  const prevCalls = fetchCalls;
  const resHopCapped = await fetch(`http://127.0.0.1:${port}/api/sync/blobs/${unknownHash}`, {
    headers: { [SYNC_BLOB_HOP_HEADER]: '3' },
  });
  assert.equal(resHopCapped.status, 404);
  assert.equal(fetchCalls, prevCalls);
});

test('B29: pullMissingBlobs applies bounded exponential backoff retry and recovers when relay becomes ready', async (t) => {
  const tmpDir = makeTempDir('friday-b29-retry-');
  const db = createSyncTestDb();
  t.after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const pngBytes = Buffer.from('\x89PNG\r\n\x1a\nB29-BACKOFF-RETRY', 'binary');
  const sha256 = crypto.createHash('sha256').update(pngBytes).digest('hex');

  const repository = createSyncRepository(() => db);
  repository.upsertBlob({
    sha256,
    localPath: '',
    mimeType: 'image/png',
    sizeBytes: 0,
    status: 'missing',
  });

  let attempts = 0;
  let readyCallbackCount = 0;
  const blobStore = createSyncBlobStore({
    repository,
    blobsDir: path.join(tmpDir, 'blobs'),
    retryDelaysMs: [35, 70, 140],
    fetchBlobFromPeer: async () => {
      attempts += 1;
      // First attempt hits 1ms race (404/null); second retry succeeds!
      if (attempts < 2) return null;
      return { buffer: pngBytes, mimeType: 'image/png' };
    },
  });
  t.after(() => blobStore.stop());

  const peer = { peerId: 'node-beta', url: 'http://10.0.0.2:3001', token: 'tok-b', insecureTls: false };
  const initialFetched = await blobStore.pullMissingBlobs([peer], () => {
    readyCallbackCount += 1;
  });
  assert.equal(initialFetched, 0);
  assert.equal(repository.getBlob(sha256)?.status, 'missing');

  // Exponential backoff timer automatically retries and transitions blob to ready.
  await waitFor(() => repository.getBlob(sha256)?.status === 'ready', 1_500);
  assert.equal(attempts, 2);
  assert.equal(readyCallbackCount, 1);
  assert.ok(blobStore.getReadyBlob(sha256));
});

test('B29: relay broadcasts lightweight blob_ready hint over /ws/group-sync so downstream missing blob pulls immediately', async (t) => {
  const tmpDir = makeTempDir('friday-b29-hint-');
  const dbA = createSyncTestDb();
  const dbB = createSyncTestDb();
  t.after(() => {
    dbA.close();
    dbB.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const pngBytes = Buffer.from('\x89PNG\r\n\x1a\nB29-RELAY-BLOB-READY', 'binary');
  const sha256 = crypto.createHash('sha256').update(pngBytes).digest('hex');

  const repoA = createSyncRepository(() => dbA);
  const repoB = createSyncRepository(() => dbB);

  // Seed missing blob on A (simulating A lost the 1ms race).
  repoA.upsertBlob({
    sha256,
    localPath: '',
    mimeType: 'image/png',
    sizeBytes: 0,
    status: 'missing',
  });

  const blobStoreB = createSyncBlobStore({
    repository: repoB,
    blobsDir: path.join(tmpDir, 'blobs-b'),
    fetchBlobFromPeer: async () => ({ buffer: pngBytes, mimeType: 'image/png' }),
  });
  const syncServiceB = createSyncService({
    getSelfPeerId: () => 'node-beta',
    repository: repoB,
    blobStore: blobStoreB,
  });

  // Start B HTTP + WS server serving /api/sync/blobs and /ws/group-sync.
  const appB = express();
  appB.use('/api/sync', createSyncRouter(syncServiceB));
  const serverB = http.createServer(appB);
  const wssB = new WebSocketServer({ server: serverB, path: '/ws/group-sync' });
  await new Promise<void>((resolve) => serverB.listen(0, '127.0.0.1', resolve));
  const portB = (serverB.address() as AddressInfo).port;
  const urlB = `http://127.0.0.1:${portB}`;

  const blobStoreA = createSyncBlobStore({
    repository: repoA,
    blobsDir: path.join(tmpDir, 'blobs-a'),
    // Set huge retry delay so only the WS `blob_ready` hint can trigger immediate recovery!
    retryDelaysMs: [60_000],
  });
  const syncServiceA = createSyncService({
    getSelfPeerId: () => 'node-alpha',
    repository: repoA,
    blobStore: blobStoreA,
    getOnlinePeers: () => [{ peerId: 'node-beta', url: urlB, token: 'tok-b', insecureTls: false }],
  });

  const storedB: StoredRemoteNode = {
    id: 'node-beta',
    peerId: 'node-beta',
    url: urlB,
    token: 'tok-b',
    insecureTls: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const syncMgrB = createGroupChatSyncManager({
    groupChatService: {} as never,
    syncService: syncServiceB,
    nodesService: {
      getSelfId: () => 'node-beta',
      listStoredRemoteNodes: () => [],
      onNodesChanged: () => () => undefined,
    },
  });
  wssB.on('connection', (ws) => syncMgrB.handleSyncConnection(ws));

  const syncMgrA = createGroupChatSyncManager({
    groupChatService: {} as never,
    syncService: syncServiceA,
    nodesService: {
      getSelfId: () => 'node-alpha',
      listStoredRemoteNodes: () => [storedB],
      onNodesChanged: () => () => undefined,
      isPeerOnline: () => true,
    },
  });

  t.after(() => {
    syncMgrA.stop();
    syncMgrB.stop();
    wssB.close();
    serverB.close();
  });

  syncMgrB.start();
  syncMgrA.start();

  await waitFor(() => syncMgrA.hasAnyLiveConnectionForPeer('node-beta'));

  // Now B finishes pulling the blob from C -> B broadcasts `blob_ready` -> A immediately pulls from B!
  repoB.upsertBlob({ sha256, localPath: '', mimeType: 'image/png', sizeBytes: 0, status: 'missing' });
  const pulledOnB = await blobStoreB.pullMissingBlobs([
    { peerId: 'node-gamma', url: 'http://10.0.0.3:3001', token: 'tok-c', insecureTls: false },
  ]);
  assert.equal(pulledOnB, 1);

  await waitFor(() => repoA.getBlob(sha256)?.status === 'ready', 2_000);
  const readyA = blobStoreA.getReadyBlob(sha256);
  assert.ok(readyA);
  assert.deepEqual(fs.readFileSync(readyA.localPath), pngBytes);
});

test('B32: reconcilePeerUrlsFromSync atomically updates paired node URL on IP change and outbound WS reconnect triggers forced peer handshake', async (t) => {
  const tmpDir = makeTempDir('friday-b32-ip-');
  const dbB = createSyncTestDb();
  const dbC = createSyncTestDb();
  t.after(() => {
    dbB.close();
    dbC.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const nodesFileB = path.join(tmpDir, 'nodes-b.json');
  const probedUrls: string[] = [];
  const changedSnapshots: StoredRemoteNode[][] = [];

  const nodesServiceB = createNodesService({
    nodesFilePath: nodesFileB,
    selfId: 'node-beta',
    getLocalNodeToken: () => 'tok-beta',
    probeNode: async (target): Promise<NodeProbeResult> => {
      probedUrls.push(target.url);
      if (target.url === 'http://10.89.77.23:3001') {
        return { ok: true, latencyMs: 4, peerId: 'node-gamma', machineName: 'gamma-box', platform: 'linux' };
      }
      if (target.url === 'http://10.89.77.99:3001') {
        // Impostor peerId must be rejected!
        return { ok: true, latencyMs: 4, peerId: 'node-impostor', machineName: 'evil', platform: 'linux' };
      }
      return { ok: false, latencyMs: 10, error: 'EHOSTUNREACH' };
    },
  });

  // Seed paired node-gamma on B with old IP 10.89.77.13.
  await nodesServiceB.createNode({
    url: 'http://10.89.77.13:3001',
    token: 'tok-gamma',
    name: 'Gamma',
  });
  // Overwrite id/peerId to node-gamma so it matches paired peerId cleanly.
  const rawStore = JSON.parse(fs.readFileSync(nodesFileB, 'utf8')) as {
    selfId: string;
    nodes: StoredRemoteNode[];
  };
  rawStore.nodes[0].id = 'node-gamma';
  rawStore.nodes[0].peerId = 'node-gamma';
  fs.writeFileSync(nodesFileB, JSON.stringify(rawStore, null, 2));

  nodesServiceB.onNodesChanged((list) => changedSnapshots.push(list));

  // Impostor peerId at another IP must NOT overwrite stored URL.
  const rejected = await nodesServiceB.reconcilePeerUrlsFromSync(
    'node-gamma',
    ['http://10.89.77.99:3001'],
    { remoteAddress: '::ffff:10.89.77.99' },
  );
  assert.equal(rejected, false);
  assert.equal(nodesServiceB.getStoredNodeById('node-gamma')?.url, 'http://10.89.77.13:3001');

  // Real IP change (10.89.77.13 -> 10.89.77.23): live socket remoteAddress is probed first and updates nodes.json atomically!
  probedUrls.length = 0;
  const updated = await nodesServiceB.reconcilePeerUrlsFromSync(
    'node-gamma',
    ['http://10.89.77.13:3001', 'http://10.89.77.23:3001'],
    { remoteAddress: '::ffff:10.89.77.23' },
  );
  assert.equal(updated, true);
  assert.equal(probedUrls[0], 'http://10.89.77.23:3001');
  assert.equal(nodesServiceB.getStoredNodeById('node-gamma')?.url, 'http://10.89.77.23:3001');
  assert.equal(changedSnapshots.length, 1);

  // Verify outbound /ws/group-sync hello includes `urls` and triggers forced peer handshake on hello_ack!
  const syncServiceB = createSyncService({
    getSelfPeerId: () => 'node-beta',
    repository: createSyncRepository(() => dbB),
  });
  const syncServiceC = createSyncService({
    getSelfPeerId: () => 'node-gamma',
    repository: createSyncRepository(() => dbC),
  });

  const serverB = http.createServer();
  const wssB = new WebSocketServer({ server: serverB, path: '/ws/group-sync' });
  await new Promise<void>((resolve) => serverB.listen(0, '127.0.0.1', resolve));
  const portB = (serverB.address() as AddressInfo).port;

  let receivedHelloUrls: string[] = [];
  const syncMgrB = createGroupChatSyncManager({
    groupChatService: {} as never,
    syncService: syncServiceB,
    nodesService: {
      getSelfId: () => 'node-beta',
      listStoredRemoteNodes: () => [],
      onNodesChanged: () => () => undefined,
      reconcilePeerUrlsFromSync: async (_peerId, urls) => {
        receivedHelloUrls = [...urls];
        return false;
      },
    },
  });
  wssB.on('connection', (ws) => syncMgrB.handleSyncConnection(ws));

  const forcedHandshakes: Array<{ url: string; force?: boolean }> = [];
  const storedBOnC: StoredRemoteNode = {
    id: 'node-beta',
    peerId: 'node-beta',
    url: `http://127.0.0.1:${portB}`,
    token: 'tok-beta',
    insecureTls: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const syncMgrC = createGroupChatSyncManager({
    groupChatService: {} as never,
    syncService: syncServiceC,
    nodesService: {
      getSelfId: () => 'node-gamma',
      listStoredRemoteNodes: () => [storedBOnC],
      onNodesChanged: () => () => undefined,
      getLocalLanUrls: () => ['http://10.89.77.23:3001'],
      triggerPeerHandshake: async (node, opts) => {
        forcedHandshakes.push({ url: node.url, force: opts?.force });
        return { ok: true };
      },
    },
  });

  t.after(() => {
    syncMgrC.stop();
    syncMgrB.stop();
    wssB.close();
    serverB.close();
  });

  syncMgrB.start();
  syncMgrC.start();

  await waitFor(() => forcedHandshakes.length > 0 && receivedHelloUrls.length > 0);
  assert.deepEqual(receivedHelloUrls, ['http://10.89.77.23:3001']);
  assert.equal(forcedHandshakes[0]?.url, `http://127.0.0.1:${portB}`);
  assert.equal(forcedHandshakes[0]?.force, true);
});

test('B31: concurrent cross-node same msgUid resolves deterministically to smaller sort_key across arrival orders, avoids double wakeup, and purgeUnpairedPeer removes replicated_nodes', () => {
  const dbA = createSyncTestDb();
  const dbC = createSyncTestDb();

  try {
    const repoA = createSyncRepository(() => dbA);
    const repoC = createSyncRepository(() => dbC);

    const sharedMsgUid = '1cf64eff-0000-4000-8000-concurrent-dup';
    const opAlpha: SyncOpRecord = {
      originPeerId: 'node-alpha',
      originEpoch: 'epoch-a',
      originSeq: 70,
      hlc: '1797009000000_0000_node-alpha',
      domain: 'message',
      entityKey: sharedMsgUid,
      opType: 'upsert',
      payload: {
        msgUid: sharedMsgUid,
        sortKey: '1797009000000_0000_node-alpha:epoch-a:0000000070',
        channelId: 'group',
        senderType: 'user',
        senderName: 'Owner',
        nodeId: 'node-alpha',
        nodeName: 'Alpha',
        content: 'Concurrent retry payload',
        createdAt: '2026-12-12T01:00:00.000Z',
      },
    };
    const opGamma: SyncOpRecord = {
      originPeerId: 'node-gamma',
      originEpoch: 'epoch-c',
      originSeq: 75,
      hlc: '1797009000001_0000_node-gamma',
      domain: 'message',
      entityKey: sharedMsgUid,
      opType: 'upsert',
      payload: {
        msgUid: sharedMsgUid,
        sortKey: '1797009000001_0000_node-gamma:epoch-c:0000000075',
        channelId: 'group',
        senderType: 'user',
        senderName: 'Owner',
        nodeId: 'node-gamma',
        nodeName: 'Gamma',
        content: 'Concurrent retry payload',
        createdAt: '2026-12-12T01:00:00.001Z',
      },
    };

    // Node A sees alpha first, then gamma.
    const a1 = repoA.applySyncOpsTransaction([opAlpha], { isReplay: false });
    const a2 = repoA.applySyncOpsTransaction([opGamma], { isReplay: false });
    assert.equal(a1.effectiveOps.length, 1);
    assert.equal(a2.effectiveOps.length, 0);
    assert.equal(a2.changedDomains.length, 0);

    // Node C sees gamma first, then alpha -> alpha has lexicographically smaller sort_key and MUST win!
    const c1 = repoC.applySyncOpsTransaction([opGamma], { isReplay: false });
    const c2 = repoC.applySyncOpsTransaction([opAlpha], { isReplay: false });
    assert.equal(c1.effectiveOps.length, 1);
    // Conflict tie-break updates DB & emits sync_delta domain/channel, but suppresses duplicate wakeup (`effectiveOps` stays 0).
    assert.equal(c2.effectiveOps.length, 0);
    assert.deepEqual(c2.changedDomains, ['message']);
    assert.deepEqual(c2.changedChannels, ['group']);

    const rowA = dbA
      .prepare('SELECT msg_uid, sort_key, node_id, node_name FROM group_messages WHERE msg_uid = ?')
      .get(sharedMsgUid) as { msg_uid: string; sort_key: string; node_id: string; node_name: string };
    const rowC = dbC
      .prepare('SELECT msg_uid, sort_key, node_id, node_name FROM group_messages WHERE msg_uid = ?')
      .get(sharedMsgUid) as { msg_uid: string; sort_key: string; node_id: string; node_name: string };

    assert.deepEqual(rowA, rowC);
    assert.equal(rowC.sort_key, '1797009000000_0000_node-alpha:epoch-a:0000000070');
    assert.equal(rowC.node_id, 'node-alpha');
    assert.equal(rowC.node_name, 'Alpha');

    // Verify purgeUnpairedPeer removes replicated_nodes row for unpaired peer (cooperating with B30).
    repoA.applySyncOpsTransaction(
      [
        {
          originPeerId: 'node-gamma',
          originEpoch: 'epoch-c',
          originSeq: 76,
          hlc: '1797009000002_0000_node-gamma',
          domain: 'node',
          entityKey: 'node-gamma',
          opType: 'upsert',
          payload: { peerId: 'node-gamma', displayName: 'Gamma', platform: 'linux', rev: 1 },
        },
      ],
      { isReplay: false },
    );
    assert.ok(repoA.getReplicatedNode('node-gamma'));

    repoA.purgeUnpairedPeer('node-gamma');
    assert.equal(repoA.getReplicatedNode('node-gamma'), null);
  } finally {
    dbA.close();
    dbC.close();
  }
});

test('B29 AB-BA cycle-break: real 3-node chain (A<->B<->C, B peers=[A, C]) breaks concurrent mutual pull in <500ms without deadlock', async (t) => {
  const tmpDir = makeTempDir('friday-b29-abba-');
  const dbA = createSyncTestDb();
  const dbB = createSyncTestDb();
  const dbC = createSyncTestDb();
  t.after(() => {
    dbA.close();
    dbB.close();
    dbC.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const pngBytes = Buffer.from('\x89PNG\r\n\x1a\nB29-3NODE-ABBA-NO-DEADLOCK', 'binary');
  const sha256 = crypto.createHash('sha256').update(pngBytes).digest('hex');

  const repoA = createSyncRepository(() => dbA);
  const repoB = createSyncRepository(() => dbB);
  const repoC = createSyncRepository(() => dbC);

  const blobStoreA = createSyncBlobStore({ repository: repoA, blobsDir: path.join(tmpDir, 'blobs-a') });
  const blobStoreB = createSyncBlobStore({ repository: repoB, blobsDir: path.join(tmpDir, 'blobs-b') });
  const blobStoreC = createSyncBlobStore({ repository: repoC, blobsDir: path.join(tmpDir, 'blobs-c') });

  // C owns the image; A and B both have it marked missing (simulating simultaneous 2-hop relay arrival).
  blobStoreC.saveBlobBuffer(pngBytes, 'image/png', sha256);
  repoA.upsertBlob({ sha256, localPath: '', mimeType: 'image/png', sizeBytes: 0, status: 'missing' });
  repoB.upsertBlob({ sha256, localPath: '', mimeType: 'image/png', sizeBytes: 0, status: 'missing' });

  const serviceA = createSyncService({ getSelfPeerId: () => 'node-alpha', repository: repoA, blobStore: blobStoreA });
  const serviceB = createSyncService({ getSelfPeerId: () => 'node-beta', repository: repoB, blobStore: blobStoreB });
  const serviceC = createSyncService({ getSelfPeerId: () => 'node-gamma', repository: repoC, blobStore: blobStoreC });

  const startNodeHttp = async (service: ReturnType<typeof createSyncService>) => {
    const app = express();
    app.use('/api/sync', createSyncRouter(service));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    return { server, url: `http://127.0.0.1:${port}` };
  };

  const nodeA = await startNodeHttp(serviceA);
  const nodeB = await startNodeHttp(serviceB);
  const nodeC = await startNodeHttp(serviceC);
  t.after(() => {
    blobStoreA.stop();
    blobStoreB.stop();
    blobStoreC.stop();
    nodeA.server.close();
    nodeB.server.close();
    nodeC.server.close();
  });

  // Chain topology A <-> B <-> C with B intentionally listing A BEFORE C (exact Gate 2 AB-BA trigger).
  blobStoreA.configurePeerSource({
    getSelfPeerId: () => 'node-alpha',
    getOnlinePeers: () => [{ peerId: 'node-beta', url: nodeB.url, token: 'tok-b', insecureTls: false }],
  });
  blobStoreB.configurePeerSource({
    getSelfPeerId: () => 'node-beta',
    getOnlinePeers: () => [
      { peerId: 'node-alpha', url: nodeA.url, token: 'tok-a', insecureTls: false },
      { peerId: 'node-gamma', url: nodeC.url, token: 'tok-c', insecureTls: false },
    ],
  });
  blobStoreC.configurePeerSource({
    getSelfPeerId: () => 'node-gamma',
    getOnlinePeers: () => [{ peerId: 'node-beta', url: nodeB.url, token: 'tok-b', insecureTls: false }],
  });

  const startedAt = Date.now();
  // Fire B pull, A pull, and browser HTTP GET on A in the exact same tick!
  const [pullB, pullA, httpResA] = await Promise.all([
    blobStoreB.pullMissingBlobs([
      { peerId: 'node-alpha', url: nodeA.url, token: 'tok-a', insecureTls: false },
      { peerId: 'node-gamma', url: nodeC.url, token: 'tok-c', insecureTls: false },
    ]),
    blobStoreA.pullMissingBlobs([
      { peerId: 'node-beta', url: nodeB.url, token: 'tok-b', insecureTls: false },
    ]),
    fetch(`${nodeA.url}/api/sync/blobs/${sha256}`),
  ]);
  const elapsedMs = Date.now() - startedAt;

  assert.equal(httpResA.status, 200);
  const downloadedOnA = Buffer.from(await httpResA.arrayBuffer());
  assert.deepEqual(downloadedOnA, pngBytes);
  assert.ok(pullB >= 1 || blobStoreB.getReadyBlob(sha256) !== null);
  assert.ok(pullA >= 0 && blobStoreA.getReadyBlob(sha256) !== null);
  assert.equal(repoA.getBlob(sha256)?.status, 'ready');
  assert.equal(repoB.getBlob(sha256)?.status, 'ready');
  assert.ok(elapsedMs < 500, `Expected AB-BA cycle break in <500ms, took ${elapsedMs}ms`);
});
