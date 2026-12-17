import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';
import { WebSocketServer } from 'ws';

import {
  buildCanonicalAgentKey,
  buildCanonicalDmChannelId,
  CHANNEL_READ_ONLY_OVERSIGHT_CODE,
  USER_GLOBAL_ID,
} from '@shared/sync-contract.js';
import { getOrCreateLocalDispatchToken } from '@/modules/auth/index.js';
import {
  createGroupChatRepository,
  createWorkbenchAgentsRepository,
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  SYNC_V3_TABLES_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import {
  createGroupChatCoordinator,
  createGroupChatRouter,
  createGroupChatService,
  createGroupChatSyncManager,
  DEFAULT_MAX_AGENT_DM_HOPS,
  isAgentToAgentDm,
  isDmWriteBlockedByOfflinePeer,
  MAIN_GROUP_CHANNEL_ID,
  OWNER_TASK_ID,
  resolveDmCounterpartPeerId,
  resolveDmWakeTargets,
} from '@/modules/group-chat/index.js';
import { createNodesService, type StoredRemoteNode } from '@/modules/nodes/index.js';
import { createSyncRepository, createSyncService } from '@/modules/sync/index.js';
import type { WorkbenchTaskRecord } from '@/modules/tasks/index.js';
import type { DispatchManagedPtyInput, ManagedPtyStatusSnapshot } from '@/modules/websocket/index.js';
import type { GroupChannelRecord, GroupMessageRecord } from '@/shared/types.js';

function createPeerStore(peerId: string, options: { withAutoWakePauseColumns?: boolean } = {}) {
  const db = new Database(':memory:');
  db.exec(`
    ${GROUP_CHANNELS_TABLE_SCHEMA_SQL}
    ${GROUP_MESSAGES_TABLE_SCHEMA_SQL}
    ${GROUP_CURSORS_TABLE_SCHEMA_SQL}
    ${WORKBENCH_TASKS_TABLES_SCHEMA_SQL}
    ${WORKBENCH_AGENTS_TABLES_SCHEMA_SQL}
    ${SYNC_V3_TABLES_SCHEMA_SQL}
    CREATE TABLE IF NOT EXISTS app_config (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  if (options.withAutoWakePauseColumns !== false) {
    const cols = db.prepare('PRAGMA table_info(group_channels)').all() as Array<{ name: string }>;
    const names = new Set(cols.map((c) => c.name));
    if (!names.has('auto_wake_paused_at')) {
      db.exec('ALTER TABLE group_channels ADD COLUMN auto_wake_paused_at TEXT;');
    }
    if (!names.has('auto_wake_pause_reason')) {
      db.exec('ALTER TABLE group_channels ADD COLUMN auto_wake_pause_reason TEXT;');
    }
  }
  const repository = createGroupChatRepository(() => db);
  const agentsRepository = createWorkbenchAgentsRepository(() => db);
  const syncRepository = createSyncRepository(() => db);
  const syncService = createSyncService({
    getSelfPeerId: () => peerId,
    repository: syncRepository,
  });

  const readAutoWakeColumns = (channelId: string): { pausedAt: string | null; reason: string | null } => {
    const row = db
      .prepare('SELECT auto_wake_paused_at, auto_wake_pause_reason FROM group_channels WHERE id = ?')
      .get(channelId) as { auto_wake_paused_at: string | null; auto_wake_pause_reason: string | null } | undefined;
    return {
      pausedAt: row?.auto_wake_paused_at ?? null,
      reason: row?.auto_wake_pause_reason ?? null,
    };
  };

  // Attach Track 1's agreed `setChannelAutoWakePause` contract onto repository for testing full integration.
  const repoWithPause = repository as typeof repository & {
    setChannelAutoWakePause?: (channelId: string, pausedAt: string | null, reason: string | null) => GroupChannelRecord | null;
  };
  if (typeof repoWithPause.setChannelAutoWakePause !== 'function') {
    repoWithPause.setChannelAutoWakePause = (channelId, pausedAt, reason) => {
      const existing = repository.getChannelById(channelId);
      if (!existing) return null;
      db.prepare(
        `UPDATE group_channels
         SET auto_wake_paused_at = ?, auto_wake_pause_reason = ?, updated_at = ?
         WHERE id = ?`,
      ).run(pausedAt, reason, new Date().toISOString(), channelId);
      return {
        ...existing,
        autoWakePausedAt: pausedAt,
        autoWakePauseReason: reason,
      } as GroupChannelRecord;
    };
  }

  // Augment `getChannelById` when Track 1's repository hasn't yet mapped the two columns.
  const baseGetChannelById = repository.getChannelById.bind(repository);
  repository.getChannelById = (channelId: string) => {
    const ch = baseGetChannelById(channelId) as (GroupChannelRecord & {
      autoWakePausedAt?: string | null;
      autoWakePauseReason?: string | null;
    }) | null;
    if (!ch) return null;
    if (ch.autoWakePausedAt === undefined && ch.autoWakePauseReason === undefined) {
      const cols = readAutoWakeColumns(channelId);
      return {
        ...ch,
        autoWakePausedAt: cols.pausedAt,
        autoWakePauseReason: cols.reason,
      };
    }
    return ch;
  };

  return {
    db,
    peerId,
    repository,
    agentsRepository,
    syncRepository,
    syncService,
    readAutoWakeColumns,
  };
}

function makeIdleSnapshot(taskId: string, sessionId: string, agentId = taskId): ManagedPtyStatusSnapshot {
  return {
    ptyKey: `pty-${taskId}`,
    taskId,
    agentId,
    provider: 'agy',
    sessionId,
    cwd: os.tmpdir(),
    alive: true,
    attachedClients: 0,
    busy: false,
    state: 'idle',
    turnCompleted: true,
    recentOutput: '',
    lastOutputAt: new Date().toISOString(),
    lastDispatchedAt: null,
    userTypingActive: false,
    externalLockDetected: false,
    agySummary: null,
  };
}

function makeTask(id: string, title: string, sessions: WorkbenchTaskRecord['sessions'] = []): WorkbenchTaskRecord {
  const dir = path.join(os.tmpdir(), `friday-v310-track2-${id}`);
  return {
    id,
    title,
    status: 'in_progress',
    priority: 'high',
    repos: [],
    sessions,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    checklist: { done: 0, total: 0 },
    taskDir: dir,
    readmePath: path.join(dir, 'README.md'),
    files: [],
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, intervalMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.ok(predicate(), `Condition not met within ${timeoutMs}ms`);
}

async function startWsSyncServer(
  onConnection: (ws: import('ws').WebSocket) => void,
): Promise<{ server: http.Server; wss: WebSocketServer; baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  const wss = new WebSocketServer({ server, path: '/ws/group-sync' });
  wss.on('connection', (ws) => onConnection(ws));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    server,
    wss,
    baseUrl,
    close: async () => {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startExpressServer(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function createTempNodesService(selfId: string, storedNodes: StoredRemoteNode[] = []) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `friday-v310-nodes-${selfId}-`));
  const nodesFilePath = path.join(tmpDir, 'nodes.json');
  fs.writeFileSync(
    nodesFilePath,
    JSON.stringify({ selfId, nodes: storedNodes }, null, 2),
    'utf8',
  );
  const service = createNodesService({
    nodesFilePath,
    selfId,
    getLocalLanUrls: () => [],
    probeNode: async () => ({ ok: false, latencyMs: 1 }),
  });
  return {
    service,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

describe('FRIDAY v3.1.0 Track 2 — DM routing policy, 2-hop reachability, 30-turn breaker & oversight routes', () => {
  it('Red Line #10 (policy): resolves counterpart peerId from caller perspective and never blocks 3rd-party observers', () => {
    const nodeWin = 'node-win-001';
    const nodeMac = 'node-mac-002';
    const nodeXiaoxin = 'node-xx-003';
    const keyA = buildCanonicalAgentKey(nodeMac, 'eng-mac');
    const keyB = buildCanonicalAgentKey(nodeXiaoxin, 'eng-xx');

    const agentDmParticipants = [
      { key: keyA, nodeId: nodeMac },
      { key: keyB, nodeId: nodeXiaoxin },
    ];

    // Mac agent A -> Xiaoxin agent B checks Xiaoxin's reachability
    assert.equal(resolveDmCounterpartPeerId(agentDmParticipants, keyA), nodeXiaoxin);
    assert.equal(
      isDmWriteBlockedByOfflinePeer({
        participants: agentDmParticipants,
        callerActorKey: keyA,
        selfPeerId: nodeMac,
        isPeerReachable: (pid) => pid === nodeXiaoxin,
      }),
      false,
    );
    assert.equal(
      isDmWriteBlockedByOfflinePeer({
        participants: agentDmParticipants,
        callerActorKey: keyA,
        selfPeerId: nodeMac,
        isPeerReachable: () => false,
      }),
      true,
    );

    // Xiaoxin agent B -> Mac agent A checks Mac's reachability
    assert.equal(resolveDmCounterpartPeerId(agentDmParticipants, keyB), nodeMac);
    assert.equal(
      isDmWriteBlockedByOfflinePeer({
        participants: agentDmParticipants,
        callerActorKey: keyB,
        selfPeerId: nodeXiaoxin,
        isPeerReachable: () => false,
      }),
      true,
    );

    // Works even when participants omit explicit `nodeId` (derives from canonical `agent:<peerId>:<id>`)
    assert.equal(
      resolveDmCounterpartPeerId([{ key: keyA }, { key: keyB }], keyA),
      nodeXiaoxin,
    );

    // Same-node DM is never blocked even if `isPeerReachable` returns false for remote peers
    const sameNodeParticipants = [
      { key: buildCanonicalAgentKey(nodeMac, 'eng-1'), nodeId: nodeMac },
      { key: buildCanonicalAgentKey(nodeMac, 'eng-2'), nodeId: nodeMac },
    ];
    assert.equal(
      isDmWriteBlockedByOfflinePeer({
        participants: sameNodeParticipants,
        callerActorKey: buildCanonicalAgentKey(nodeMac, 'eng-1'),
        selfPeerId: nodeMac,
        isPeerReachable: () => false,
      }),
      false,
    );

    // 3rd-party node / Boss observing Mac A <-> Xiaoxin B NEVER gets an offline block
    assert.equal(resolveDmCounterpartPeerId(agentDmParticipants, USER_GLOBAL_ID), null);
    assert.equal(
      isDmWriteBlockedByOfflinePeer({
        participants: agentDmParticipants,
        callerActorKey: USER_GLOBAL_ID,
        selfPeerId: nodeWin,
        isPeerReachable: () => false,
      }),
      false,
    );
    const outsiderKey = buildCanonicalAgentKey(nodeWin, 'eng-win');
    assert.equal(resolveDmCounterpartPeerId(agentDmParticipants, outsiderKey), null);
    assert.equal(
      isDmWriteBlockedByOfflinePeer({
        participants: agentDmParticipants,
        callerActorKey: outsiderKey,
        selfPeerId: nodeWin,
        isPeerReachable: () => false,
      }),
      false,
    );

    // Boss 1v1 DM: Boss -> remote X checks X's node; remote X -> Boss is never offline-blocked
    const bossDmParticipants = [
      { key: USER_GLOBAL_ID, nodeId: nodeWin },
      { key: keyB, nodeId: nodeXiaoxin },
    ];
    assert.equal(resolveDmCounterpartPeerId(bossDmParticipants, USER_GLOBAL_ID), nodeXiaoxin);
    assert.equal(
      isDmWriteBlockedByOfflinePeer({
        participants: bossDmParticipants,
        callerActorKey: USER_GLOBAL_ID,
        selfPeerId: nodeWin,
        isPeerReachable: () => false,
      }),
      true,
    );
    assert.equal(resolveDmCounterpartPeerId(bossDmParticipants, keyB), null);
    assert.equal(
      isDmWriteBlockedByOfflinePeer({
        participants: bossDmParticipants,
        callerActorKey: keyB,
        selfPeerId: nodeXiaoxin,
        isPeerReachable: () => false,
      }),
      false,
    );
  });

  it('Red Line #10 (3-node 2-hop topology): Win <-> Mac <-> Xiaoxin propagates onlineNeighborPeerIds in real time on connect & disconnect', async () => {
    const peerWin = 'node-win-chain';
    const peerMac = 'node-mac-chain';
    const peerXiaoxin = 'node-xx-chain';

    const storeWin = createPeerStore(peerWin);
    const storeMac = createPeerStore(peerMac);
    const storeXiaoxin = createPeerStore(peerXiaoxin);

    const svcWin = createGroupChatService({ repository: storeWin.repository, agentsRepository: storeWin.agentsRepository, syncService: storeWin.syncService, getNodeId: () => peerWin });
    const svcMac = createGroupChatService({ repository: storeMac.repository, agentsRepository: storeMac.agentsRepository, syncService: storeMac.syncService, getNodeId: () => peerMac });
    const svcXiaoxin = createGroupChatService({ repository: storeXiaoxin.repository, agentsRepository: storeXiaoxin.agentsRepository, syncService: storeXiaoxin.syncService, getNodeId: () => peerXiaoxin });

    const macNodes = createTempNodesService(peerMac);
    let macSyncMgr: ReturnType<typeof createGroupChatSyncManager> | null = null;
    const macServer = await startWsSyncServer((ws) => macSyncMgr?.handleSyncConnection(ws));

    const makeStoredMac = (): StoredRemoteNode => ({
      id: peerMac,
      peerId: peerMac,
      name: 'Mac',
      url: macServer.baseUrl,
      token: 'tok-mac',
      insecureTls: false,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });

    // Chain topology: Win ONLY pairs with Mac; Xiaoxin ONLY pairs with Mac (zero direct Win <-> Xiaoxin link!)
    const winNodes = createTempNodesService(peerWin, [makeStoredMac()]);
    const xiaoxinNodes = createTempNodesService(peerXiaoxin, [makeStoredMac()]);

    macSyncMgr = createGroupChatSyncManager({
      groupChatService: svcMac,
      syncService: storeMac.syncService,
      nodesService: macNodes.service,
      initialBackoffMs: 50,
      maxBackoffMs: 100,
    });
    const winSyncMgr = createGroupChatSyncManager({
      groupChatService: svcWin,
      syncService: storeWin.syncService,
      nodesService: winNodes.service,
      initialBackoffMs: 50,
      maxBackoffMs: 100,
    });
    const xiaoxinSyncMgr = createGroupChatSyncManager({
      groupChatService: svcXiaoxin,
      syncService: storeXiaoxin.syncService,
      nodesService: xiaoxinNodes.service,
      initialBackoffMs: 50,
      maxBackoffMs: 100,
    });

    macNodes.service.setLiveSyncConnectionChecker((pid) => macSyncMgr!.hasAnyLiveConnectionForPeer(pid));
    winNodes.service.setLiveSyncConnectionChecker((pid) => winSyncMgr.hasAnyLiveConnectionForPeer(pid));
    xiaoxinNodes.service.setLiveSyncConnectionChecker((pid) => xiaoxinSyncMgr.hasAnyLiveConnectionForPeer(pid));

    try {
      macSyncMgr.start();
      winSyncMgr.start();
      await waitFor(() => winNodes.service.isPeerOnline(peerMac));
      // Before Xiaoxin connects, Win MUST see Xiaoxin as unreachable
      assert.equal(winNodes.service.isPeerReachable(peerXiaoxin), false);

      // Now Xiaoxin connects to Mac -> Mac broadcasts `peer_neighbors` -> Win sees Xiaoxin reachable in 2 hops!
      xiaoxinSyncMgr.start();
      await waitFor(() => winNodes.service.isPeerReachable(peerXiaoxin));
      await waitFor(() => xiaoxinNodes.service.isPeerReachable(peerWin));
      assert.equal(winNodes.service.isPeerOnline(peerXiaoxin), false); // Not 1-hop direct
      assert.equal(winNodes.service.isPeerReachable(peerXiaoxin), true); // Active 2-hop via Mac!

      const winToXiaoxinParticipants = [
        { key: buildCanonicalAgentKey(peerWin, 'eng-win'), nodeId: peerWin },
        { key: buildCanonicalAgentKey(peerXiaoxin, 'eng-xx'), nodeId: peerXiaoxin },
      ];
      assert.equal(
        isDmWriteBlockedByOfflinePeer({
          participants: winToXiaoxinParticipants,
          callerActorKey: buildCanonicalAgentKey(peerWin, 'eng-win'),
          selfPeerId: peerWin,
          isPeerReachable: (pid) => winNodes.service.isPeerReachable(pid),
        }),
        false,
      );

      // Xiaoxin disconnects -> Mac immediately clears Xiaoxin & pushes updated `peer_neighbors` -> Win flips to false!
      xiaoxinSyncMgr.stop();
      await waitFor(() => !winNodes.service.isPeerReachable(peerXiaoxin));
      assert.equal(
        isDmWriteBlockedByOfflinePeer({
          participants: winToXiaoxinParticipants,
          callerActorKey: buildCanonicalAgentKey(peerWin, 'eng-win'),
          selfPeerId: peerWin,
          isPeerReachable: (pid) => winNodes.service.isPeerReachable(pid),
        }),
        true,
      );

      // Xiaoxin reconnects -> Win immediately recovers 2-hop reachability!
      xiaoxinSyncMgr.start();
      await waitFor(() => winNodes.service.isPeerReachable(peerXiaoxin));

      // If relay Mac itself goes offline, Win MUST immediately lose 2-hop reachability to Xiaoxin!
      macSyncMgr.stop();
      await macServer.close();
      await waitFor(() => !winNodes.service.isPeerOnline(peerMac));
      assert.equal(winNodes.service.isPeerReachable(peerXiaoxin), false);
    } finally {
      winSyncMgr.stop();
      xiaoxinSyncMgr.stop();
      macSyncMgr.stop();
      await macServer.close().catch(() => undefined);
      winNodes.cleanup();
      macNodes.cleanup();
      xiaoxinNodes.cleanup();
    }
  });

  it('Red Line #4: cross-node dm:agent:A__agent:B wakes ONLY the local non-sender participant (zero self-wakeup & zero 3rd-party wakeup)', () => {
    const peerA = 'node-a-wake';
    const peerB = 'node-b-wake';
    const peerC = 'node-c-wake';
    const keyA = buildCanonicalAgentKey(peerA, 'eng-a');
    const keyB = buildCanonicalAgentKey(peerB, 'eng-b');
    const dmId = buildCanonicalDmChannelId(keyA, keyB);

    // Participant list intentionally omits `sessionId` (v3.1.0 Red Line #9)
    const channel: GroupChannelRecord = {
      id: dmId,
      kind: 'dm',
      title: 'Eng A ↔ Eng B',
      participants: [
        { key: keyA, kind: 'task', nodeId: peerA, agentId: 'eng-a', taskId: 'eng-a', label: 'Eng A' },
        { key: keyB, kind: 'task', nodeId: peerB, agentId: 'eng-b', taskId: 'eng-b', label: 'Eng B' },
      ],
      createdAt: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z',
    };

    assert.equal(isAgentToAgentDm(channel), true);

    const msgFromA: GroupMessageRecord = {
      msgUid: 'msg-a-1',
      sortKey: '1797045000000_0000_node-a-wake:ep:0000000001',
      channelId: dmId,
      senderType: 'member',
      senderName: 'Eng A',
      nodeId: peerA,
      nodeName: 'Node A',
      taskId: 'eng-a',
      taskTitle: 'Eng A',
      agentId: 'eng-a',
      sessionId: 'sess-a-live',
      provider: 'agy',
      kind: 'chat',
      background: null,
      conclusion: null,
      content: 'Hi B, sync check?',
      artifacts: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-12T00:00:01.000Z',
    };

    // Node A (sender's node): MUST NOT self-wake A
    assert.deepEqual(
      resolveDmWakeTargets(msgFromA, channel, {
        selfPeerId: peerA,
        localAgents: [{ id: 'eng-a', name: 'Eng A', isCoordinator: false, sessionId: 'sess-a-live' }],
      }),
      [],
    );

    // Node B (recipient's node): MUST wake ONLY B with B's authoritative sessionId
    assert.deepEqual(
      resolveDmWakeTargets(msgFromA, channel, {
        selfPeerId: peerB,
        localAgents: [{ id: 'eng-b', name: 'Eng B', isCoordinator: false, sessionId: 'sess-b-live' }],
      }),
      [{ taskId: 'eng-b', agentId: 'eng-b', sessionId: 'sess-b-live' }],
    );

    // Even if channel participants are empty on recipient node, falls back to canonical dm ID
    assert.deepEqual(
      resolveDmWakeTargets(msgFromA, { ...channel, participants: [] }, {
        selfPeerId: peerB,
        localAgents: [{ id: 'eng-b', name: 'Eng B', isCoordinator: false, sessionId: 'sess-b-live' }],
      }),
      [{ taskId: 'eng-b', agentId: 'eng-b', sessionId: 'sess-b-live' }],
    );

    // Archived local agent MUST NOT be woken
    assert.deepEqual(
      resolveDmWakeTargets(msgFromA, channel, {
        selfPeerId: peerB,
        localAgents: [{ id: 'eng-b', name: 'Eng B', isCoordinator: false, sessionId: 'sess-b-live', status: 'archived' }],
      }),
      [],
    );

    // 3rd-party node C: wakes nobody
    assert.deepEqual(
      resolveDmWakeTargets(msgFromA, channel, {
        selfPeerId: peerC,
        localAgents: [{ id: 'eng-c', name: 'Eng C', isCoordinator: false, sessionId: 'sess-c-live' }],
      }),
      [],
    );
  });

  it('Red Line #7 (default lock = 30 turns): allows 30 consecutive turns without breaking and trips strictly on turn 31', async () => {
    assert.equal(DEFAULT_MAX_AGENT_DM_HOPS, 30);

    const peerId = 'node-local-30';
    const store = createPeerStore(peerId);
    const service = createGroupChatService({
      repository: store.repository,
      agentsRepository: store.agentsRepository,
      syncService: store.syncService,
      getNodeId: () => peerId,
    });

    store.agentsRepository.createAgent({
      id: 'friday-high', workspaceDir: path.resolve('agents', 'friday-high'),
      name: '阿尔宙斯',
      isCoordinator: true,
      provider: 'agy',
      sessionId: 'sess-coord',
      nodeId: peerId,
    });
    store.agentsRepository.createAgent({
      id: 'eng-a', workspaceDir: path.resolve('agents', 'eng-a'),
      name: '工程 A',
      isCoordinator: false,
      provider: 'agy',
      sessionId: 'sess-a',
      nodeId: peerId,
    });
    store.agentsRepository.createAgent({
      id: 'eng-b', workspaceDir: path.resolve('agents', 'eng-b'),
      name: '工程 B',
      isCoordinator: false,
      provider: 'agy',
      sessionId: 'sess-b',
      nodeId: peerId,
    });

    const keyA = buildCanonicalAgentKey(peerId, 'eng-a');
    const keyB = buildCanonicalAgentKey(peerId, 'eng-b');
    const dmId = buildCanonicalDmChannelId(keyA, keyB);
    store.syncService.emitLocalOp({
      domain: 'channel',
      entityKey: dmId,
      opType: 'upsert',
      payload: {
        id: dmId,
        kind: 'dm',
        title: '工程 A ↔ 工程 B',
        participants: [
          { key: keyA, kind: 'task', nodeId: peerId, agentId: 'eng-a', taskId: 'eng-a', label: '工程 A' },
          { key: keyB, kind: 'task', nodeId: peerId, agentId: 'eng-b', taskId: 'eng-b', label: '工程 B' },
        ],
        rev: 1,
      },
      suppressLiveWakeup: true,
    });

    const dispatches: DispatchManagedPtyInput[] = [];
    const idleSnapshots: ManagedPtyStatusSnapshot[] = [
      makeIdleSnapshot('eng-a', 'sess-a', 'eng-a'),
      makeIdleSnapshot('eng-b', 'sess-b', 'eng-b'),
      makeIdleSnapshot(OWNER_TASK_ID, 'sess-coord', 'friday-high'),
    ];

    const coordinator = createGroupChatCoordinator({
      workbenchRoot: os.tmpdir(),
      groupChatService: service,
      syncService: store.syncService,
      agentsRepository: store.agentsRepository,
      tasksService: {
        readTask: async (id) => makeTask(id, id),
      },
      listTaskPtySnapshots: (taskId) => idleSnapshots.filter((s) => s.taskId === taskId),
      listAllPtySnapshots: () => idleSnapshots,
      dispatchPty: (input) => {
        dispatches.push(input);
        return {
          status: 'reused',
          ptyKey: `pty-${input.taskId}`,
          provider: input.provider,
          sessionId: input.sessionId ?? null,
          cwd: input.cwd,
          dispatchedAt: Date.now(),
        };
      },
      pollIntervalMs: 0,
      wakeupDebounceMs: 0,
      deliveryConfirmDelayMs: 0,
      // Explicitly omit `maxAgentDmHops` to verify production default = 30!
    });
    coordinator.start();

    try {
      // Turns 1..30 MUST ALL wake recipient and NEVER trigger circuit breaker
      for (let turn = 1; turn <= 30; turn += 1) {
        const fromA = turn % 2 === 1;
        await service.sendMessage({
          channelId: dmId,
          senderType: 'member',
          senderName: fromA ? '工程 A' : '工程 B',
          nodeId: peerId,
          taskId: fromA ? 'eng-a' : 'eng-b',
          agentId: fromA ? 'eng-a' : 'eng-b',
          sessionId: fromA ? 'sess-a' : 'sess-b',
          content: `Turn ${turn}`,
        });
        await waitFor(() => dispatches.length === turn);
      }

      assert.equal(dispatches.length, 30);
      assert.equal(store.readAutoWakeColumns(dmId).pausedAt, null);
      const alertsBefore31 = store.repository.listMessages({ channelId: MAIN_GROUP_CHANNEL_ID, limit: 20 }).messages
        .filter((m) => m.kind === 'system_fallback');
      assert.equal(alertsBefore31.length, 0);

      // Turn 31 MUST trip the circuit breaker: no DM wakeup, persisted pause state, and 1 main-group alert mentioning local coordinator!
      await service.sendMessage({
        channelId: dmId,
        senderType: 'member',
        senderName: '工程 A',
        nodeId: peerId,
        taskId: 'eng-a',
        agentId: 'eng-a',
        sessionId: 'sess-a',
        content: 'Turn 31 should trip breaker',
      });

      const pauseState = store.readAutoWakeColumns(dmId);
      assert.ok(pauseState.pausedAt, 'Turn 31 must persist auto_wake_paused_at');
      assert.match(pauseState.reason ?? '', /30/);

      const alertsAfter31 = store.repository.listMessages({ channelId: MAIN_GROUP_CHANNEL_ID, limit: 20 }).messages
        .filter((m) => m.kind === 'system_fallback');
      assert.equal(alertsAfter31.length, 1);
      assert.ok(alertsAfter31[0].mentions.includes(buildCanonicalAgentKey(peerId, 'friday-high')));
      // Ensure Eng B was NOT woken on turn 31 (only coordinator might be woken by main-group system_fallback)
      const engBDispatchesAfter31 = dispatches.filter((d) => d.agentId === 'eng-b');
      assert.equal(engBDispatchesAfter31.length, 15);
    } finally {
      coordinator.stop();
    }
  });

  it('Red Line #7 & #8 (cross-node breaker + sync + resume API + oversight read-only routes): syncs pause/resume across nodes and blocks boss writes/read-cursor mutation on agent<->agent DM', async () => {
    const peerA = 'node-a-cb';
    const peerB = 'node-b-cb';
    const storeA = createPeerStore(peerA);
    const storeB = createPeerStore(peerB);

    storeA.agentsRepository.createAgent({ id: 'eng-a', workspaceDir: path.resolve('agents', 'eng-a'), name: '工程 A', isCoordinator: false, provider: 'agy', sessionId: 'sess-a', nodeId: peerA });
    storeA.agentsRepository.createAgent({ id: 'coord-a', workspaceDir: path.resolve('agents', 'coord-a'), name: 'A总控', isCoordinator: true, provider: 'agy', sessionId: 'sess-ca', nodeId: peerA });
    storeB.agentsRepository.createAgent({ id: 'eng-b', workspaceDir: path.resolve('agents', 'eng-b'), name: '工程 B', isCoordinator: false, provider: 'agy', sessionId: 'sess-b', nodeId: peerB });
    storeB.agentsRepository.createAgent({ id: 'coord-b', workspaceDir: path.resolve('agents', 'coord-b'), name: 'B总控', isCoordinator: true, provider: 'agy', sessionId: 'sess-cb', nodeId: peerB });

    const nodesA = createTempNodesService(peerA);
    let syncMgrA: ReturnType<typeof createGroupChatSyncManager> | null = null;
    const serverA = await startWsSyncServer((ws) => syncMgrA?.handleSyncConnection(ws));

    const nodesB = createTempNodesService(peerB, [{
      id: peerA,
      peerId: peerA,
      name: 'Node A',
      url: serverA.baseUrl,
      token: 'tok-a',
      insecureTls: false,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    }]);

    const svcA = createGroupChatService({
      repository: storeA.repository,
      agentsRepository: storeA.agentsRepository,
      syncService: storeA.syncService,
      getNodeId: () => peerA,
      isPeerOnline: (pid) => nodesA.service.isPeerReachable(pid),
    });
    const svcB = createGroupChatService({
      repository: storeB.repository,
      agentsRepository: storeB.agentsRepository,
      syncService: storeB.syncService,
      getNodeId: () => peerB,
      isPeerOnline: (pid) => nodesB.service.isPeerReachable(pid),
    });

    syncMgrA = createGroupChatSyncManager({
      groupChatService: svcA,
      syncService: storeA.syncService,
      nodesService: nodesA.service,
      initialBackoffMs: 50,
      maxBackoffMs: 100,
    });
    const syncMgrB = createGroupChatSyncManager({
      groupChatService: svcB,
      syncService: storeB.syncService,
      nodesService: nodesB.service,
      initialBackoffMs: 50,
      maxBackoffMs: 100,
    });
    nodesA.service.setLiveSyncConnectionChecker((pid) => syncMgrA!.hasAnyLiveConnectionForPeer(pid));
    nodesB.service.setLiveSyncConnectionChecker((pid) => syncMgrB.hasAnyLiveConnectionForPeer(pid));

    const dispatchesA: DispatchManagedPtyInput[] = [];
    const dispatchesB: DispatchManagedPtyInput[] = [];
    const makeCoord = (
      svc: typeof svcA,
      store: typeof storeA,
      out: DispatchManagedPtyInput[],
      agentId: string,
      sessionId: string,
    ) => createGroupChatCoordinator({
      workbenchRoot: os.tmpdir(),
      groupChatService: svc,
      syncService: store.syncService,
      agentsRepository: store.agentsRepository,
      tasksService: { readTask: async (id) => makeTask(id, id) },
      listTaskPtySnapshots: (tid) => (tid === agentId ? [makeIdleSnapshot(agentId, sessionId, agentId)] : []),
      listAllPtySnapshots: () => [makeIdleSnapshot(agentId, sessionId, agentId)],
      dispatchPty: (input) => {
        out.push(input);
        return {
          status: 'reused',
          ptyKey: `pty-${input.taskId}`,
          provider: input.provider,
          sessionId: input.sessionId ?? null,
          cwd: input.cwd,
          dispatchedAt: Date.now(),
        };
      },
      maxAgentDmHops: 4,
      pollIntervalMs: 0,
      wakeupDebounceMs: 0,
      deliveryConfirmDelayMs: 0,
    });

    const coordA = makeCoord(svcA, storeA, dispatchesA, 'eng-a', 'sess-a');
    const coordB = makeCoord(svcB, storeB, dispatchesB, 'eng-b', 'sess-b');

    const appA = express();
    appA.use('/api/group', createGroupChatRouter(svcA, {
      workbenchRoot: os.tmpdir(),
      resumeChannelAutoWakeup: (channelId) => coordA.resumeChannelAutoWakeup(channelId),
      syncService: storeA.syncService,
    }));
    const httpA = await startExpressServer(appA);
    const dispatchToken = getOrCreateLocalDispatchToken();
    const authHeaders = {
      'Content-Type': 'application/json',
      'X-Dispatch-Token': dispatchToken,
    };

    try {
      syncMgrA.start();
      syncMgrB.start();
      coordA.start();
      coordB.start();

      await waitFor(() => nodesA.service.isPeerReachable(peerB) && nodesB.service.isPeerReachable(peerA));

      const keyA = buildCanonicalAgentKey(peerA, 'eng-a');
      const keyB = buildCanonicalAgentKey(peerB, 'eng-b');
      const dmId = buildCanonicalDmChannelId(keyA, keyB);
      storeA.syncService.emitLocalOp({
        domain: 'channel',
        entityKey: dmId,
        opType: 'upsert',
        payload: {
          id: dmId,
          kind: 'dm',
          title: '工程 A ↔ 工程 B',
          participants: [
            { key: keyA, kind: 'task', nodeId: peerA, agentId: 'eng-a', taskId: 'eng-a', label: '工程 A' },
            { key: keyB, kind: 'task', nodeId: peerB, agentId: 'eng-b', taskId: 'eng-b', label: '工程 B' },
          ],
          rev: 1,
        },
        suppressLiveWakeup: true,
      });
      await waitFor(() => Boolean(storeB.repository.getChannelById(dmId)));

      // Red Line #8: Boss POST /api/group/messages into agent<->agent DM MUST return 403 CHANNEL_READ_ONLY_OVERSIGHT
      const blockedWriteRes = await fetch(`${httpA.baseUrl}/api/group/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ channelId: dmId, senderType: 'user', content: '老板误发消息' }),
      });
      assert.equal(blockedWriteRes.status, 403);
      const blockedWriteBody = await blockedWriteRes.json() as { error?: { code?: string } };
      assert.equal(blockedWriteBody.error?.code, CHANNEL_READ_ONLY_OVERSIGHT_CODE);

      // Turns 1..4 alternate cross-node A -> B -> A -> B (all 4 allowed with maxAgentDmHops=4)
      await svcA.sendMessage({ channelId: dmId, senderType: 'member', nodeId: peerA, taskId: 'eng-a', agentId: 'eng-a', sessionId: 'sess-a', content: 'Turn 1' });
      await waitFor(() => dispatchesB.filter((d) => d.agentId === 'eng-b').length === 1);
      assert.equal(dispatchesA.filter((d) => d.agentId === 'eng-a').length, 0);

      await svcB.sendMessage({ channelId: dmId, senderType: 'member', nodeId: peerB, taskId: 'eng-b', agentId: 'eng-b', sessionId: 'sess-b', content: 'Turn 2' });
      await waitFor(() => dispatchesA.filter((d) => d.agentId === 'eng-a').length === 1);

      await svcA.sendMessage({ channelId: dmId, senderType: 'member', nodeId: peerA, taskId: 'eng-a', agentId: 'eng-a', sessionId: 'sess-a', content: 'Turn 3' });
      await waitFor(() => dispatchesB.filter((d) => d.agentId === 'eng-b').length === 2);

      await svcB.sendMessage({ channelId: dmId, senderType: 'member', nodeId: peerB, taskId: 'eng-b', agentId: 'eng-b', sessionId: 'sess-b', content: 'Turn 4' });
      await waitFor(() => dispatchesA.filter((d) => d.agentId === 'eng-a').length === 2);

      // Red Line #8: Boss POST /api/group/read AND POST /api/group/channels/:id/read MUST be safe no-op (never mutate A, B, or user cursors!)
      const beforeCursorA = storeA.repository.getCursor(keyA, dmId).lastReadSortKey;
      const beforeCursorB = storeA.repository.getCursor(keyB, dmId).lastReadSortKey;
      const beforeCursorUser = storeA.repository.getCursor(USER_GLOBAL_ID, dmId).lastReadSortKey;

      const readRes1 = await fetch(`${httpA.baseUrl}/api/group/read`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ channelId: dmId, readerId: USER_GLOBAL_ID }),
      });
      assert.equal(readRes1.status, 200);
      const readBody1 = await readRes1.json() as { readOnlyOversight?: boolean; channelUnreadCount?: number };
      assert.equal(readBody1.readOnlyOversight, true);
      assert.equal(readBody1.channelUnreadCount, 0);

      const readRes2 = await fetch(`${httpA.baseUrl}/api/group/channels/${encodeURIComponent(dmId)}/read`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ readerId: USER_GLOBAL_ID }),
      });
      assert.equal(readRes2.status, 200);
      const readBody2 = await readRes2.json() as { readOnlyOversight?: boolean };
      assert.equal(readBody2.readOnlyOversight, true);

      assert.equal(storeA.repository.getCursor(keyA, dmId).lastReadSortKey, beforeCursorA);
      assert.equal(storeA.repository.getCursor(keyB, dmId).lastReadSortKey, beforeCursorB);
      assert.equal(storeA.repository.getCursor(USER_GLOBAL_ID, dmId).lastReadSortKey, beforeCursorUser);

      // Turn 5 (A -> B): trips breaker on Node B, persists autoWakePausedAt on B, syncs to Node A, posts 1 main-group alert!
      await svcA.sendMessage({ channelId: dmId, senderType: 'member', nodeId: peerA, taskId: 'eng-a', agentId: 'eng-a', sessionId: 'sess-a', content: 'Turn 5 trips breaker' });
      await waitFor(() => Boolean(storeB.readAutoWakeColumns(dmId).pausedAt));
      await waitFor(() => Boolean(storeA.readAutoWakeColumns(dmId).pausedAt));

      assert.equal(dispatchesB.filter((d) => d.agentId === 'eng-b').length, 2); // Blocked!
      assert.match(storeA.readAutoWakeColumns(dmId).reason ?? '', /4/);
      await waitFor(() =>
        storeA.repository.listMessages({ channelId: MAIN_GROUP_CHANNEL_ID, limit: 20 }).messages
          .some((m) => m.kind === 'system_fallback' && m.mentions.includes(buildCanonicalAgentKey(peerB, 'coord-b'))),
      );

      // Turn 6 before resume: still blocked, zero duplicate alert
      await svcA.sendMessage({ channelId: dmId, senderType: 'member', nodeId: peerA, taskId: 'eng-a', agentId: 'eng-a', sessionId: 'sess-a', content: 'Turn 6 while paused' });
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(dispatchesB.filter((d) => d.agentId === 'eng-b').length, 2);
      const alertsCount = storeB.repository.listMessages({ channelId: MAIN_GROUP_CHANNEL_ID, limit: 20 }).messages
        .filter((m) => m.kind === 'system_fallback').length;
      assert.equal(alertsCount, 1);

      // Boss clicks [恢复自动唤醒] on Node A -> POST /api/group/channels/:id/resume-auto-wakeup
      const resumeRes = await fetch(`${httpA.baseUrl}/api/group/channels/${encodeURIComponent(dmId)}/resume-auto-wakeup`, {
        method: 'POST',
        headers: authHeaders,
      });
      assert.equal(resumeRes.status, 200);
      const resumeBody = await resumeRes.json() as {
        ok?: boolean;
        channel?: { id?: string; autoWakePausedAt?: string | null; autoWakePauseReason?: string | null };
      };
      assert.equal(resumeBody.ok, true);
      assert.equal(resumeBody.channel?.id, dmId);
      assert.equal(resumeBody.channel?.autoWakePausedAt, null);
      assert.equal(resumeBody.channel?.autoWakePauseReason, null);

      // Pause cleared on BOTH Node A and Node B (via live_op channel sync + remote hop-window reset)!
      assert.equal(storeA.readAutoWakeColumns(dmId).pausedAt, null);
      await waitFor(() => storeB.readAutoWakeColumns(dmId).pausedAt === null);

      // Subsequent Turn 7 (A -> B) wakes Eng B normally again!
      await svcA.sendMessage({ channelId: dmId, senderType: 'member', nodeId: peerA, taskId: 'eng-a', agentId: 'eng-a', sessionId: 'sess-a', content: 'Turn 7 after resume' });
      await waitFor(() => dispatchesB.filter((d) => d.agentId === 'eng-b').length === 3);

      // P0-5: Spoofing `senderType: 'member'` over HTTP POST /api/group/messages into agent<->agent DM MUST be locked to `user` -> 403!
      const spoofMemberWrite = await fetch(`${httpA.baseUrl}/api/group/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          channelId: dmId,
          senderType: 'member',
          agentId: 'eng-a',
          taskId: 'eng-a',
          content: '伪造员工发言绕过旁观',
        }),
      });
      assert.equal(spoofMemberWrite.status, 403);
      const spoofMemberBody = await spoofMemberWrite.json() as { error?: { code?: string } };
      assert.equal(spoofMemberBody.error?.code, CHANNEL_READ_ONLY_OVERSIGHT_CODE);

      // P0-5: Local X-Dispatch-Token system notice to main `group` MUST remain allowed
      const systemGroupRes = await fetch(`${httpA.baseUrl}/api/group/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'system',
          senderName: '系统',
          content: '服务已完成重启自检',
        }),
      });
      assert.equal(systemGroupRes.status, 201);
      const systemGroupBody = await systemGroupRes.json() as { message?: { senderType?: string } };
      assert.equal(systemGroupBody.message?.senderType, 'system');

      // R2 polish: Local X-Dispatch-Token with `senderType: 'system'` + DM `to*` targeting MUST NOT emit `system` (downgraded to `user`)
      const systemDmTargetRes = await fetch(`${httpA.baseUrl}/api/group/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          senderType: 'system',
          senderName: '系统伪造',
          toMemberId: keyA,
          content: '禁止借助 to* 伪造系统单聊',
        }),
      });
      assert.equal(systemDmTargetRes.status, 201);
      const systemDmTargetBody = await systemDmTargetRes.json() as { message?: { senderType?: string } };
      assert.equal(systemDmTargetBody.message?.senderType, 'user');

      // P0-5: Spoofing `readerId: keyA` on POST /api/group/read & /channels/:id/read MUST lock to `user:global` and NEVER mutate keyA's cursor!
      const cursorABeforeSpoof = storeA.repository.getCursor(keyA, dmId).lastReadSortKey;
      const spoofReadRes = await fetch(`${httpA.baseUrl}/api/group/read`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ channelId: dmId, readerId: keyA }),
      });
      assert.equal(spoofReadRes.status, 200);
      const spoofReadBody = await spoofReadRes.json() as { readOnlyOversight?: boolean };
      assert.equal(spoofReadBody.readOnlyOversight, true);
      assert.equal(storeA.repository.getCursor(keyA, dmId).lastReadSortKey, cursorABeforeSpoof);

      const spoofReadRes2 = await fetch(`${httpA.baseUrl}/api/group/channels/${encodeURIComponent(dmId)}/read`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ readerId: keyA }),
      });
      assert.equal(spoofReadRes2.status, 200);
      assert.equal(storeA.repository.getCursor(keyA, dmId).lastReadSortKey, cursorABeforeSpoof);
    } finally {
      coordA.stop();
      coordB.stop();
      syncMgrA.stop();
      syncMgrB.stop();
      await httpA.close();
      await serverA.close();
      nodesA.cleanup();
      nodesB.cleanup();
    }
  });

  it('Gate 1 regressions [P0-4, P1-4, P1-5, P1-6]: toMemberId 31-turn breaker, archived local agent double-lock, flushTaskWakeup pause re-check, and unpair 2-hop neighbor cleanup', async () => {
    const peerId = 'node-gate1-reg';
    const store = createPeerStore(peerId);
    const service = createGroupChatService({
      repository: store.repository,
      agentsRepository: store.agentsRepository,
      syncService: store.syncService,
      getNodeId: () => peerId,
    });

    store.agentsRepository.createAgent({ id: 'friday-high', workspaceDir: path.resolve('agents', 'friday-high'), name: '阿尔宙斯', isCoordinator: true, provider: 'agy', sessionId: 'sess-coord', nodeId: peerId });
    store.agentsRepository.createAgent({ id: 'eng-a', workspaceDir: path.resolve('agents', 'eng-a'), name: '工程 A', isCoordinator: false, provider: 'agy', sessionId: 'sess-a', nodeId: peerId });
    store.agentsRepository.createAgent({ id: 'eng-b', workspaceDir: path.resolve('agents', 'eng-b'), name: '工程 B', isCoordinator: false, provider: 'agy', sessionId: 'sess-b', nodeId: peerId });
    store.agentsRepository.createAgent({ id: 'eng-arch', workspaceDir: path.resolve('agents', 'eng-arch'), name: '退役员工', isCoordinator: false, provider: 'agy', sessionId: 'sess-arch', nodeId: peerId });
    store.agentsRepository.updateAgent('eng-arch', { status: 'archived' });

    const keyA = buildCanonicalAgentKey(peerId, 'eng-a');
    const keyB = buildCanonicalAgentKey(peerId, 'eng-b');
    const keyArch = buildCanonicalAgentKey(peerId, 'eng-arch');
    const dmAB = buildCanonicalDmChannelId(keyA, keyB);
    const dmAArch = buildCanonicalDmChannelId(keyA, keyArch);

    const dispatches: DispatchManagedPtyInput[] = [];
    const idleSnapshots: ManagedPtyStatusSnapshot[] = [
      makeIdleSnapshot('eng-a', 'sess-a', 'eng-a'),
      makeIdleSnapshot('eng-b', 'sess-b', 'eng-b'),
      makeIdleSnapshot('eng-arch', 'sess-arch', 'eng-arch'),
    ];

    const coordinator = createGroupChatCoordinator({
      workbenchRoot: os.tmpdir(),
      groupChatService: service,
      syncService: store.syncService,
      agentsRepository: store.agentsRepository,
      tasksService: { readTask: async (id) => makeTask(id, id) },
      listTaskPtySnapshots: (tid) => idleSnapshots.filter((s) => s.taskId === tid),
      listAllPtySnapshots: () => idleSnapshots,
      dispatchPty: (input) => {
        dispatches.push(input);
        return {
          status: 'reused',
          ptyKey: `pty-${input.taskId}`,
          provider: input.provider,
          sessionId: input.sessionId ?? null,
          cwd: input.cwd,
          dispatchedAt: Date.now(),
        };
      },
      pollIntervalMs: 0,
      wakeupDebounceMs: 0,
      deliveryConfirmDelayMs: 0,
    });
    coordinator.start();

    try {
      // [P0-4] 31 turns using `toMemberId` (hitting ensureDmChannel -> persistAndSyncChannel every turn) MUST trip on turn 31!
      for (let turn = 1; turn <= 30; turn += 1) {
        const fromA = turn % 2 === 1;
        await service.sendMessage({
          toMemberId: fromA ? keyB : keyA,
          callerActorKey: fromA ? keyA : keyB,
          senderType: 'member',
          senderName: fromA ? '工程 A' : '工程 B',
          nodeId: peerId,
          taskId: fromA ? 'eng-a' : 'eng-b',
          agentId: fromA ? 'eng-a' : 'eng-b',
          sessionId: fromA ? 'sess-a' : 'sess-b',
          content: `toMemberId Turn ${turn}`,
        });
        await waitFor(() => dispatches.length === turn);
      }
      assert.equal(store.readAutoWakeColumns(dmAB).pausedAt, null);

      await service.sendMessage({
        toMemberId: keyB,
        callerActorKey: keyA,
        senderType: 'member',
        senderName: '工程 A',
        nodeId: peerId,
        taskId: 'eng-a',
        agentId: 'eng-a',
        sessionId: 'sess-a',
        content: 'toMemberId Turn 31 trips breaker',
      });
      assert.ok(store.readAutoWakeColumns(dmAB).pausedAt, 'P0-4: turn 31 via toMemberId must trip breaker');
      assert.equal(dispatches.filter((d) => d.agentId === 'eng-b').length, 15);

      // [P1-5] Direct flushTaskWakeup on paused DM channel MUST drop wakeup without dispatching PTY!
      const flushPaused = await coordinator.flushTaskWakeup('eng-b', dmAB, 'sess-b', 'eng-b');
      assert.equal(flushPaused.status, 'no_unread');
      assert.equal(dispatches.filter((d) => d.agentId === 'eng-b').length, 15);

      // [P1-4] Archived local agent MUST NOT be woken even if a DM message arrives via sync or flushTaskWakeup is called directly!
      store.syncService.emitLocalOp({
        domain: 'channel',
        entityKey: dmAArch,
        opType: 'upsert',
        payload: {
          id: dmAArch,
          kind: 'dm',
          title: '工程 A ↔ 退役员工',
          participants: [
            { key: keyA, kind: 'task', nodeId: peerId, agentId: 'eng-a', taskId: 'eng-a', label: '工程 A' },
            { key: keyArch, kind: 'task', nodeId: peerId, agentId: 'eng-arch', taskId: 'eng-arch', label: '退役员工' },
          ],
          rev: 1,
        },
        suppressLiveWakeup: true,
      });
      store.syncService.emitLocalOp({
        domain: 'message',
        entityKey: 'msg-to-archived-1',
        opType: 'append',
        payload: {
          msgUid: 'msg-to-archived-1',
          channelId: dmAArch,
          senderType: 'member',
          senderName: '工程 A',
          nodeId: 'node-remote-sender',
          taskId: 'eng-a',
          agentId: 'eng-a',
          kind: 'chat',
          content: 'ping archived agent',
          mentions: [],
          createdAt: new Date().toISOString(),
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(dispatches.filter((d) => d.agentId === 'eng-arch').length, 0);

      const flushArchived = await coordinator.flushTaskWakeup('eng-arch', dmAArch, 'sess-arch', 'eng-arch');
      assert.equal(flushArchived.status, 'skipped_no_target');
      assert.equal(dispatches.filter((d) => d.agentId === 'eng-arch').length, 0);
    } finally {
      coordinator.stop();
    }

    // [P1-6] Unpairing an outbound node via `nodes.deleteNode` MUST clear 2-hop neighbor state & broadcast `peer_neighbors`!
    const peerA = 'node-p16-a';
    const peerB = 'node-p16-b';
    const peerC = 'node-p16-c';
    const storeA = createPeerStore(peerA);
    const storeB = createPeerStore(peerB);
    const storeC = createPeerStore(peerC);
    const svcA = createGroupChatService({ repository: storeA.repository, agentsRepository: storeA.agentsRepository, syncService: storeA.syncService, getNodeId: () => peerA });
    const svcB = createGroupChatService({ repository: storeB.repository, agentsRepository: storeB.agentsRepository, syncService: storeB.syncService, getNodeId: () => peerB });
    const svcC = createGroupChatService({ repository: storeC.repository, agentsRepository: storeC.agentsRepository, syncService: storeC.syncService, getNodeId: () => peerC });

    const nodesA = createTempNodesService(peerA);
    const nodesC = createTempNodesService(peerC);
    let mgrA: ReturnType<typeof createGroupChatSyncManager> | null = null;
    let mgrC: ReturnType<typeof createGroupChatSyncManager> | null = null;
    const srvA = await startWsSyncServer((ws) => mgrA?.handleSyncConnection(ws));
    const srvC = await startWsSyncServer((ws) => mgrC?.handleSyncConnection(ws));

    const nodesB = createTempNodesService(peerB, [
      { id: peerA, peerId: peerA, name: 'A', url: srvA.baseUrl, token: 'ta', insecureTls: false, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
      { id: peerC, peerId: peerC, name: 'C', url: srvC.baseUrl, token: 'tc', insecureTls: false, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
    ]);

    mgrA = createGroupChatSyncManager({ groupChatService: svcA, syncService: storeA.syncService, nodesService: nodesA.service, initialBackoffMs: 50, maxBackoffMs: 100 });
    const mgrB = createGroupChatSyncManager({ groupChatService: svcB, syncService: storeB.syncService, nodesService: nodesB.service, initialBackoffMs: 50, maxBackoffMs: 100 });
    mgrC = createGroupChatSyncManager({ groupChatService: svcC, syncService: storeC.syncService, nodesService: nodesC.service, initialBackoffMs: 50, maxBackoffMs: 100 });

    nodesA.service.setLiveSyncConnectionChecker((pid) => mgrA!.hasAnyLiveConnectionForPeer(pid));
    nodesB.service.setLiveSyncConnectionChecker((pid) => mgrB.hasAnyLiveConnectionForPeer(pid));
    nodesC.service.setLiveSyncConnectionChecker((pid) => mgrC!.hasAnyLiveConnectionForPeer(pid));

    try {
      mgrA.start();
      mgrC.start();
      mgrB.start();
      await waitFor(() => nodesA.service.isPeerReachable(peerC));
      assert.equal(nodesA.service.isPeerReachable(peerC), true);

      // Unpair C from B via deleteNode -> reconcileOutboundNodes MUST clear & broadcast updated peer_neighbors to A!
      nodesB.service.deleteNode(peerC);
      await waitFor(() => !nodesA.service.isPeerReachable(peerC));
      assert.equal(nodesA.service.isPeerReachable(peerC), false);
    } finally {
      mgrB.stop();
      mgrA.stop();
      mgrC.stop();
      await srvA.close();
      await srvC.close();
      nodesA.cleanup();
      nodesB.cleanup();
      nodesC.cleanup();
    }
  });
});
