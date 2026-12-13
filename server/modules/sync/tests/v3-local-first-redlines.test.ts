import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';
import type { WebSocket as WsWebSocket } from 'ws';

import {
  buildCanonicalAgentKey,
  buildCanonicalDmChannelId,
  computeDeterministicProjectChannelId,
  OWNER_NODE_OFFLINE_CODE,
  USER_GLOBAL_ID,
  type SyncOpRecord,
} from '@shared/sync-contract.js';
import {
  APP_CONFIG_TABLE_SCHEMA_SQL,
  createGroupChatRepository,
  createWorkbenchAgentsRepository,
  createWorkbenchTasksRepository,
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  IM_BRIDGE_TABLES_SCHEMA_SQL,
  migrateV210ToV300,
  SYNC_V3_TABLES_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import {
  createGroupChatService,
  createGroupChatSyncManager,
  MAIN_GROUP_CHANNEL_ID,
  type GroupSyncSocketFactory,
} from '@/modules/group-chat/index.js';
import { createNodeHttpProxyRouter, type StoredRemoteNode } from '@/modules/nodes/index.js';
import { createSyncBlobStore, createSyncRepository, createSyncService, type SyncService } from '@/modules/sync/index.js';
import { createTasksService } from '@/modules/tasks/index.js';
import type { GroupMessageRecord } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

/** Creates a full v3.0.0 in-memory SQLite database. */
function createV3Db(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec([
    APP_CONFIG_TABLE_SCHEMA_SQL,
    WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
    WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
    GROUP_CHANNELS_TABLE_SCHEMA_SQL,
    GROUP_MESSAGES_TABLE_SCHEMA_SQL,
    GROUP_CURSORS_TABLE_SCHEMA_SQL,
    IM_BRIDGE_TABLES_SCHEMA_SQL,
    SYNC_V3_TABLES_SCHEMA_SQL,
  ].join('\n'));
  return db;
}

/** In-memory bidirectional WebSocket pair for deterministic `/ws/group-sync` tests. */
class FakeWs extends EventEmitter {
  readyState = 1; // OPEN
  peer: FakeWs | null = null;
  sentFrames: string[] = [];

  send(data: string): void {
    if (this.readyState !== 1) return;
    this.sentFrames.push(data);
    const target = this.peer;
    if (target && target.readyState === 1) {
      queueMicrotask(() => {
        if (target.readyState === 1) {
          target.emit('message', Buffer.from(data, 'utf8'));
        }
      });
    }
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', code, Buffer.from(reason));
    const target = this.peer;
    if (target && target.readyState !== 3) {
      target.readyState = 3;
      queueMicrotask(() => {
        target.emit('close', code, Buffer.from(reason));
      });
    }
  }

  terminate(): void {
    this.close(1006, 'terminated');
  }

  ping(): void {
    // No-op in memory.
  }
}

function createFakeWsPair(): [FakeWs, FakeWs] {
  const a = new FakeWs();
  const b = new FakeWs();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

async function flushMicrotasks(rounds = 25): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

type TestNodeHarness = {
  peerId: string;
  name: string;
  db: Database.Database;
  dir: string;
  blobsDir: string;
  assetsDir: string;
  syncService: SyncService;
  groupChat: ReturnType<typeof createGroupChatService>;
  agentsDb: ReturnType<typeof createWorkbenchAgentsRepository>;
  tasksDb: ReturnType<typeof createWorkbenchTasksRepository>;
  onlinePeers: Set<string>;
  pairedPeers: Map<string, StoredRemoteNode>;
  markStatusCalls: Array<{ peerId: string; status: 'online' | 'offline' }>;
  liveWakeupMessages: GroupMessageRecord[];
  createSyncManager: (
    socketFactory?: GroupSyncSocketFactory,
    extra?: { replayBatchSize?: number; maxReplayBatchesPerRound?: number },
  ) => ReturnType<typeof createGroupChatSyncManager>;
};

function createTestNode(options: {
  peerId: string;
  name: string;
  nowMs?: () => number;
  fetchBlobFromPeer?: (peerId: string, sha256: string) => Promise<{ buffer: Buffer; mimeType: string } | null>;
}): TestNodeHarness {
  const dir = makeTempDir(`friday-v3-${options.peerId}-`);
  const blobsDir = path.join(dir, 'blobs');
  const assetsDir = path.join(dir, 'assets');
  fs.mkdirSync(blobsDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });

  const db = createV3Db();
  const onlinePeers = new Set<string>();
  const pairedPeers = new Map<string, StoredRemoteNode>();
  const markStatusCalls: Array<{ peerId: string; status: 'online' | 'offline' }> = [];

  const syncRepo = createSyncRepository(() => db);
  const blobStore = createSyncBlobStore({
    repository: syncRepo,
    blobsDir,
    fetchBlobFromPeer: options.fetchBlobFromPeer
      ? async (peer, sha256) => options.fetchBlobFromPeer!(peer.peerId, sha256)
      : undefined,
  });
  const syncService = createSyncService({
    repository: syncRepo,
    blobStore,
    getSelfPeerId: () => options.peerId,
    getSelfDisplayName: () => options.name,
    getSelfPlatform: () => 'darwin',
    nowMs: options.nowMs,
    getOnlinePeers: () =>
      [...pairedPeers.values()]
        .filter((n) => onlinePeers.has(n.peerId))
        .map((n) => ({ peerId: n.peerId, url: n.url, token: n.token, insecureTls: n.insecureTls })),
  });
  syncService.publishSelfNodeMetadata({ displayName: options.name, platform: 'darwin' });

  const groupRepo = createGroupChatRepository(() => db);
  const agentsDb = createWorkbenchAgentsRepository(() => db);
  const tasksDb = createWorkbenchTasksRepository(() => db);

  const groupChat = createGroupChatService({
    repository: groupRepo,
    agentsRepository: agentsDb,
    syncService,
    workbenchRoot: dir,
    assetsDir,
    getNodeId: () => options.peerId,
    getNodeName: () => options.name,
    getRemoteNodeById: (pid) => pairedPeers.get(pid) ?? null,
    listRemoteNodes: () => [...pairedPeers.values()],
    isPeerOnline: (pid) => pid === options.peerId || onlinePeers.has(pid),
    resolveRemoteNodeName: (pid) => pairedPeers.get(pid)?.name ?? null,
  });

  const liveWakeupMessages: GroupMessageRecord[] = [];
  groupChat.onMessageCreated((msg, meta) => {
    if (!meta.isReplay) {
      liveWakeupMessages.push(msg);
    }
  });

  const createSyncManager = (
    socketFactory?: GroupSyncSocketFactory,
    extra?: { replayBatchSize?: number; maxReplayBatchesPerRound?: number },
  ) =>
    createGroupChatSyncManager({
      groupChatService: groupChat,
      syncService,
      nodesService: {
        getSelfId: () => options.peerId,
        listStoredRemoteNodes: () => [...pairedPeers.values()],
        onNodesChanged: () => () => undefined,
        markNodeStatus: (pid, status) => {
          markStatusCalls.push({ peerId: pid, status });
          if (status === 'online') onlinePeers.add(pid);
          else onlinePeers.delete(pid);
          return true;
        },
      },
      createWebSocket: socketFactory,
      initialBackoffMs: 50_000,
      ...(extra?.replayBatchSize ? { replayBatchSize: extra.replayBatchSize } : {}),
      ...(extra?.maxReplayBatchesPerRound ? { maxReplayBatchesPerRound: extra.maxReplayBatchesPerRound } : {}),
    });

  return {
    peerId: options.peerId,
    name: options.name,
    db,
    dir,
    blobsDir,
    assetsDir,
    syncService,
    groupChat,
    agentsDb,
    tasksDb,
    onlinePeers,
    pairedPeers,
    markStatusCalls,
    liveWakeupMessages,
    createSyncManager,
  };
}

function pairNodes(a: TestNodeHarness, b: TestNodeHarness): void {
  const nowIso = new Date().toISOString();
  a.pairedPeers.set(b.peerId, {
    id: b.peerId,
    peerId: b.peerId,
    name: b.name,
    platform: 'darwin',
    url: `http://127.0.0.1:9000/${b.peerId}`,
    token: 'test-token',
    insecureTls: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  b.pairedPeers.set(a.peerId, {
    id: a.peerId,
    peerId: a.peerId,
    name: a.name,
    platform: 'darwin',
    url: `http://127.0.0.1:9000/${a.peerId}`,
    token: 'test-token',
    insecureTls: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
}

/** Connects two nodes over an in-memory `/ws/group-sync` duplex link and returns a disconnect handle. */
async function connectSyncLink(
  initiator: TestNodeHarness,
  responder: TestNodeHarness,
): Promise<{ disconnect: () => Promise<void> }> {
  const [clientWs, serverWs] = createFakeWsPair();
  const responderMgr = responder.createSyncManager(() => new FakeWs() as unknown as import('ws').WebSocket);
  responderMgr.start();
  responderMgr.handleSyncConnection(serverWs as unknown as import('ws').WebSocket);

  const initiatorMgr = initiator.createSyncManager((url) => {
    if (url.includes(responder.peerId)) {
      queueMicrotask(() => clientWs.emit('open'));
      return clientWs as unknown as import('ws').WebSocket;
    }
    return new FakeWs() as unknown as import('ws').WebSocket;
  });

  initiator.onlinePeers.add(responder.peerId);
  responder.onlinePeers.add(initiator.peerId);
  initiatorMgr.start();
  await flushMicrotasks(40);

  return {
    disconnect: async () => {
      clientWs.close(1000, 'test_disconnect');
      await flushMicrotasks(20);
      initiatorMgr.stop();
      responderMgr.stop();
      await flushMicrotasks(20);
    },
  };
}

describe('FRIDAY v3.0.0 Local-First & Relay Sync — All 8 Red Lines', () => {
  it('Red Line 1: Zero-contact 3-node relay (A<->C offline then A<->B) restores entities, tombstones, unsplit DM, and SHA-256 image blob', async () => {
    const blobDirectoryByPeer = new Map<string, SyncService>();
    const fetchBlobFromPeer = async (peerId: string, sha256: string) => {
      const target = blobDirectoryByPeer.get(peerId);
      if (!target) return null;
      const ready = target.blobStore.getReadyBlob(sha256);
      if (!ready) return null;
      return { buffer: fs.readFileSync(ready.localPath), mimeType: ready.mimeType };
    };

    const nodeA = createTestNode({ peerId: 'node-peer-a', name: 'Mac-A', fetchBlobFromPeer });
    const nodeB = createTestNode({ peerId: 'node-peer-b', name: 'Linux-B', fetchBlobFromPeer });
    const nodeC = createTestNode({ peerId: 'node-peer-c', name: 'Win-C', fetchBlobFromPeer });
    blobDirectoryByPeer.set(nodeA.peerId, nodeA.syncService);
    blobDirectoryByPeer.set(nodeB.peerId, nodeB.syncService);
    blobDirectoryByPeer.set(nodeC.peerId, nodeC.syncService);

    // Pair A<->C and A<->B, and B knows C is a paired peer (though B and C NEVER connect directly!).
    pairNodes(nodeA, nodeC);
    pairNodes(nodeA, nodeB);
    pairNodes(nodeB, nodeC);

    // 1. Node C works completely offline:
    // Create & evolve agent c-dev, create & permanently delete agent c-trash.
    nodeC.syncService.emitLocalOp({
      domain: 'agent',
      entityKey: `${nodeC.peerId}:c-dev`,
      opType: 'upsert',
      payload: {
        ownerPeerId: nodeC.peerId,
        agentId: 'c-dev',
        name: '杰尼龟',
        isCoordinator: false,
        avatarPokemonId: 9,
        level: 36,
        exp: 46656,
        totalTokens: 466_560_000,
        everstone: false,
        status: 'active',
        boundSessionId: 'sess-c-dev',
        provider: 'agy',
        rev: 2,
        deletedAt: null,
      },
    });
    nodeC.syncService.emitLocalOp({
      domain: 'agent',
      entityKey: `${nodeC.peerId}:c-trash`,
      opType: 'upsert',
      payload: {
        ownerPeerId: nodeC.peerId,
        agentId: 'c-trash',
        name: '临时工',
        isCoordinator: false,
        avatarPokemonId: 10,
        level: 1,
        exp: 0,
        totalTokens: 0,
        everstone: false,
        status: 'active',
        boundSessionId: null,
        provider: 'codex',
        rev: 1,
        deletedAt: null,
      },
    });
    nodeC.syncService.emitLocalOp({
      domain: 'agent',
      entityKey: `${nodeC.peerId}:c-trash`,
      opType: 'delete',
      payload: {
        ownerPeerId: nodeC.peerId,
        agentId: 'c-trash',
        rev: 2,
        deletedAt: new Date().toISOString(),
      },
    });

    // Create project & subtask & member on C.
    nodeC.syncService.emitLocalOp({
      domain: 'task',
      entityKey: `${nodeC.peerId}:proj-c1`,
      opType: 'upsert',
      payload: {
        ownerPeerId: nodeC.peerId,
        taskId: 'proj-c1',
        title: 'Win 离线项目',
        description: '三端接力测试',
        status: 'in_progress',
        priority: 'high',
        repos: ['friday'],
        avatar: null,
        avatarPokemonId: 9,
        projectChannelId: 'project:11111111-1111-4111-8111-111111111111',
        rev: 1,
        deletedAt: null,
      },
    });

    // Write a real PNG file on C and send a group message with image attachment.
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0xca, 0xfe, 0xba, 0xbe,
    ]);
    const expectedSha256 = crypto.createHash('sha256').update(pngBytes).digest('hex');
    const localPngPath = path.join(nodeC.dir, 'screenshot.png');
    fs.writeFileSync(localPngPath, pngBytes);

    const sentImgMsg = await nodeC.groupChat.sendMessage({
      channelId: MAIN_GROUP_CHANNEL_ID,
      senderType: 'member',
      senderName: '杰尼龟',
      agentId: 'c-dev',
      taskId: 'proj-c1',
      content: '离线发图验证三端接力',
      artifacts: [localPngPath],
    });
    const imgAtt = (sentImgMsg.message.attachments ?? []).find((a) => a.kind === 'image');
    assert.ok(imgAtt && imgAtt.kind === 'image');
    assert.equal(imgAtt.sha256, expectedSha256);

    // Send a DM from user:global to c-dev while on C (canonical ID must never split across nodes!).
    const canonicalDmId = buildCanonicalDmChannelId(
      USER_GLOBAL_ID,
      buildCanonicalAgentKey(nodeC.peerId, 'c-dev'),
    );
    await nodeC.groupChat.ensureDmChannel({ toAgentId: 'c-dev', toNodeId: nodeC.peerId });
    await nodeC.groupChat.sendMessage({
      channelId: canonicalDmId,
      senderType: 'user',
      content: '单聊不裂变测试',
    });

    // 2. Connect A<->C; A absorbs all of C's ops + SHA-256 blob, then C goes offline permanently!
    const linkAC = await connectSyncLink(nodeA, nodeC);
    await nodeA.syncService.blobStore.pullMissingBlobs(
      [...nodeA.pairedPeers.values()]
        .filter((n) => nodeA.onlinePeers.has(n.peerId))
        .map((n) => ({ peerId: n.peerId, url: n.url, token: n.token, insecureTls: n.insecureTls })),
    );
    await flushMicrotasks(20);
    await linkAC.disconnect();
    // Ensure C is strictly offline and unreachable even from blob directory!
    blobDirectoryByPeer.delete(nodeC.peerId);
    nodeA.onlinePeers.delete(nodeC.peerId);
    nodeB.onlinePeers.delete(nodeC.peerId);

    assert.ok(nodeA.syncService.blobStore.getReadyBlob(expectedSha256), 'Node A must cache C blob locally');

    // 3. Connect A<->B (while C is completely offline!): A relays C's ops & blob to B!
    const linkAB = await connectSyncLink(nodeA, nodeB);
    await nodeB.syncService.blobStore.pullMissingBlobs(
      [...nodeB.pairedPeers.values()]
        .filter((n) => nodeB.onlinePeers.has(n.peerId))
        .map((n) => ({ peerId: n.peerId, url: n.url, token: n.token, insecureTls: n.insecureTls })),
    );
    await flushMicrotasks(20);
    await linkAB.disconnect();

    // Verify B restored 100% of C's state without ever contacting C:
    const bAgents = nodeB.syncService.repository.listReplicatedAgents({ includeDeleted: false });
    const cDevOnB = bAgents.find((a) => a.ownerPeerId === nodeC.peerId && a.agentId === 'c-dev');
    assert.ok(cDevOnB, 'B must have evolved c-dev');
    assert.equal(cDevOnB.avatarPokemonId, 9);
    assert.equal(cDevOnB.level, 36);
    assert.equal(
      bAgents.find((a) => a.ownerPeerId === nodeC.peerId && a.agentId === 'c-trash'),
      undefined,
      'Deleted agent c-trash must remain tombstoned on B',
    );

    const cTaskOnB = nodeB.syncService.repository
      .listReplicatedTasks({ ownerPeerIds: [nodeC.peerId] })
      .find((t) => t.taskId === 'proj-c1');
    assert.ok(cTaskOnB && cTaskOnB.title === 'Win 离线项目');

    const bMainMsgs = nodeB.groupChat.repository.listMessages({ channelId: MAIN_GROUP_CHANNEL_ID }).messages;
    assert.ok(bMainMsgs.some((m) => m.content === '离线发图验证三端接力'));

    const bDmChannels = nodeB.groupChat.repository.listChannels().filter((c) => c.kind === 'dm');
    assert.equal(bDmChannels.length, 1, 'DM channel must not split');
    assert.equal(bDmChannels[0].id, canonicalDmId);
    const bDmMsgs = nodeB.groupChat.repository.listMessages({ channelId: canonicalDmId }).messages;
    assert.equal(bDmMsgs.length, 1);
    assert.equal(bDmMsgs[0].content, '单聊不裂变测试');

    const readyBlobOnB = nodeB.syncService.blobStore.getReadyBlob(expectedSha256);
    assert.ok(readyBlobOnB, 'Node B must pull C SHA-256 blob via relay from Node A');
    assert.deepEqual(fs.readFileSync(readyBlobOnB.localPath), pngBytes);
  });

  it('Red Line 2: +/-60s clock skew HLC total ordering & deterministic beforeCursor pagination (200+ messages)', async () => {
    const baseTime = 1_800_000_000_000;
    let step = 0;
    const nodeA = createTestNode({ peerId: 'node-skew-a', name: 'A', nowMs: () => baseTime - 60_000 + step });
    const nodeB = createTestNode({ peerId: 'node-skew-b', name: 'B', nowMs: () => baseTime + step });
    const nodeC = createTestNode({ peerId: 'node-skew-c', name: 'C', nowMs: () => baseTime + 60_000 + step });

    // Causal chain: C (+60s) sends m1 -> A (-60s) receives m1 & replies m2 -> B (0s) receives m2 & replies m3
    const m1 = await nodeC.groupChat.sendMessage({ channelId: MAIN_GROUP_CHANNEL_ID, senderType: 'user', content: 'causal-1-from-C(+60s)' });
    assert.ok(m1.syncOp);
    nodeA.syncService.applySyncOps([m1.syncOp], { isReplay: false });
    const m2 = await nodeA.groupChat.sendMessage({ channelId: MAIN_GROUP_CHANNEL_ID, senderType: 'user', content: 'causal-2-reply-from-A(-60s)' });
    assert.ok(m2.syncOp);
    nodeB.syncService.applySyncOps([m1.syncOp, m2.syncOp], { isReplay: false });
    const m3 = await nodeB.groupChat.sendMessage({ channelId: MAIN_GROUP_CHANNEL_ID, senderType: 'user', content: 'causal-3-reply-from-B(0s)' });
    assert.ok(m3.syncOp);

    // Causal HLC monotonicity must strictly hold despite -60s skew!
    assert.ok(m2.message.sortKey > m1.message.sortKey, 'Reply from -60s skewed node MUST sort after trigger');
    assert.ok(m3.message.sortKey > m2.message.sortKey, 'Second causal reply MUST sort after first reply');

    // Generate 200 concurrent messages across all 3 skewed nodes.
    const allOps: SyncOpRecord[] = [m1.syncOp, m2.syncOp, m3.syncOp];
    const nodes = [nodeA, nodeB, nodeC];
    for (let i = 0; i < 200; i += 1) {
      step += 3;
      const author = nodes[i % 3];
      const res = await author.groupChat.sendMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'user',
        content: `concurrent-${i}`,
      });
      assert.ok(res.syncOp);
      allOps.push(res.syncOp);
    }

    // Apply all ops in DIFFERENT shuffled orders to A, B, and C.
    const reversed = [...allOps].reverse();
    const interleaved = allOps.filter((_, idx) => idx % 2 === 0).concat(allOps.filter((_, idx) => idx % 2 === 1));
    nodeA.syncService.applySyncOps(reversed, { isReplay: true });
    nodeB.syncService.applySyncOps(interleaved, { isReplay: true });
    nodeC.syncService.applySyncOps(allOps, { isReplay: true });

    const readAllSortKeys = (node: TestNodeHarness): string[] => {
      const out: string[] = [];
      let cur: string | undefined;
      for (;;) {
        const p = node.groupChat.readMessages({ channelId: MAIN_GROUP_CHANNEL_ID, beforeCursor: cur, limit: 100 });
        if (p.messages.length === 0) break;
        out.unshift(...p.messages.map((m) => m.sortKey));
        if (!p.hasMoreBefore) break;
        cur = p.oldestSortKey;
      }
      return out;
    };
    const seqA = readAllSortKeys(nodeA);
    const seqB = readAllSortKeys(nodeB);
    const seqC = readAllSortKeys(nodeC);

    assert.equal(seqA.length, 203);
    assert.deepEqual(seqA, seqB, 'Node A and B must converge to 100% identical sortKey order');
    assert.deepEqual(seqB, seqC, 'Node B and C must converge to 100% identical sortKey order');

    // Full backward pagination with `beforeCursor` (page size 37) must yield 203 unique messages with 0 duplicates/gaps.
    const paginated: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = nodeA.groupChat.readMessages({ channelId: MAIN_GROUP_CHANNEL_ID, beforeCursor: cursor, limit: 37 });
      if (page.messages.length === 0) break;
      paginated.unshift(...page.messages.map((m) => m.sortKey));
      if (!page.hasMoreBefore) break;
      cursor = page.oldestSortKey;
    }
    assert.deepEqual(paginated, seqA, 'Full beforeCursor pagination must match canonical sortKey order exactly');
  });

  it('Red Line 3: Tombstone anti-resurrection & same-ID project recreation allocates brand-new UUIDv4 channel', async () => {
    const nodeB = createTestNode({ peerId: 'node-tomb-b', name: 'B' });
    const nodeC = createTestNode({ peerId: 'node-tomb-c', name: 'C' });

    // C creates agent X (rev=1) and project `dup-proj` (with channel uuid1).
    const { op: createAgentOp } = nodeC.syncService.emitLocalOp({
      domain: 'agent',
      entityKey: `${nodeC.peerId}:ghost-x`,
      opType: 'upsert',
      payload: {
        ownerPeerId: nodeC.peerId,
        agentId: 'ghost-x',
        name: '幽灵员工',
        isCoordinator: false,
        avatarPokemonId: 94,
        level: 5,
        exp: 125,
        totalTokens: 1_250_000,
        everstone: false,
        status: 'active',
        boundSessionId: null,
        provider: 'agy',
        rev: 1,
        deletedAt: null,
      },
    });
    const firstCh = nodeC.groupChat.ensureProjectGroupChannel({
      projectId: 'dup-proj',
      projectNodeId: nodeC.peerId,
      projectTitle: '重复项目 v1',
      members: [],
    }).channel;
    await nodeC.groupChat.sendMessage({
      channelId: firstCh.id,
      senderType: 'user',
      content: 'old-proj-msg',
    });

    // B receives initial state (rev=1).
    const initialOps = nodeC.syncService.repository.getOpsMissingForPeer([]);
    nodeB.syncService.applySyncOps(initialOps, { isReplay: true });
    assert.ok(nodeB.syncService.repository.listReplicatedAgents().some((a) => a.agentId === 'ghost-x'));

    // C permanently deletes agent X (rev=2) and tombstones old project channel `firstCh.id`.
    const { op: deleteAgentOp } = nodeC.syncService.emitLocalOp({
      domain: 'agent',
      entityKey: `${nodeC.peerId}:ghost-x`,
      opType: 'delete',
      payload: {
        ownerPeerId: nodeC.peerId,
        agentId: 'ghost-x',
        rev: 2,
        deletedAt: new Date().toISOString(),
      },
    });
    const { op: deleteChOp } = nodeC.syncService.emitLocalOp({
      domain: 'channel',
      entityKey: firstCh.id,
      opType: 'delete',
      payload: {
        channelId: firstCh.id,
        rev: 2,
        deletedAt: new Date().toISOString(),
      },
    });

    // C recreates `dup-proj`: MUST receive a brand-new UUIDv4 channel ID!
    const secondCh = nodeC.groupChat.ensureProjectGroupChannel({
      projectId: 'dup-proj',
      projectNodeId: nodeC.peerId,
      projectTitle: '重复项目 v2',
      members: [],
    }).channel;
    assert.notEqual(secondCh.id, firstCh.id, 'Recreating same taskId must allocate a brand-new project:<uuidv4>');
    await nodeC.groupChat.sendMessage({
      channelId: secondCh.id,
      senderType: 'user',
      content: 'new-proj-msg',
    });

    // Apply delete + new channel ops to B, THEN replay stale rev=1 createAgentOp on BOTH B and C!
    const allAfterDelete = nodeC.syncService.repository.getOpsMissingForPeer([]);
    nodeB.syncService.applySyncOps([deleteAgentOp, deleteChOp, ...allAfterDelete], { isReplay: true });

    // Stale rev=1 resurrection attack (even with a synthetic higher originSeq to test entity rev/tombstone guard):
    const staleResurrectOp: SyncOpRecord = {
      ...createAgentOp,
      originEpoch: 'stale-epoch-attack',
      originSeq: 999,
      payload: { ...createAgentOp.payload, rev: 1 },
    };
    nodeB.syncService.applySyncOps([staleResurrectOp], { isReplay: false });
    nodeC.syncService.applySyncOps([staleResurrectOp], { isReplay: false });

    assert.equal(
      nodeB.syncService.repository.listReplicatedAgents({ includeDeleted: false }).find((a) => a.agentId === 'ghost-x'),
      undefined,
      'Deleted agent must NEVER resurrect on B',
    );
    assert.equal(
      nodeC.syncService.repository.listReplicatedAgents({ includeDeleted: false }).find((a) => a.agentId === 'ghost-x'),
      undefined,
      'Deleted agent must NEVER resurrect on C',
    );

    // Old and new project channels never collide or mix!
    assert.equal(nodeB.groupChat.repository.getChannelById(firstCh.id), null, 'Old project channel must be tombstoned on B');
    const bSecondMsgs = nodeB.groupChat.repository.listMessages({ channelId: secondCh.id }).messages;
    assert.deepEqual(bSecondMsgs.map((m) => m.content), ['new-proj-msg']);
  });

  it('Red Line 4: Replay Zero-Wakeup Wall (10 replayed @mentions = 0 wakeups; 1 live_op = 1 wakeup)', async () => {
    const nodeA = createTestNode({ peerId: 'node-wake-a', name: 'A' });
    const nodeB = createTestNode({ peerId: 'node-wake-b', name: 'B' });
    pairNodes(nodeA, nodeB);

    const mentionB = buildCanonicalAgentKey(nodeB.peerId, 'worker-b');
    // While B is offline, A sends 10 messages explicitly @mentioning B's worker.
    // Mark B temporarily online on A just so A includes the mention in the persisted message, then disconnect.
    nodeA.onlinePeers.add(nodeB.peerId);
    for (let i = 1; i <= 10; i += 1) {
      await nodeA.groupChat.sendMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'user',
        content: `offline-ping-${i}`,
        mentions: [mentionB],
      });
    }
    nodeA.onlinePeers.delete(nodeB.peerId);

    // Reconnect A<->B: B receives all 10 messages via sync_batch (isReplay = true).
    const link = await connectSyncLink(nodeA, nodeB);
    await flushMicrotasks(40);

    const persistedOnB = nodeB.groupChat.repository.listMessages({ channelId: MAIN_GROUP_CHANNEL_ID }).messages;
    assert.equal(persistedOnB.length, 10, 'All 10 replayed messages must be persisted on B');
    assert.equal(nodeB.liveWakeupMessages.length, 0, 'Replay batch MUST trigger 0 live wakeups');

    // Positive control: A sends 1 live message while connected -> arrives via live_op (isReplay = false).
    await nodeA.groupChat.sendMessage({
      channelId: MAIN_GROUP_CHANNEL_ID,
      senderType: 'user',
      content: 'live-ping-now',
      mentions: [mentionB],
    });
    await flushMicrotasks(40);
    await link.disconnect();

    assert.equal(nodeB.liveWakeupMessages.length, 1, 'Live message MUST trigger exactly 1 wakeup');
    assert.equal(nodeB.liveWakeupMessages[0].content, 'live-ping-now');
  });

  it('Red Line 5: Multi-writer Max-CRDT read cursors converge monotonically & totalUnreadCount excludes archived/hidden/unpaired', async () => {
    const nodeA = createTestNode({ peerId: 'node-crdt-a', name: 'A' });
    const nodeB = createTestNode({ peerId: 'node-crdt-b', name: 'B' });
    const nodeC = createTestNode({ peerId: 'node-crdt-c', name: 'C' });
    pairNodes(nodeA, nodeB);

    // Emit 3 out-of-order read_cursor ops across 3 nodes for user:global on 'group'.
    const { op: op10 } = nodeA.syncService.emitLocalOp({
      domain: 'read_cursor',
      entityKey: `${USER_GLOBAL_ID}::${MAIN_GROUP_CHANNEL_ID}`,
      opType: 'merge',
      payload: { readerId: USER_GLOBAL_ID, channelId: MAIN_GROUP_CHANNEL_ID, lastReadSortKey: '0000000000010_0000_a:ep:0000000001' },
    });
    const { op: op20 } = nodeB.syncService.emitLocalOp({
      domain: 'read_cursor',
      entityKey: `${USER_GLOBAL_ID}::${MAIN_GROUP_CHANNEL_ID}`,
      opType: 'merge',
      payload: { readerId: USER_GLOBAL_ID, channelId: MAIN_GROUP_CHANNEL_ID, lastReadSortKey: '0000000000020_0000_b:ep:0000000001' },
    });
    const { op: op03 } = nodeC.syncService.emitLocalOp({
      domain: 'read_cursor',
      entityKey: `${USER_GLOBAL_ID}::${MAIN_GROUP_CHANNEL_ID}`,
      opType: 'merge',
      payload: { readerId: USER_GLOBAL_ID, channelId: MAIN_GROUP_CHANNEL_ID, lastReadSortKey: '0000000000003_0000_c:ep:0000000001' },
    });

    // Apply in conflicting orders on all 3 nodes:
    nodeA.syncService.applySyncOps([op20, op03], { isReplay: true });
    nodeB.syncService.applySyncOps([op03, op10], { isReplay: true });
    nodeC.syncService.applySyncOps([op10, op20], { isReplay: true });

    const expectedMax = '0000000000020_0000_b:ep:0000000001';
    assert.equal(nodeA.groupChat.repository.getCursor(USER_GLOBAL_ID, MAIN_GROUP_CHANNEL_ID).lastReadSortKey, expectedMax);
    assert.equal(nodeB.groupChat.repository.getCursor(USER_GLOBAL_ID, MAIN_GROUP_CHANNEL_ID).lastReadSortKey, expectedMax);
    assert.equal(nodeC.groupChat.repository.getCursor(USER_GLOBAL_ID, MAIN_GROUP_CHANNEL_ID).lastReadSortKey, expectedMax);

    // Offline peer channel unread + markRead + hidden + archived filtering:
    const activeProjCh = nodeA.groupChat.ensureProjectGroupChannel({
      projectId: 'p-active',
      projectNodeId: nodeB.peerId, // paired peer B (currently OFFLINE!)
      projectTitle: '离线节点活跃项目',
      projectStatus: 'in_progress',
      members: [],
    }).channel;
    const archivedProjCh = nodeA.groupChat.ensureProjectGroupChannel({
      projectId: 'p-archived',
      projectNodeId: nodeA.peerId,
      projectTitle: '已归档项目',
      projectStatus: 'archived',
      members: [],
    }).channel;
    const hiddenProjCh = nodeA.groupChat.ensureProjectGroupChannel({
      projectId: 'p-hidden',
      projectNodeId: nodeA.peerId,
      projectTitle: '已隐藏项目',
      projectStatus: 'in_progress',
      members: [],
    }).channel;

    // Insert 1 agent message in each of activeProjCh (offline peer B), archivedProjCh, hiddenProjCh.
    for (const ch of [activeProjCh, archivedProjCh, hiddenProjCh]) {
      nodeA.groupChat.repository.insertMessage({
        msgUid: crypto.randomUUID(),
        sortKey: `0000000000099_0000_x:ep:${ch.id}`,
        channelId: ch.id,
        senderType: 'member',
        senderName: 'Worker',
        nodeId: nodeB.peerId,
        kind: 'chat',
        content: 'unread-ping',
      });
    }
    nodeA.groupChat.setChannelHidden(hiddenProjCh.id, true);

    // totalUnreadCount MUST include activeProjCh (offline paired peer!) and EXCLUDE archivedProjCh & hiddenProjCh!
    assert.equal(nodeA.groupChat.getUserUnreadCount(), 1);

    // Marking the offline peer's channel read locally MUST succeed and drop totalUnreadCount to 0!
    const markRes = nodeA.groupChat.markRead({ channelId: activeProjCh.id });
    assert.equal(markRes.channelUnreadCount, 0);
    assert.equal(markRes.totalUnreadCount, 0);
    assert.ok(markRes.syncOp, 'markRead must emit a read_cursor syncOp even when channel owner is offline');
  });

  it('Red Line 6: Lossless v2.10 -> v3.0.0 migration (offline deterministic UUIDv5, DM merge, Feishu rewrite) & DB wipe new instance_epoch', () => {
    const tmpDir = makeTempDir('friday-v2-migrate-');
    const nodesFile = path.join(tmpDir, 'nodes.json');
    const macPeerId = 'node-peer-mac-111';
    const winPeerId = 'node-peer-win-222';
    const oldWinNodeId = 'node-win-legacy-id';

    fs.writeFileSync(
      nodesFile,
      JSON.stringify(
        {
          selfId: macPeerId,
          nodes: [
            {
              id: oldWinNodeId,
              peerId: winPeerId,
              name: 'Win机',
              platform: 'win32',
              url: 'https://10.0.0.2:3443',
              token: 'tok-win',
              insecureTls: true,
              createdAt: '2026-10-01T00:00:00.000Z',
              updatedAt: '2026-10-01T00:00:00.000Z',
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    // Simulate genuine v2.10 schema BEFORE v3.0.0 migration
    db.exec([
      `CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, last_login DATETIME, is_active BOOLEAN DEFAULT 1, git_name TEXT, git_email TEXT, has_completed_onboarding BOOLEAN DEFAULT 0);`,
      APP_CONFIG_TABLE_SCHEMA_SQL,
      WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
      WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
      GROUP_CHANNELS_TABLE_SCHEMA_SQL,
      GROUP_MESSAGES_TABLE_SCHEMA_SQL,
      GROUP_CURSORS_TABLE_SCHEMA_SQL,
      IM_BRIDGE_TABLES_SCHEMA_SQL,
    ].join('\n'));

    // Seed v2.10 legacy rows:
    db.prepare(`INSERT INTO workbench_agents (id, node_id, name, is_coordinator, provider, session_id, avatar_pokemon_id, exp_tokens, status)
      VALUES ('friday-high', 'local', '阿尔宙斯', 1, 'agy', 'sess-coord', 493, 270000, 'active')`).run();
    db.prepare(`INSERT INTO workbench_tasks (node_id, id, title, status, priority, task_dir)
      VALUES ('local', 'task-mac', 'Mac项目', 'in_progress', 'high', '/tmp/task-mac')`).run();

    // Two colliding legacy DMs mapping to the SAME canonical DM:
    const dmLegacy1 = 'dm:agent:local:friday-high__user:local';
    const dmLegacy2 = `dm:agent:${macPeerId}:friday-high__user:local`;
    const legacyProjCh = `project:${oldWinNodeId}:proj-alpha`;

    db.prepare(`INSERT INTO group_channels (id, kind, title, participants_json, project_node_id, project_id) VALUES (?, 'dm', '阿尔宙斯', ?, NULL, NULL)`).run(
      dmLegacy1,
      JSON.stringify([{ key: 'user:local', kind: 'user', nodeId: 'local', label: '老板' }, { key: 'agent:local:friday-high', kind: 'session', nodeId: 'local', agentId: 'friday-high', label: '阿尔宙斯' }]),
    );
    db.prepare(`INSERT INTO group_channels (id, kind, title, participants_json, project_node_id, project_id) VALUES (?, 'dm', '阿尔宙斯', ?, NULL, NULL)`).run(
      dmLegacy2,
      JSON.stringify([{ key: 'user:local', kind: 'user', nodeId: 'local', label: '老板' }, { key: `agent:${macPeerId}:friday-high`, kind: 'session', nodeId: macPeerId, agentId: 'friday-high', label: '阿尔宙斯' }]),
    );
    db.prepare(`INSERT INTO group_channels (id, kind, title, participants_json, project_node_id, project_id) VALUES (?, 'group', 'Win项目群', '[]', ?, 'proj-alpha')`).run(
      legacyProjCh,
      oldWinNodeId,
    );

    const insMsg = db.prepare(`INSERT INTO group_messages (msg_uid, sort_key, channel_id, sender_type, sender_name, node_id, kind, content, mentions_json, created_at) VALUES (?, '', ?, ?, ?, ?, 'chat', ?, ?, ?)`);
    const m1 = insMsg.run('uid-dm-1', dmLegacy1, 'user', '老板', 'local', 'hi @{agent:local:friday-high}', JSON.stringify(['agent:local:friday-high']), '2026-12-01T10:00:00.000Z');
    insMsg.run('uid-dm-2', dmLegacy2, 'owner', '阿尔宙斯', 'local', 'hello boss', JSON.stringify(['user:local']), '2026-12-01T10:01:00.000Z');
    insMsg.run('uid-proj-1', legacyProjCh, 'member', 'WinDev', oldWinNodeId, 'from win', JSON.stringify([`agent:${oldWinNodeId}:win-dev`]), '2026-12-01T10:02:00.000Z');

    db.prepare(`INSERT INTO group_cursors (reader_id, last_message_id) VALUES (?, ?)`).run(`${dmLegacy1}::user:local`, Number(m1.lastInsertRowid));
    db.prepare(`INSERT INTO im_bridge_settings (platform, p2p_target_channel_id) VALUES ('feishu', ?)`).run(dmLegacy1);
    db.prepare(`INSERT INTO im_channel_bindings (platform, friday_channel_id, friday_channel_title, friday_channel_kind, external_chat_id, external_chat_name)
      VALUES ('feishu', ?, 'Win项目群', 'project', 'oc_123', '飞书群')`).run(legacyProjCh);

    // Run migration on Mac:
    const report = migrateV210ToV300({
      db,
      nodesFilePath: nodesFile,
      selfPeerId: macPeerId,
      selfDisplayName: 'MacBook',
      selfPlatform: 'darwin',
    });
    assert.equal(report.alreadyMigrated, false);
    assert.equal(report.nodesFileUpdated, true);
    assert.equal(report.mergedDmChannels, 1);
    assert.equal(report.migratedProjectChannels, 1);

    // Check nodes.json normalized (`id === peerId`):
    const parsedNodes = JSON.parse(fs.readFileSync(nodesFile, 'utf8')) as { nodes: Array<{ id: string; peerId: string }> };
    assert.equal(parsedNodes.nodes[0].id, winPeerId);
    assert.equal(parsedNodes.nodes[0].peerId, winPeerId);

    // Check deterministic UUIDv5 project channel matches what Win computes independently offline!
    const expectedProjChId = computeDeterministicProjectChannelId(winPeerId, 'proj-alpha');
    assert.ok(db.prepare('SELECT id FROM group_channels WHERE id = ?').get(expectedProjChId));
    assert.equal(db.prepare('SELECT id FROM group_channels WHERE id = ?').get(legacyProjCh), undefined);

    // Check colliding DMs merged into single canonical DM with BOTH messages preserved & rewritten:
    const expectedDmId = buildCanonicalDmChannelId(USER_GLOBAL_ID, buildCanonicalAgentKey(macPeerId, 'friday-high'));
    const migratedDmMsgs = db.prepare('SELECT * FROM group_messages WHERE channel_id = ? ORDER BY sort_key ASC').all(expectedDmId) as Array<Record<string, unknown>>;
    assert.equal(migratedDmMsgs.length, 2);
    assert.equal(migratedDmMsgs[0].node_id, macPeerId);
    assert.equal(migratedDmMsgs[0].content, `hi @{agent:${macPeerId}:friday-high}`);
    assert.equal(migratedDmMsgs[1].mentions_json, JSON.stringify([USER_GLOBAL_ID]));

    // Check Feishu tables rewritten cleanly:
    const feishuBinding = db.prepare('SELECT friday_channel_id FROM im_channel_bindings').get() as { friday_channel_id: string };
    assert.equal(feishuBinding.friday_channel_id, expectedProjChId);
    const feishuSettings = db.prepare('SELECT p2p_target_channel_id FROM im_bridge_settings').get() as { p2p_target_channel_id: string };
    assert.equal(feishuSettings.p2p_target_channel_id, expectedDmId);

    // Idempotency check: re-running must be a strict no-op:
    const secondRun = migrateV210ToV300({ db, nodesFilePath: nodesFile, selfPeerId: macPeerId });
    assert.equal(secondRun.alreadyMigrated, true);

    // Fresh DB wipe -> new `instance_epoch` prevents watermark lockout:
    const nodeA = createTestNode({ peerId: 'node-ep-a', name: 'A' });
    const nodeB1 = createTestNode({ peerId: 'node-ep-b', name: 'B' });
    const { op: oldOp } = nodeB1.syncService.emitLocalOp({
      domain: 'node',
      entityKey: nodeB1.peerId,
      opType: 'upsert',
      payload: { peerId: nodeB1.peerId, displayName: 'B-old', platform: 'darwin', rev: 1, deletedAt: null },
    });
    nodeA.syncService.applySyncOps([oldOp], { isReplay: false });

    // Wipe B's DB completely -> create brand-new DB for same peerId!
    const nodeB2 = createTestNode({ peerId: 'node-ep-b', name: 'B-reborn' });
    assert.notEqual(nodeB2.syncService.getInstanceEpoch(), nodeB1.syncService.getInstanceEpoch());
    const { op: newOp } = nodeB2.syncService.emitLocalOp({
      domain: 'node',
      entityKey: nodeB2.peerId,
      opType: 'upsert',
      payload: { peerId: nodeB2.peerId, displayName: 'B-reborn', platform: 'darwin', rev: 2, deletedAt: null },
    });
    const applied = nodeA.syncService.applySyncOps([newOp], { isReplay: false });
    assert.equal(applied.appliedOps.length, 1, 'New instance_epoch must NOT be blocked by old watermark');
    assert.equal(nodeA.syncService.repository.getReplicatedNode(nodeB2.peerId)?.displayName, 'B-reborn');
  });

  it('Red Line 7: Offline read-only double-lock (OWNER_NODE_OFFLINE) + skippedOfflineMentions + Unpair wipe & Re-pair full recovery', async () => {
    const nodeA = createTestNode({ peerId: 'node-off-a', name: 'A' });
    const nodeB = createTestNode({ peerId: 'node-off-b', name: 'B' });
    const nodeC = createTestNode({ peerId: 'node-off-c', name: 'C' });
    pairNodes(nodeA, nodeB);
    pairNodes(nodeA, nodeC);

    // B is ONLINE, C is OFFLINE on A.
    nodeA.onlinePeers.add(nodeB.peerId);
    nodeA.onlinePeers.delete(nodeC.peerId);

    // Offline-owned DM & project channel MUST reject sendMessage with 403 OWNER_NODE_OFFLINE:
    const offlineDm = await nodeA.groupChat.ensureDmChannel({ toAgentId: 'c-agent', toNodeId: nodeC.peerId });
    await assert.rejects(
      () => nodeA.groupChat.sendMessage({ channelId: offlineDm.channel.id, senderType: 'user', content: 'blocked' }),
      (err: unknown) => {
        const e = err as { code?: string; statusCode?: number };
        return e.code === OWNER_NODE_OFFLINE_CODE && e.statusCode === 403;
      },
    );

    const offlineProj = nodeA.groupChat.ensureProjectGroupChannel({
      projectId: 'c-proj',
      projectNodeId: nodeC.peerId,
      projectTitle: 'C离线项目',
      members: [],
    }).channel;
    await assert.rejects(
      () => nodeA.groupChat.sendMessage({ channelId: offlineProj.id, senderType: 'user', content: 'blocked-proj' }),
      (err: unknown) => {
        const e = err as { code?: string; statusCode?: number };
        return e.code === OWNER_NODE_OFFLINE_CODE && e.statusCode === 403;
      },
    );

    // Main group: mentioning offline C + online B succeeds, returns skippedOfflineMentions, and filters wakeup mentions!
    const mentionB = buildCanonicalAgentKey(nodeB.peerId, 'b-agent');
    const mentionC = buildCanonicalAgentKey(nodeC.peerId, 'c-agent');
    const mainRes = await nodeA.groupChat.sendMessage({
      channelId: MAIN_GROUP_CHANNEL_ID,
      senderType: 'user',
      content: '混合 mention 测试',
      mentions: [mentionB, mentionC],
    });
    assert.deepEqual(mainRes.skippedOfflineMentions, [mentionC]);
    assert.equal(nodeA.liveWakeupMessages.length, 1);
    assert.deepEqual(nodeA.liveWakeupMessages[0].mentions, [mentionB]);

    // Unpair C -> hard wipe mirrors + watermarks + sync_ops -> Re-pair C -> full re-pull!
    nodeC.syncService.emitLocalOp({
      domain: 'agent',
      entityKey: `${nodeC.peerId}:c-hero`,
      opType: 'upsert',
      payload: {
        ownerPeerId: nodeC.peerId,
        agentId: 'c-hero',
        name: '喷火龙',
        isCoordinator: false,
        avatarPokemonId: 6,
        level: 40,
        exp: 64000,
        totalTokens: 640_000_000,
        everstone: false,
        status: 'active',
        boundSessionId: null,
        provider: 'codex',
        rev: 1,
        deletedAt: null,
      },
    });
    const link1 = await connectSyncLink(nodeA, nodeC);
    await link1.disconnect();
    assert.ok(nodeA.syncService.repository.listReplicatedAgents().some((a) => a.agentId === 'c-hero'));

    // Unpair C on A:
    nodeA.syncService.purgeUnpairedPeer(nodeC.peerId);
    assert.equal(
      nodeA.syncService.repository.listReplicatedAgents({ includeDeleted: true }).some((a) => a.ownerPeerId === nodeC.peerId),
      false,
      'Unpair must wipe all replicated_agents of peer C',
    );
    assert.equal(
      nodeA.syncService.repository.getWatermarks().some((w) => w.originPeerId === nodeC.peerId),
      false,
      'Unpair must wipe watermarks of peer C',
    );

    // Re-pair C 5 minutes later -> full dataset MUST re-pull from seq 0!
    const link2 = await connectSyncLink(nodeA, nodeC);
    await link2.disconnect();
    assert.ok(
      nodeA.syncService.repository.listReplicatedAgents().some((a) => a.agentId === 'c-hero'),
      'Re-pairing peer C must re-pull full dataset cleanly',
    );
  });

  it('Red Line 8: Cross-node proxy write syncOp 0ms idempotent receipt & 0ms disconnect runtime offline greyout', async () => {
    const nodeA = createTestNode({ peerId: 'node-px-a', name: 'A' });
    const nodeB = createTestNode({ peerId: 'node-px-b', name: 'B' });

    // Start a real HTTP server representing Node B's POST /api/agents returning `{ ok: true, syncOp }`.
    const remoteServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/agents') {
        const { op: syncOp } = nodeB.syncService.emitLocalOp({
          domain: 'agent',
          entityKey: `${nodeB.peerId}:b-instant`,
          opType: 'upsert',
          payload: {
            ownerPeerId: nodeB.peerId,
            agentId: 'b-instant',
            name: '极速可达鸭',
            isCoordinator: false,
            avatarPokemonId: 54,
            level: 1,
            exp: 0,
            totalTokens: 0,
            everstone: false,
            status: 'active',
            boundSessionId: null,
            provider: 'agy',
            rev: 1,
            deletedAt: null,
          },
        });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, agent: { id: 'b-instant' }, syncOp }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => remoteServer.listen(0, '127.0.0.1', resolve));
    const remotePort = (remoteServer.address() as { port: number }).port;

    const storedB: StoredRemoteNode = {
      id: nodeB.peerId,
      peerId: nodeB.peerId,
      name: 'B',
      platform: 'darwin',
      url: `http://127.0.0.1:${remotePort}`,
      token: 'tok-b',
      insecureTls: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const proxyApp = express();
    proxyApp.use(
      '/api/nodes/:nodeId/proxy',
      createNodeHttpProxyRouter(
        {
          getStoredNodeById: (id: string) => (id === nodeB.peerId ? storedB : undefined),
          markNodeStatus: () => undefined,
        } as unknown as import('@/modules/nodes/index.js').NodesService,
        {
          getOnSyncOpsReceived: () => (ops) => {
            nodeA.syncService.applySyncOps(ops, { isReplay: false });
          },
        },
      ),
    );
    const proxyServer = http.createServer(proxyApp);
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxyServer.address() as { port: number }).port;

    try {
      const responsePayload = await new Promise<{ status: number; body: { ok: boolean; syncOp: SyncOpRecord } }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: proxyPort,
            path: `/api/nodes/${nodeB.peerId}/proxy/api/agents`,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
              });
            });
          },
        );
        req.on('error', reject);
        req.write(JSON.stringify({ name: '极速可达鸭' }));
        req.end();
      });

      assert.equal(responsePayload.status, 201);
      // 0ms local visibility BEFORE HTTP response even needed WS sync!
      const replicatedImmediately = nodeA.syncService.repository
        .listReplicatedAgents()
        .find((a) => a.ownerPeerId === nodeB.peerId && a.agentId === 'b-instant');
      assert.ok(replicatedImmediately, 'Proxy write receipt MUST populate local mirror synchronously');
      const seqAfterProxy = nodeA.syncService.getLocalChangeSeq();

      // Now the exact same syncOp arrives again via `/ws/group-sync` -> strictly idempotent, ZERO local_change_seq bump!
      const dupApply = nodeA.syncService.applySyncOps([responsePayload.body.syncOp], { isReplay: false });
      assert.equal(dupApply.appliedOps.length, 0, 'Duplicate WS live_op must be skipped silently');
      assert.equal(nodeA.syncService.getLocalChangeSeq(), seqAfterProxy, 'Duplicate live_op must NOT bump local_change_seq');

      // 0ms disconnect runtime greyout while replicated mirror stays 100% readable:
      pairNodes(nodeA, nodeB);
      const link = await connectSyncLink(nodeA, nodeB);
      assert.equal(nodeA.onlinePeers.has(nodeB.peerId), true);
      await link.disconnect();
      assert.equal(nodeA.onlinePeers.has(nodeB.peerId), false, 'WS disconnect must mark peer offline at 0ms');
      assert.ok(
        nodeA.markStatusCalls.some((c) => c.peerId === nodeB.peerId && c.status === 'offline'),
        'markNodeStatus(offline) must fire immediately on WS close',
      );
      assert.ok(
        nodeA.syncService.repository.listReplicatedAgents().some((a) => a.agentId === 'b-instant'),
        'Replicated agent mirror must stay intact after peer disconnects',
      );
    } finally {
      remoteServer.close();
      proxyServer.close();
    }
  });
});

describe('v3.0.0 Phase 1 Code Review Regression Suite (P0 #1-#3 & P1 #4-#8)', () => {
  const tempDirs: string[] = [];
  const dbs: Database.Database[] = [];

  afterEach(() => {
    for (const db of dbs.splice(0)) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('CR-P0 #1/#2/#3 + P1 #8: in-place v2.10 migration handles real FK child tables, nodes.json alias normalization (zero rewrite on reboot), orphan IM bindings, and seeds historical messages for peer recovery', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-cr-p0-mig-'));
    tempDirs.push(dir);

    const selfPeerId = 'node-mac-p0-001';
    const remotePeerId = 'node-win-p0-002';
    const nodesFilePath = path.join(dir, 'nodes.json');

    // Legacy v2.10 nodes.json with old non-peerId `id: "node-win-legacy"` -> `peerId: remotePeerId`.
    fs.writeFileSync(
      nodesFilePath,
      JSON.stringify(
        {
          selfId: selfPeerId,
          localName: 'MacBook-Pro',
          nodes: [
            {
              id: 'node-win-legacy',
              peerId: remotePeerId,
              name: 'Win工作机',
              url: 'http://10.0.0.2:3001',
              token: 'tok-win',
              insecureTls: false,
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    const db = createV3Db();
    dbs.push(db);
    db.exec(
      `CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, last_login DATETIME, is_active BOOLEAN DEFAULT 1, git_name TEXT, git_email TEXT, has_completed_onboarding BOOLEAN DEFAULT 0);`,
    );
    db.pragma('foreign_keys = ON');

    // Seed legacy v2.10 project WITH real FK child tables (repos, sessions, checklist, artifacts)!
    db.prepare(
      `INSERT INTO workbench_tasks (node_id, id, title, status, priority, sort_order, description, assignee_node_id, assignee_agent_id)
       VALUES ('local', 'proj-fk-1', '带外键子表的老项目', 'in_progress', 'high', 1, 'desc', 'node-win-legacy', 'win-eng')`,
    ).run();
    db.prepare(
      `INSERT INTO workbench_task_repos (node_id, task_id, repo_name) VALUES ('local', 'proj-fk-1', 'friday')`,
    ).run();
    db.prepare(
      `INSERT INTO workbench_task_sessions (node_id, task_id, provider, session_id, label)
       VALUES ('local', 'proj-fk-1', 'claude', 'sess-legacy-1', 'main')`,
    ).run();
    db.prepare(
      `INSERT INTO workbench_task_checklist (node_id, task_id, text, done, sort_order)
       VALUES ('local', 'proj-fk-1', '验证外键迁移', 0, 1)`,
    ).run();
    db.prepare(
      `INSERT INTO workbench_task_artifacts (node_id, task_id, path, label)
       VALUES ('local', 'proj-fk-1', '/tmp/report.md', '报告')`,
    ).run();

    // Seed legacy historical group_messages (including one on main group and one from old alias node).
    db.prepare(
      `INSERT INTO group_messages (msg_uid, sort_key, channel_id, sender_type, sender_name, node_id, node_name, kind, content, mentions_json, created_at)
       VALUES ('v210-hist-1', '', 'group', 'member', '老员工', 'local', 'Mac', 'chat', '老库聊天记录1', '["user:local"]', '2026-12-01T08:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO group_messages (msg_uid, sort_key, channel_id, sender_type, sender_name, node_id, node_name, kind, content, mentions_json, created_at)
       VALUES ('v210-hist-2', '', 'group', 'member', 'Win老员工', 'node-win-legacy', 'Win', 'chat', '老库聊天记录2', '["agent:local:_friday"]', '2026-12-01T08:01:00.000Z')`,
    ).run();

    // Seed orphan IM bindings & bridge settings referencing legacy channel IDs NOT present in group_channels!
    db.prepare(
      `INSERT INTO im_channel_bindings (platform, friday_channel_id, friday_channel_title, friday_channel_kind, external_chat_id)
       VALUES ('feishu', 'dm:agent:node-win-legacy:win-eng__user:local', 'Win单聊', 'dm', 'oc_orphan_dm')`,
    ).run();
    db.prepare(
      `INSERT INTO im_channel_bindings (platform, friday_channel_id, friday_channel_title, friday_channel_kind, external_chat_id)
       VALUES ('feishu', 'project:local:orphan-proj', '孤儿项目群', 'project', 'oc_orphan_proj')`,
    ).run();
    db.prepare(
      `INSERT OR REPLACE INTO im_bridge_settings (platform, p2p_target_channel_id)
       VALUES ('feishu', 'dm:agent:local:_friday__user:local')`,
    ).run();

    // Run migration #1 while foreign_keys = ON!
    const report1 = migrateV210ToV300({ db, nodesFilePath });
    assert.equal(report1.alreadyMigrated, false);
    assert.equal(report1.nodesFileUpdated, true);
    assert.equal(report1.seededTasks, 1, 'FK-referenced project MUST migrate and seed into replicated_tasks');
    assert.equal(report1.seededMessages, 2, 'Historical group_messages MUST be seeded into sync_ops');
    assert.equal(report1.rewrittenImBindings, 3, 'Orphan IM bindings & bridge settings MUST be rewritten');

    // Verify FK pragma restored to ON and zero FK violations!
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
    assert.deepEqual(db.pragma('foreign_key_check'), []);

    // Verify all FK child tables moved to selfPeerId cleanly!
    const migratedTask = db
      .prepare('SELECT node_id, assignee_node_id FROM workbench_tasks WHERE id = ?')
      .get('proj-fk-1') as { node_id: string; assignee_node_id: string };
    assert.equal(migratedTask.node_id, selfPeerId);
    assert.equal(migratedTask.assignee_node_id, remotePeerId);
    const repoRow = db
      .prepare('SELECT node_id FROM workbench_task_repos WHERE task_id = ?')
      .get('proj-fk-1') as { node_id: string };
    assert.equal(repoRow.node_id, selfPeerId);

    // Verify orphan IM bindings & bridge settings rewritten to canonical IDs!
    const expectedOrphanDm = buildCanonicalDmChannelId(
      USER_GLOBAL_ID,
      buildCanonicalAgentKey(remotePeerId, 'win-eng'),
    );
    const expectedOrphanProj = computeDeterministicProjectChannelId(selfPeerId, 'orphan-proj');
    const expectedP2p = buildCanonicalDmChannelId(
      USER_GLOBAL_ID,
      buildCanonicalAgentKey(selfPeerId, '_friday'),
    );
    const imBindings = db
      .prepare('SELECT friday_channel_id, external_chat_id FROM im_channel_bindings ORDER BY id ASC')
      .all() as Array<{ friday_channel_id: string; external_chat_id: string }>;
    assert.equal(imBindings[0].friday_channel_id, expectedOrphanDm);
    assert.equal(imBindings[1].friday_channel_id, expectedOrphanProj);
    const imSettings = db
      .prepare('SELECT p2p_target_channel_id FROM im_bridge_settings LIMIT 1')
      .get() as { p2p_target_channel_id: string };
    assert.equal(imSettings.p2p_target_channel_id, expectedP2p);

    // Verify nodes.json normalized and 2nd run does NOT rewrite nodes.json at all!
    const normalizedNodes = JSON.parse(fs.readFileSync(nodesFilePath, 'utf8')) as {
      selfId: string;
      nodes: Array<{ id: string; peerId: string }>;
    };
    assert.equal(normalizedNodes.nodes[0].id, remotePeerId);
    const mtimeBeforeReboot = fs.statSync(nodesFilePath).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    const report2 = migrateV210ToV300({ db, nodesFilePath });
    assert.equal(report2.alreadyMigrated, true);
    assert.equal(report2.nodesFileUpdated, false);
    assert.equal(fs.statSync(nodesFilePath).mtimeMs, mtimeBeforeReboot, 'Reboot must NOT rewrite nodes.json');

    // Verify seeded historical v2.10 messages sync cleanly to a wiped/fresh peer!
    const freshPeer = createTestNode({ peerId: remotePeerId, name: 'FreshWin' });
    dbs.push(freshPeer.db);
    tempDirs.push(freshPeer.dir);
    const migratedSyncRepo = createSyncRepository(() => db);
    const opsForPeer = migratedSyncRepo.getOpsMissingForPeer([]);
    const applyRes = freshPeer.syncService.applySyncOps(opsForPeer, { isReplay: true });
    assert.ok(applyRes.appliedOps.length > 0);
    const recoveredMsgs = freshPeer.groupChat.repository.listMessages({ channelId: MAIN_GROUP_CHANNEL_ID }).messages;
    assert.deepEqual(
      recoveredMsgs.map((m) => m.msgUid),
      ['v210-hist-1', 'v210-hist-2'],
    );
    assert.equal(recoveredMsgs[0].nodeId, selfPeerId);
    assert.equal(recoveredMsgs[1].nodeId, remotePeerId);
  });

  it('CR-P1 #4 & #5: online 3-node sync_batch relay (C -> A -> online B), multi-round hasMore -> sync_pull pagination, and sync_batch borrowed agent cleanup via onOpsApplied', async () => {
    const nodeA = createTestNode({ peerId: 'node-relay-a', name: 'NodeA' });
    const nodeB = createTestNode({ peerId: 'node-relay-b', name: 'NodeB' });
    const nodeC = createTestNode({ peerId: 'node-relay-c', name: 'NodeC' });
    dbs.push(nodeA.db, nodeB.db, nodeC.db);
    tempDirs.push(nodeA.dir, nodeB.dir, nodeC.dir);

    pairNodes(nodeA, nodeB);
    pairNodes(nodeA, nodeC);

    // Track remote agent archive/delete cleanup via `onOpsApplied` on B (simulating `server/index.ts` hook).
    const cleanedRemoteAgentsOnB: Array<{ peerId: string; agentId: string; isReplay: boolean }> = [];
    nodeB.syncService.onOpsApplied((ops, meta) => {
      for (const op of ops) {
        if (op.domain === 'agent' && op.opType === 'delete') {
          cleanedRemoteAgentsOnB.push({
            peerId: op.originPeerId,
            agentId: String(op.payload.agentId ?? ''),
            isReplay: meta.isReplay,
          });
        }
      }
    });

    // While C is offline, C generates 7 ops (6 messages + 1 agent delete) -> exceeds 2x2=4 batch cap to test hasMore/sync_pull!
    for (let i = 1; i <= 6; i += 1) {
      await nodeC.groupChat.sendMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member',
        senderName: 'C-Worker',
        content: `分页接力消息-${i}`,
      });
    }
    nodeC.syncService.emitLocalOp({
      domain: 'agent',
      entityKey: `${nodeC.peerId}:c-deleted-eng`,
      opType: 'delete',
      payload: {
        ownerPeerId: nodeC.peerId,
        agentId: 'c-deleted-eng',
        rev: 2,
        deletedAt: new Date().toISOString(),
      },
      suppressLiveWakeup: true,
    });

    // Create A's single sync manager serving BOTH online B (outbound) AND incoming C (inbound with small batch cap)!
    const [wsAtoB, wsBtoA] = createFakeWsPair();
    const [wsAtoC, wsCtoA] = createFakeWsPair();

    const mgrA = nodeA.createSyncManager(
      (url) => {
        if (url.includes(nodeB.peerId)) return wsAtoB as unknown as WsWebSocket;
        return wsAtoC as unknown as WsWebSocket;
      },
      { replayBatchSize: 2, maxReplayBatchesPerRound: 2 },
    );
    const mgrB = nodeB.createSyncManager(undefined, { replayBatchSize: 2, maxReplayBatchesPerRound: 2 });
    const mgrC = nodeC.createSyncManager(undefined, { replayBatchSize: 2, maxReplayBatchesPerRound: 2 });

    // Step 1: Connect A <-> B first (C is still offline).
    mgrB.handleSyncConnection(wsBtoA as unknown as WsWebSocket);
    nodeA.pairedPeers.delete(nodeC.peerId);
    mgrA.start();
    wsAtoB.emit('open');
    await flushMicrotasks(20);
    assert.equal(nodeA.onlinePeers.has(nodeB.peerId), true);

    // Step 2: Now C connects inbound to A while A <-> B stays continuously online!
    mgrC.start();
    mgrA.handleSyncConnection(wsAtoC as unknown as WsWebSocket);
    const mgrCOut = nodeC.createSyncManager(() => wsCtoA as unknown as WsWebSocket, {
      replayBatchSize: 2,
      maxReplayBatchesPerRound: 2,
    });
    mgrCOut.start();
    wsCtoA.emit('open');
    await flushMicrotasks(40);

    try {
      // All 6 messages from C MUST have paged across `hasMore: true` -> `sync_pull` onto A AND relayed live as `sync_batch` onto online B!
      const msgsOnA = nodeA.groupChat.repository.listMessages({ channelId: MAIN_GROUP_CHANNEL_ID, limit: 20 }).messages;
      const msgsOnB = nodeB.groupChat.repository.listMessages({ channelId: MAIN_GROUP_CHANNEL_ID, limit: 20 }).messages;
      assert.equal(msgsOnA.length, 6, 'A must pull all 6 paginated ops from C via hasMore -> sync_pull');
      assert.equal(msgsOnB.length, 6, 'Online B must receive all 6 relayed sync_batch ops from A immediately');

      // Zero live wakeups on B because relayed `sync_batch` MUST stay `isReplay: true`!
      assert.equal(nodeB.liveWakeupMessages.length, 0, 'Relayed sync_batch must NEVER trigger live PTY wakeups on B');

      // `onOpsApplied` MUST have fired on B for C's agent delete delivered via `sync_batch`!
      assert.equal(cleanedRemoteAgentsOnB.length, 1);
      assert.deepEqual(cleanedRemoteAgentsOnB[0], {
        peerId: nodeC.peerId,
        agentId: 'c-deleted-eng',
        isReplay: true,
      });
    } finally {
      mgrA.stop();
      mgrB.stop();
      mgrC.stop();
      mgrCOut.stop();
    }
  });

  it('CR-P1 #6: deleting and recreating a task with the same taskId allocates a fresh UUIDv4 channelId (never reuses tombstoned channelId)', async () => {
    const nodeA = createTestNode({ peerId: 'node-task-reuse-a', name: 'NodeA' });
    dbs.push(nodeA.db);
    tempDirs.push(nodeA.dir);

    const tasksService = createTasksService({
      workbenchRoot: nodeA.dir,
      repository: nodeA.tasksDb,
      agentsRepository: nodeA.agentsDb,
      syncService: nodeA.syncService,
      getSelfPeerId: () => nodeA.peerId,
      getFindProjectChannelId: () => (ownerPeerId, projectId) =>
        nodeA.groupChat.repository.findProjectChannel(ownerPeerId, projectId)?.id ?? null,
      getEnsureProjectGroupChannel: () => (input) => nodeA.groupChat.ensureProjectGroupChannel(input),
      broadcast: () => undefined,
    });

    await tasksService.createTask({ id: 'same-slug-proj', title: '第一版项目' });
    const firstChannel = nodeA.groupChat.ensureProjectGroupChannel({
      projectId: 'same-slug-proj',
      projectNodeId: nodeA.peerId,
      projectTitle: '第一版项目',
      members: [],
    }).channel;
    await tasksService.updateTask('same-slug-proj', { title: '第一版项目-更新' });
    const repBeforeDelete = nodeA.syncService.repository
      .listReplicatedTasks({ ownerPeerIds: [nodeA.peerId] })
      .find((t) => t.taskId === 'same-slug-proj');
    assert.equal(repBeforeDelete?.channelId, firstChannel.id);

    // Delete task -> tombstones replicated_tasks AND project channel!
    await tasksService.deleteTask('same-slug-proj');

    // Recreate task with the EXACT same slug -> MUST NOT reuse tombstoned `firstChannel.id`!
    await tasksService.createTask({ id: 'same-slug-proj', title: '全新重建项目' });
    const repAfterRecreate = nodeA.syncService.repository
      .listReplicatedTasks({ ownerPeerIds: [nodeA.peerId] })
      .find((t) => t.taskId === 'same-slug-proj');
    assert.equal(repAfterRecreate?.channelId, null, 'Recreated task must not resurrect tombstoned channelId');

    const secondChannel = nodeA.groupChat.ensureProjectGroupChannel({
      projectId: 'same-slug-proj',
      projectNodeId: nodeA.peerId,
      projectTitle: '全新重建项目',
      members: [],
    }).channel;
    assert.notEqual(secondChannel.id, firstChannel.id, 'Recreated project channel must get a brand-new UUIDv4');
  });

  it('CR-P1 #7: nodes.proxy streams >2MB JSON write responses verbatim without truncation', async () => {
    const bigPayloadText = 'x'.repeat(2_200_000); // > 2 MB (> MAX_SYNC_OP_INSPECT_BYTES)
    const expectedJson = JSON.stringify({ ok: true, big: bigPayloadText });

    const remoteApp = express();
    remoteApp.post('/api/big-write', (_req, res) => {
      res.status(200).setHeader('Content-Type', 'application/json').send(expectedJson);
    });
    const remoteServer = http.createServer(remoteApp);
    await new Promise<void>((resolve) => remoteServer.listen(0, '127.0.0.1', resolve));
    const remotePort = (remoteServer.address() as { port: number }).port;

    const storedNode: StoredRemoteNode = {
      id: 'node-big-remote',
      peerId: 'node-big-remote',
      name: 'BigRemote',
      url: `http://127.0.0.1:${remotePort}`,
      token: 'tok-big',
      insecureTls: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const proxyApp = express();
    proxyApp.use(
      '/api/nodes/:nodeId/proxy',
      createNodeHttpProxyRouter(
        {
          getStoredNodeById: (id: string) => (id === storedNode.id ? storedNode : undefined),
          markNodeStatus: () => true,
        } as unknown as import('@/modules/nodes/index.js').NodesService,
        {
          getOnSyncOpsReceived: () => () => undefined,
        },
      ),
    );
    const proxyServer = http.createServer(proxyApp);
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxyServer.address() as { port: number }).port;

    try {
      const received = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: proxyPort,
            path: `/api/nodes/${storedNode.id}/proxy/api/big-write`,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
          },
        );
        req.on('error', reject);
        req.end('{}');
      });

      assert.equal(received.status, 200);
      assert.equal(received.body.length, expectedJson.length, '>2MB JSON response must NOT be truncated');
      assert.equal(JSON.parse(received.body).big.length, bigPayloadText.length);
    } finally {
      remoteServer.close();
      proxyServer.close();
    }
  });

  it('CR-P1 #8: idempotent markRead emits zero redundant sync_ops, offline DM throws 403 BEFORE creating channel, and blob ready tracks changedChannels for sinceSeq catch-up', async () => {
    const nodeA = createTestNode({ peerId: 'node-guard-a', name: 'NodeA' });
    const nodeB = createTestNode({ peerId: 'node-guard-b', name: 'NodeB' });
    dbs.push(nodeA.db, nodeB.db);
    tempDirs.push(nodeA.dir, nodeB.dir);
    pairNodes(nodeA, nodeB);
    // Keep nodeB offline!

    // 1. Duplicate markRead emits ZERO redundant sync_ops!
    await nodeA.groupChat.sendMessage({
      channelId: MAIN_GROUP_CHANNEL_ID,
      senderType: 'member',
      senderName: 'Worker',
      content: '已读幂等测试',
    });
    const firstRead = nodeA.groupChat.markRead({ channelId: MAIN_GROUP_CHANNEL_ID });
    assert.ok(firstRead.syncOp, 'First markRead advancing cursor must emit syncOp');
    const opsCountAfterFirstRead = (
      nodeA.db.prepare('SELECT COUNT(*) AS cnt FROM sync_ops').get() as { cnt: number }
    ).cnt;

    const secondRead = nodeA.groupChat.markRead({ channelId: MAIN_GROUP_CHANNEL_ID });
    assert.equal(secondRead.syncOp, undefined, 'Repeated markRead on already-read channel must NOT emit redundant syncOp');
    const opsCountAfterSecondRead = (
      nodeA.db.prepare('SELECT COUNT(*) AS cnt FROM sync_ops').get() as { cnt: number }
    ).cnt;
    assert.equal(opsCountAfterSecondRead, opsCountAfterFirstRead);

    // 2. Sending DM to offline peer via toNodeId/toAgentId rejects 403 BEFORE persisting any DM channel!
    const channelsBefore = nodeA.groupChat.repository.listChannels().length;
    await assert.rejects(
      () =>
        nodeA.groupChat.sendMessage({
          toNodeId: nodeB.peerId,
          toAgentId: 'offline-dev',
          senderType: 'user',
          content: '给离线节点发单聊',
        }),
      (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === OWNER_NODE_OFFLINE_CODE,
    );
    assert.equal(
      nodeA.groupChat.repository.listChannels().length,
      channelsBefore,
      'Offline DM rejection must happen BEFORE creating or persisting DM channel',
    );

    // 3. Blob ready associates real `changedChannels` on both `recordBlobReady` and `getChangesSince(sinceSeq)`!
    const fakeSha = 'a'.repeat(64);
    nodeA.groupChat.repository.insertMessage({
      msgUid: 'blob-msg-1',
      sortKey: '0000000000100_0000_x:ep:1',
      channelId: MAIN_GROUP_CHANNEL_ID,
      senderType: 'member',
      senderName: 'Worker',
      nodeId: nodeB.peerId,
      kind: 'chat',
      content: '带图消息',
      attachments: [
        {
          kind: 'image',
          name: 'pic.png',
          filename: 'pic.png',
          url: `/api/sync/blobs/${fakeSha}`,
          blobUrl: `/api/sync/blobs/${fakeSha}`,
          mimeType: 'image/png',
          sha256: fakeSha,
        },
      ],
    });
    const seqBeforeBlob = nodeA.syncService.getLocalChangeSeq();
    const recorded = nodeA.syncService.repository.recordBlobReady(fakeSha);
    assert.deepEqual(recorded.changedChannels, [MAIN_GROUP_CHANNEL_ID]);
    const changes = nodeA.syncService.getChangesSince(seqBeforeBlob);
    assert.ok(changes.domains.includes('blob'));
    assert.ok(changes.changedChannels.includes(MAIN_GROUP_CHANNEL_ID));
  });

  it('E2E-P0: migrateV210ToV300 respects FRIDAY_SELF_NODE_ID when legacy nodes.json has no selfId (zero phantom random peerId or DM split)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-e2e-p0-env-selfid-'));
    tempDirs.push(dir);
    const nodesFilePath = path.join(dir, 'nodes.json');
    const fixedEnvPeerId = 'node-env-fixed';
    const remotePeerId = 'node-win-peer-01';

    // Legacy v2.10 nodes.json WITHOUT `selfId`!
    fs.writeFileSync(
      nodesFilePath,
      JSON.stringify(
        {
          localName: 'Win-E2E-Box',
          nodes: [
            {
              id: 'node-win-alias',
              peerId: remotePeerId,
              name: 'PeerNode',
              url: 'http://127.0.0.1:39002',
              token: 'tok-peer',
              insecureTls: false,
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    const db = createV3Db();
    dbs.push(db);
    db.exec(
      `CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, last_login DATETIME, is_active BOOLEAN DEFAULT 1, git_name TEXT, git_email TEXT, has_completed_onboarding BOOLEAN DEFAULT 0);`,
    );
    db.pragma('foreign_keys = ON');

    db.prepare(
      `INSERT INTO workbench_agents (id, node_id, name, is_coordinator, provider, status)
       VALUES ('dev-1', 'local', '工程1号', 0, 'claude', 'active')`,
    ).run();
    db.prepare(
      `INSERT INTO workbench_tasks (node_id, id, title, status, priority, sort_order, description)
       VALUES ('local', 'proj-env-1', '环境节点ID测试项目', 'in_progress', 'high', 1, 'desc')`,
    ).run();
    db.prepare(
      `INSERT INTO group_channels (id, kind, title, participants_json)
       VALUES ('dm:agent:local:dev-1__user:local', 'dm', '工程1号', '[{"key":"user:local","kind":"user","nodeId":"local","label":"我"},{"key":"agent:local:dev-1","kind":"task","nodeId":"local","agentId":"dev-1","label":"工程1号"}]')`,
    ).run();
    db.prepare(
      `INSERT INTO group_messages (msg_uid, sort_key, channel_id, sender_type, sender_name, node_id, node_name, agent_id, kind, content, created_at)
       VALUES ('env-msg-1', '', 'dm:agent:local:dev-1__user:local', 'member', '工程1号', 'local', 'Win-E2E-Box', 'dev-1', 'chat', '迁移前DM消息', '2026-12-01T09:00:00.000Z')`,
    ).run();

    const prevEnv = process.env.FRIDAY_SELF_NODE_ID;
    process.env.FRIDAY_SELF_NODE_ID = fixedEnvPeerId;
    try {
      const report = migrateV210ToV300({ db, nodesFilePath });
      assert.equal(report.alreadyMigrated, false);
      assert.equal(report.selfPeerId, fixedEnvPeerId);
      assert.equal(report.nodesFileUpdated, true);

      // Persisted nodes.json must now carry `selfId === node-env-fixed`.
      const writtenNodes = JSON.parse(fs.readFileSync(nodesFilePath, 'utf8')) as {
        selfId?: string;
        nodes: Array<{ id: string; peerId: string }>;
      };
      assert.equal(writtenNodes.selfId, fixedEnvPeerId);
      assert.equal(writtenNodes.nodes[0].id, remotePeerId);

      // Every migrated table & sync_ops origin must belong strictly to `node-env-fixed` (zero random phantom peerId!).
      const taskRow = db
        .prepare('SELECT node_id FROM workbench_tasks WHERE id = ?')
        .get('proj-env-1') as { node_id: string };
      assert.equal(taskRow.node_id, fixedEnvPeerId);

      const agentRow = db
        .prepare('SELECT node_id FROM workbench_agents WHERE id = ?')
        .get('dev-1') as { node_id: string };
      assert.equal(agentRow.node_id, fixedEnvPeerId);

      const expectedDmId = buildCanonicalDmChannelId(
        USER_GLOBAL_ID,
        buildCanonicalAgentKey(fixedEnvPeerId, 'dev-1'),
      );
      const dmChannels = db
        .prepare("SELECT id FROM group_channels WHERE kind = 'dm'")
        .all() as Array<{ id: string }>;
      assert.deepEqual(
        dmChannels.map((c) => c.id),
        [expectedDmId],
      );

      const msgRow = db
        .prepare('SELECT channel_id, node_id FROM group_messages WHERE msg_uid = ?')
        .get('env-msg-1') as { channel_id: string; node_id: string };
      assert.equal(msgRow.channel_id, expectedDmId);
      assert.equal(msgRow.node_id, fixedEnvPeerId);

      const distinctOrigins = db
        .prepare('SELECT DISTINCT origin_peer_id FROM sync_ops')
        .all() as Array<{ origin_peer_id: string }>;
      assert.deepEqual(
        distinctOrigins.map((o) => o.origin_peer_id),
        [fixedEnvPeerId],
      );
    } finally {
      if (prevEnv === undefined) {
        delete process.env.FRIDAY_SELF_NODE_ID;
      } else {
        process.env.FRIDAY_SELF_NODE_ID = prevEnv;
      }
    }
  });

  it('v3.0.1: blocks orphan unpaired peer DMs across all key formats, deduplicates duplicate DMs, and purgeUnpairedPeer cleans legacy keys', () => {
    const nodeA = createTestNode({ peerId: 'peer-mac-v301', name: 'MacBook' });
    const nodeB = createTestNode({ peerId: 'peer-win-v301', name: 'WinBox' });
    dbs.push(nodeA.db, nodeB.db);
    pairNodes(nodeA, nodeB);

    const orphanPeerId = 'peer-old-unpaired-999';

    // 1. Seed orphan DMs in all legacy/canonical forms: agent:, session:, task:, and participants-only.
    const orphanAgentDm = buildCanonicalDmChannelId(USER_GLOBAL_ID, buildCanonicalAgentKey(orphanPeerId, '_friday'));
    const orphanSessionDm = `dm:session:${orphanPeerId}:_friday:sess-old__${USER_GLOBAL_ID}`;
    const orphanTaskDm = `dm:task:${orphanPeerId}:_friday__${USER_GLOBAL_ID}`;
    const orphanParticipantDm = `dm:custom-orphan__${USER_GLOBAL_ID}`;

    for (const [id, participants] of [
      [
        orphanAgentDm,
        [
          { key: USER_GLOBAL_ID, kind: 'user' as const, nodeId: nodeA.peerId, label: '我' },
          { key: buildCanonicalAgentKey(orphanPeerId, '_friday'), kind: 'task' as const, nodeId: orphanPeerId, agentId: '_friday', label: '旧总控' },
        ],
      ],
      [
        orphanSessionDm,
        [
          { key: USER_GLOBAL_ID, kind: 'user' as const, nodeId: nodeA.peerId, label: '我' },
          { key: `session:${orphanPeerId}:_friday:sess-old`, kind: 'task' as const, nodeId: orphanPeerId, taskId: '_friday', sessionId: 'sess-old', label: '旧总控' },
        ],
      ],
      [
        orphanTaskDm,
        [
          { key: USER_GLOBAL_ID, kind: 'user' as const, nodeId: nodeA.peerId, label: '我' },
          { key: `task:${orphanPeerId}:_friday`, kind: 'task' as const, nodeId: orphanPeerId, taskId: '_friday', label: '旧总控' },
        ],
      ],
      [
        orphanParticipantDm,
        [
          { key: USER_GLOBAL_ID, kind: 'user' as const, nodeId: nodeA.peerId, label: '我' },
          { key: 'custom-orphan', kind: 'task' as const, nodeId: orphanPeerId, agentId: 'old-bot', label: '孤儿Bot' },
        ],
      ],
    ] as const) {
      nodeA.groupChat.repository.upsertChannel({
        id,
        kind: 'dm',
        title: '旧孤儿私聊',
        participants: [...participants],
      });
      nodeA.groupChat.repository.insertMessage({
        msgUid: `msg-${id}`,
        sortKey: `0000000000100_0000_${id}`,
        channelId: id,
        senderType: 'member',
        senderName: '旧总控',
        nodeId: orphanPeerId,
        kind: 'chat',
        content: '孤儿未读消息',
      });
    }

    // 2. Seed duplicate DMs for a VALID paired peer's agent (canonical `dm:agent:` + legacy `dm:session:` pointing to same replicated agent).
    const winAgentOp = nodeB.syncService.emitLocalOp({
      domain: 'agent',
      entityKey: `${nodeB.peerId}:friday-win`,
      opType: 'upsert',
      payload: {
        ownerPeerId: nodeB.peerId,
        agentId: 'friday-win',
        name: '创世神·Win',
        isCoordinator: true,
        provider: 'agy',
        status: 'active',
        boundSessionId: 'sess-win-friday',
      },
      suppressLiveWakeup: true,
    });
    nodeA.syncService.applySyncOps([winAgentOp.op], { isReplay: true });
    const canonicalWinDm = buildCanonicalDmChannelId(
      USER_GLOBAL_ID,
      buildCanonicalAgentKey(nodeB.peerId, 'friday-win'),
    );
    const legacySessionWinDm = `dm:session:${nodeB.peerId}:_friday:sess-win-friday__${USER_GLOBAL_ID}`;

    nodeA.groupChat.repository.upsertChannel({
      id: canonicalWinDm,
      kind: 'dm',
      title: '创世神·Win',
      participants: [
        { key: USER_GLOBAL_ID, kind: 'user', nodeId: nodeA.peerId, label: '我' },
        { key: buildCanonicalAgentKey(nodeB.peerId, 'friday-win'), kind: 'task', nodeId: nodeB.peerId, agentId: 'friday-win', label: '创世神·Win' },
      ],
    });
    nodeA.groupChat.repository.upsertChannel({
      id: legacySessionWinDm,
      kind: 'dm',
      title: '创世神·Win (旧)',
      participants: [
        { key: USER_GLOBAL_ID, kind: 'user', nodeId: nodeA.peerId, label: '我' },
        { key: `session:${nodeB.peerId}:_friday:sess-win-friday`, kind: 'task', nodeId: nodeB.peerId, taskId: '_friday', sessionId: 'sess-win-friday', label: '创世神·Win' },
      ],
    });
    nodeA.groupChat.repository.insertMessage({
      msgUid: 'msg-win-canonical-1',
      sortKey: '0000000000200_0000_win:1',
      channelId: canonicalWinDm,
      senderType: 'member',
      senderName: '创世神·Win',
      nodeId: nodeB.peerId,
      agentId: 'friday-win',
      kind: 'chat',
      content: '较早规范私聊消息',
    });
    nodeA.groupChat.repository.insertMessage({
      msgUid: 'msg-win-legacy-2',
      sortKey: '0000000000300_0000_win:2',
      channelId: legacySessionWinDm,
      senderType: 'member',
      senderName: '创世神·Win',
      nodeId: nodeB.peerId,
      agentId: 'friday-win',
      kind: 'chat',
      content: '最新旧格式私聊消息',
    });

    // 3. listChannels() must exclude ALL orphan peer DMs and collapse duplicate Win DMs into a single canonical entry.
    const listed = nodeA.groupChat.listChannels();
    const dmChannels = listed.channels.filter((ch) => ch.kind === 'dm');
    assert.deepEqual(
      dmChannels.map((ch) => ch.id),
      [canonicalWinDm],
      'orphan unpaired peer DMs must be hidden and duplicate DMs for same (peerId, agentId) must collapse to canonical DM',
    );
    assert.equal(dmChannels[0].lastMessagePreview, '最新旧格式私聊消息');
    assert.equal(dmChannels[0].unreadCount, 1, 'canonical DM keeps its own clearable unread count without phantom legacy unread');
    assert.equal(listed.totalUnreadCount, 1);

    // 4. getUserUnreadCount() excludes orphan unpaired peer DMs and matches deduplicated listChannels().totalUnreadCount.
    assert.equal(nodeA.groupChat.getUserUnreadCount(), 1);
    nodeA.groupChat.markRead({ channelId: canonicalWinDm });
    assert.equal(nodeA.groupChat.getUserUnreadCount(), 0);
    assert.equal(nodeA.groupChat.listChannels().totalUnreadCount, 0);

    // 5. purgeUnpairedPeer(orphanPeerId) removes agent:, session:, task:, AND participants_json orphan DMs from SQLite.
    const purged = nodeA.syncService.repository.purgeUnpairedPeer(orphanPeerId);
    assert.equal(purged.purgedPeerId, orphanPeerId);
    const remainingOrphans = nodeA.db
      .prepare('SELECT id FROM group_channels WHERE id IN (?, ?, ?, ?)')
      .all(orphanAgentDm, orphanSessionDm, orphanTaskDm, orphanParticipantDm) as Array<{ id: string }>;
    assert.equal(remainingOrphans.length, 0);
  });
});
