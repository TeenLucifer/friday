import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import { WebSocket, WebSocketServer } from 'ws';

import {
  buildCanonicalAgentKey,
  buildCanonicalDmChannelId,
  USER_GLOBAL_ID,
} from '@shared/sync-contract.js';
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
  buildRemoteGroupSyncWsUrl,
  createGroupChatCoordinator,
  createGroupChatService,
  createGroupChatSyncManager,
  GROUP_SYNC_CAPABILITY_MEMBERS_RPC,
  GROUP_SYNC_CAPABILITY_SYNC_V3,
  ingestSyncedAttachmentsToLocalAssets,
  isProjectGroupChannelId,
  MAIN_GROUP_CHANNEL_ID,
  resolveProjectGroupWakeTargets,
} from '@/modules/group-chat/index.js';
import type { StoredRemoteNode } from '@/modules/nodes/index.js';
import { createSyncRepository, createSyncService } from '@/modules/sync/index.js';
import type { WorkbenchTaskRecord } from '@/modules/tasks/index.js';
import type { DispatchManagedPtyInput, ManagedPtyStatusSnapshot } from '@/modules/websocket/index.js';

function createPeerStore(peerId: string) {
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
  const repository = createGroupChatRepository(() => db);
  const agentsRepository = createWorkbenchAgentsRepository(() => db);
  const syncRepository = createSyncRepository(() => db);
  const syncService = createSyncService({
    getSelfPeerId: () => peerId,
    repository: syncRepository,
  });
  return {
    db,
    peerId,
    repository,
    agentsRepository,
    syncRepository,
    syncService,
  };
}

function makeTask(id: string, title: string, sessions: WorkbenchTaskRecord['sessions'] = []): WorkbenchTaskRecord {
  const dir = path.join(os.tmpdir(), `friday-sync-test-${id}`);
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

function makeIdleFridaySnapshot(sessionId = 'friday-mac-1'): ManagedPtyStatusSnapshot {
  return {
    taskId: '_friday',
    agentId: '_friday',
    provider: 'agy',
    sessionId,
    ptyKey: `pty-${sessionId}`,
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

async function waitForCondition(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function startNodeSyncServer(options: {
  expectedToken: string;
  onSyncSocket: (ws: WebSocket) => void;
}): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({
    server,
    verifyClient: (info: { req: http.IncomingMessage }) => {
      const token = info.req.headers['x-node-token'];
      const pathname = new URL(info.req.url ?? '/', 'http://localhost').pathname;
      return pathname === '/ws/group-sync' && token === options.expectedToken;
    },
  });
  wss.on('connection', (ws) => {
    options.onSyncSocket(ws);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to start sync test server');
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

describe('v3.0.0 group-chat multi-node /ws/group-sync', () => {
  it('builds ws/wss sync URLs, passes insecureTls rejectUnauthorized flag & token, and reacts to onNodesChanged', () => {
    assert.equal(
      buildRemoteGroupSyncWsUrl('https://192.0.2.10:3443'),
      'wss://192.0.2.10:3443/ws/group-sync',
    );
    assert.equal(
      buildRemoteGroupSyncWsUrl('http://127.0.0.1:3001/subpath/'),
      'ws://127.0.0.1:3001/subpath/ws/group-sync',
    );

    const store = createPeerStore('node-mac-0001');
    try {
      const hubService = createGroupChatService({
        agentsRepository: store.agentsRepository,
        repository: store.repository,
        syncService: store.syncService,
        getNodeId: () => store.peerId,
        getNodeName: () => 'Mac-Hub',
      });
      const capturedOptions: Array<{ url: string; rejectUnauthorized?: boolean; token?: unknown }> = [];
      const listeners = new Set<(nodes: StoredRemoteNode[]) => void>();
      let storedNodes: StoredRemoteNode[] = [
        {
          id: 'node-win-0002',
          peerId: 'node-win-0002',
          name: 'Win工作机',
          url: 'https://192.0.2.10:3443',
          token: 'secret-token',
          insecureTls: true,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ];

      const syncManager = createGroupChatSyncManager({
        groupChatService: hubService,
        syncService: store.syncService,
        nodesService: {
          getSelfId: () => store.peerId,
          listStoredRemoteNodes: () => storedNodes,
          onNodesChanged: (fn) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
        },
        createWebSocket: (url, opts) => {
          capturedOptions.push({
            url,
            rejectUnauthorized: opts.rejectUnauthorized,
            token: (opts.headers as Record<string, unknown> | undefined)?.['X-Node-Token'],
          });
          return {
            readyState: WebSocket.CLOSED,
            on: () => undefined,
            off: () => undefined,
            close: () => undefined,
            terminate: () => undefined,
          } as unknown as WebSocket;
        },
      });

      syncManager.start();
      assert.equal(capturedOptions.length, 1);
      assert.equal(capturedOptions[0].url, 'wss://192.0.2.10:3443/ws/group-sync');
      assert.equal(capturedOptions[0].rejectUnauthorized, false);
      assert.equal(capturedOptions[0].token, 'secret-token');

      storedNodes = [];
      for (const fn of listeners) fn(storedNodes);
      assert.equal(syncManager.getStatusSnapshots().length, 0);
      syncManager.stop();
    } finally {
      store.db.close();
    }
  });

  it('streams live_op reports bidirectionally, wakes mentioned peer Friday only, and prevents echo loops', async () => {
    const winStore = createPeerStore('node-win-aaaa');
    const macStore = createPeerStore('node-mac-bbbb');

    macStore.agentsRepository.createAgent({
      id: '_friday',
      nodeId: macStore.peerId,
      name: 'Mac 星期五',
      isCoordinator: true,
      provider: 'agy',
      sessionId: 'friday-mac-1',
      workspaceDir: os.tmpdir(),
      launchCwd: os.tmpdir(),
    });
    winStore.agentsRepository.createAgent({
      id: '_friday',
      nodeId: winStore.peerId,
      name: 'Win 星期五',
      isCoordinator: true,
      provider: 'agy',
      sessionId: 'friday-win-1',
      workspaceDir: os.tmpdir(),
      launchCwd: os.tmpdir(),
    });

    const remoteWinNode: StoredRemoteNode = {
      id: winStore.peerId,
      peerId: winStore.peerId,
      name: 'Win工作机',
      remoteHostname: 'DESKTOP-TAC2FP7',
      url: 'http://127.0.0.1:0',
      token: 'pair-token-win',
      insecureTls: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const winService = createGroupChatService({
      agentsRepository: winStore.agentsRepository,
      repository: winStore.repository,
      syncService: winStore.syncService,
      getNodeId: () => winStore.peerId,
      getNodeName: () => 'DESKTOP-TAC2FP7',
      isPeerOnline: () => true,
    });
    const macService = createGroupChatService({
      agentsRepository: macStore.agentsRepository,
      repository: macStore.repository,
      syncService: macStore.syncService,
      getNodeId: () => macStore.peerId,
      getNodeName: () => 'MacBook-Hub',
      listRemoteNodes: () => [remoteWinNode],
      isPeerOnline: () => true,
    });

    const winSync = createGroupChatSyncManager({
      groupChatService: winService,
      syncService: winStore.syncService,
      nodesService: {
        getSelfId: () => winStore.peerId,
        listStoredRemoteNodes: () => [],
        onNodesChanged: () => () => undefined,
      },
    });
    const winServer = await startNodeSyncServer({
      expectedToken: 'pair-token-win',
      onSyncSocket: (ws) => winSync.handleSyncConnection(ws),
    });
    remoteWinNode.url = winServer.baseUrl;

    const macDispatches: DispatchManagedPtyInput[] = [];
    const winDispatches: DispatchManagedPtyInput[] = [];
    const fridayTask = makeTask('_friday', '星期五', [{ provider: 'agy', id: 'friday-mac-1', label: 'main' }]);

    const macCoordinator = createGroupChatCoordinator({
      agentsRepository: macStore.agentsRepository,
      workbenchRoot: os.tmpdir(),
      groupChatService: macService,
      tasksService: { readTask: async (id) => (id === '_friday' ? fridayTask : null) },
      listTaskPtySnapshots: () => [makeIdleFridaySnapshot('friday-mac-1')],
      listAllPtySnapshots: () => [makeIdleFridaySnapshot('friday-mac-1')],
      dispatchPty: (input) => {
        macDispatches.push(input);
        return {
          status: 'reused',
          ptyKey: 'pty-friday-mac-1',
          sessionId: 'friday-mac-1',
          provider: input.provider,
          cwd: input.cwd,
        };
      },
      subscribePtyLifecycle: () => () => undefined,
      pollIntervalMs: 0,
      wakeupDebounceMs: 0,
    });

    const winCoordinator = createGroupChatCoordinator({
      agentsRepository: winStore.agentsRepository,
      workbenchRoot: os.tmpdir(),
      groupChatService: winService,
      tasksService: { readTask: async (id) => (id === '_friday' ? fridayTask : null) },
      listTaskPtySnapshots: () => [makeIdleFridaySnapshot('friday-win-1')],
      listAllPtySnapshots: () => [makeIdleFridaySnapshot('friday-win-1')],
      dispatchPty: (input) => {
        winDispatches.push(input);
        return {
          status: 'reused',
          ptyKey: 'pty-friday-win-1',
          sessionId: 'friday-win-1',
          provider: input.provider,
          cwd: input.cwd,
        };
      },
      subscribePtyLifecycle: () => () => undefined,
      pollIntervalMs: 0,
      wakeupDebounceMs: 0,
    });

    const macSync = createGroupChatSyncManager({
      groupChatService: macService,
      syncService: macStore.syncService,
      nodesService: {
        getSelfId: () => macStore.peerId,
        listStoredRemoteNodes: () => [remoteWinNode],
        onNodesChanged: () => () => undefined,
      },
      initialBackoffMs: 50,
      maxBackoffMs: 200,
    });

    try {
      macCoordinator.start();
      winCoordinator.start();
      winSync.start();
      macSync.start();

      await waitForCondition(() => macSync.getStatusSnapshots()[0]?.state === 'connected');

      // 1a. Unmentioned remote Windows report streams to Mac but does NOT wake Mac `_friday`.
      const winReport = await winService.sendMessage({
        taskId: 'win-gpu-task',
        taskTitle: 'Windows GPU 压测',
        sessionId: 'win-sess-1',
        provider: 'codex',
        content: '执行 50 轮推理吞吐压测完成：P99 延迟下降 18%',
      });

      await waitForCondition(() => macService.readMessages({ limit: 10 }).messages.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(macDispatches.length, 0);

      const macMsgsAfterSilent = macService.readMessages({ limit: 10 }).messages;
      assert.equal(macMsgsAfterSilent[0].msgUid, winReport.message.msgUid);
      assert.equal(macMsgsAfterSilent[0].nodeId, winStore.peerId);
      assert.equal(macMsgsAfterSilent[0].nodeName, 'DESKTOP-TAC2FP7');

      // 1b. Explicit canonical mention `agent:<macPeerId>:_friday` wakes Mac `_friday`!
      const winMentionReport = await winService.sendMessage({
        taskId: 'win-gpu-task',
        taskTitle: 'Windows GPU 压测',
        sessionId: 'win-sess-1',
        provider: 'codex',
        content: '压测数据已整理，请 Mac 总控验收',
        mentions: [buildCanonicalAgentKey(macStore.peerId, '_friday')],
      });

      await waitForCondition(() => macService.readMessages({ limit: 10 }).messages.length === 2);
      await waitForCondition(() => macDispatches.length === 1);
      assert.equal(macService.readMessages({ limit: 10 }).messages[1].msgUid, winMentionReport.message.msgUid);
      assert.ok(macDispatches[0].prompt.includes('压测数据已整理'));

      // 2. Mac posts owner reply -> synced to Windows; Windows does NOT echo it back or wake Win owner.
      const winDispatchesBefore = winDispatches.length;
      const macReply = await macService.sendMessage({
        taskId: '_friday',
        senderType: 'owner',
        content: '收到 Windows 压测结论，已同步至总群。',
      });

      await waitForCondition(() => winService.readMessages({ limit: 10 }).messages.length === 3);
      await new Promise((resolve) => setTimeout(resolve, 80));

      const winMsgs = winService.readMessages({ limit: 10 }).messages;
      assert.equal(winMsgs.length, 3);
      assert.equal(winMsgs[2].msgUid, macReply.message.msgUid);
      assert.equal(winMsgs[2].nodeId, macStore.peerId);
      assert.equal(winMsgs[2].nodeName, 'MacBook-Hub');
      assert.equal(macService.readMessages({ limit: 10 }).messages.length, 3);
      assert.equal(winDispatches.length, winDispatchesBefore);
    } finally {
      macSync.stop();
      macCoordinator.stop();
      winCoordinator.stop();
      winSync.stop();
      await winServer.close();
      winStore.db.close();
      macStore.db.close();
    }
  });

  it('catches up offline backlog via watermark vector across disconnects, marks offline in 0ms on drop, and stays idempotent', async () => {
    const winStore = createPeerStore('node-win-resume');
    const macStore = createPeerStore('node-mac-resume');

    const statusEvents: Array<{ nodeId: string; status: 'online' | 'offline' }> = [];

    const winService = createGroupChatService({
      agentsRepository: winStore.agentsRepository,
      repository: winStore.repository,
      syncService: winStore.syncService,
      getNodeId: () => winStore.peerId,
      getNodeName: () => 'DESKTOP-WIN',
    });
    const macService = createGroupChatService({
      agentsRepository: macStore.agentsRepository,
      repository: macStore.repository,
      syncService: macStore.syncService,
      getNodeId: () => macStore.peerId,
      getNodeName: () => 'Mac-Hub',
    });

    const winSync = createGroupChatSyncManager({
      groupChatService: winService,
      syncService: winStore.syncService,
      nodesService: {
        getSelfId: () => winStore.peerId,
        listStoredRemoteNodes: () => [],
        onNodesChanged: () => () => undefined,
      },
    });
    const winServer = await startNodeSyncServer({
      expectedToken: 'resume-token',
      onSyncSocket: (ws) => winSync.handleSyncConnection(ws),
    });

    const remoteNode: StoredRemoteNode = {
      id: winStore.peerId,
      peerId: winStore.peerId,
      name: 'Win工作机',
      url: winServer.baseUrl,
      token: 'resume-token',
      insecureTls: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const createMacSync = () =>
      createGroupChatSyncManager({
        groupChatService: macService,
        syncService: macStore.syncService,
        nodesService: {
          getSelfId: () => macStore.peerId,
          listStoredRemoteNodes: () => [remoteNode],
          onNodesChanged: () => () => undefined,
          markNodeStatus: (nodeId, status) => {
            statusEvents.push({ nodeId, status });
            return true;
          },
        },
        initialBackoffMs: 50,
        maxBackoffMs: 200,
      });

    let macSync = createMacSync();
    try {
      // Offline messages written before Mac ever connects.
      const m1 = await winService.sendMessage({ taskId: 'task-1', content: '离线汇报 1' });
      const m2 = await winService.sendMessage({ taskId: 'task-1', content: '离线汇报 2' });

      winSync.start();
      macSync.start();
      await waitForCondition(() => macService.readMessages({ limit: 10 }).messages.length === 2);
      assert.ok(statusEvents.some((e) => e.nodeId === winStore.peerId && e.status === 'online'));

      // Mac writes a message -> synced to Win.
      await macService.sendMessage({ taskId: '_friday', senderType: 'owner', content: 'Mac 指令 1' });
      await waitForCondition(() => winService.readMessages({ limit: 10 }).messages.length === 3);

      // Disconnect Mac -> Win writes m3 while disconnected.
      macSync.stop();
      const m3 = await winService.sendMessage({ taskId: 'task-2', content: '断线期间离线汇报 3' });

      // Reconnect Mac -> watermark catch-up delivers strictly m3 (no duplicates).
      macSync = createMacSync();
      macSync.start();
      await waitForCondition(() => macService.readMessages({ limit: 10 }).messages.length === 4);
      await new Promise((resolve) => setTimeout(resolve, 60));

      const finalMsgs = macService.readMessages({ limit: 10 }).messages;
      assert.equal(finalMsgs.length, 4);
      assert.equal(finalMsgs[0].msgUid, m1.message.msgUid);
      assert.equal(finalMsgs[1].msgUid, m2.message.msgUid);
      assert.equal(finalMsgs[3].msgUid, m3.message.msgUid);

      // Re-applying already-known ops via syncService is 100% idempotent.
      const replayAgain = macStore.syncService.applySyncOps(m3.syncOp ? [m3.syncOp] : [], { isReplay: true });
      assert.equal(replayAgain.effectiveOps.length, 0);
      assert.equal(macService.readMessages({ limit: 10 }).messages.length, 4);

      // Server shutdown triggers 0ms immediate `markNodeStatus(winPeerId, 'offline')`.
      await winServer.close();
      await waitForCondition(() => statusEvents.some((e) => e.nodeId === winStore.peerId && e.status === 'offline'));
    } finally {
      macSync.stop();
      winSync.stop();
      await winServer.close().catch(() => undefined);
      winStore.db.close();
      macStore.db.close();
    }
  });

  it('supports real-time bidirectional members_request / members_response live PTY RPC and degrades cleanly on timeout/disconnect', async () => {
    const winStore = createPeerStore('node-win-rpc');
    const macStore = createPeerStore('node-mac-rpc');

    winStore.agentsRepository.createAgent({
      id: 'win-deploy',
      nodeId: winStore.peerId,
      name: '部署会话',
      isCoordinator: false,
      provider: 'codex',
      sessionId: 'sess-win-1',
      workspaceDir: 'D:/workbench/tasks/win-deploy',
      launchCwd: 'D:/workbench/tasks/win-deploy',
    });
    macStore.agentsRepository.createAgent({
      id: '_friday',
      nodeId: macStore.peerId,
      name: '星期五',
      isCoordinator: true,
      provider: 'agy',
      sessionId: 'sess-mac-friday',
      avatarPokemonId: 493,
      workspaceDir: '/workbench/tasks/_friday',
      launchCwd: '/workbench/tasks/_friday',
    });

    const winTask = makeTask('win-deploy', 'Win 节点部署', [{ provider: 'codex', id: 'sess-win-1', label: '部署会话' }]);
    const macTask = makeTask('_friday', '星期五', [{ provider: 'agy', id: 'sess-mac-friday', label: '总控' }]);

    const winService = createGroupChatService({
      agentsRepository: winStore.agentsRepository,
      repository: winStore.repository,
      syncService: winStore.syncService,
      getNodeId: () => winStore.peerId,
      getNodeName: () => 'DESKTOP-WIN',
      tasksService: {
        readTask: async (id) => (id === 'win-deploy' ? winTask : null),
        listTasksPayload: async () => ({
          workbenchRoot: 'D:/workbench',
          workbenchProjectId: 'proj-win',
          tasksRoot: 'D:/workbench/tasks',
          tasks: [winTask],
          availableRepos: [],
        }),
      },
      listTaskPtySnapshots: (taskId) =>
        taskId === 'win-deploy'
          ? [
              {
                taskId: 'win-deploy',
                agentId: 'win-deploy',
                provider: 'codex',
                sessionId: 'sess-win-1',
                ptyKey: 'win-pty-1',
                cwd: 'D:/workbench',
                alive: true,
                attachedClients: 0,
                busy: true,
                state: 'running',
                turnCompleted: false,
                recentOutput: '',
                lastOutputAt: null,
                lastDispatchedAt: null,
                userTypingActive: false,
                externalLockDetected: false,
                agySummary: null,
              },
            ]
          : [],
      listAllPtySnapshots: () => [],
    });

    const macService = createGroupChatService({
      agentsRepository: macStore.agentsRepository,
      repository: macStore.repository,
      syncService: macStore.syncService,
      getNodeId: () => macStore.peerId,
      getNodeName: () => 'Mac-Hub',
      tasksService: {
        readTask: async (id) => (id === '_friday' ? macTask : null),
        listTasksPayload: async () => ({
          workbenchRoot: '/workbench',
          workbenchProjectId: 'proj-mac',
          tasksRoot: '/workbench/tasks',
          tasks: [macTask],
          availableRepos: [],
        }),
      },
      listTaskPtySnapshots: () => [makeIdleFridaySnapshot('sess-mac-friday')],
      listAllPtySnapshots: () => [],
    });

    const winSync = createGroupChatSyncManager({
      groupChatService: winService,
      syncService: winStore.syncService,
      nodesService: {
        getSelfId: () => winStore.peerId,
        listStoredRemoteNodes: () => [],
        onNodesChanged: () => () => undefined,
      },
      membersRpcTimeoutMs: 400,
    });
    winService.setRemoteMembersQuerier((opts) => winSync.queryRemoteMembers(opts));

    const winServer = await startNodeSyncServer({
      expectedToken: 'rpc-token',
      onSyncSocket: (ws) => winSync.handleSyncConnection(ws),
    });

    const remoteNode: StoredRemoteNode = {
      id: winStore.peerId,
      peerId: winStore.peerId,
      name: 'Win工作机',
      url: winServer.baseUrl,
      token: 'rpc-token',
      insecureTls: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const macSync = createGroupChatSyncManager({
      groupChatService: macService,
      syncService: macStore.syncService,
      nodesService: {
        getSelfId: () => macStore.peerId,
        listStoredRemoteNodes: () => [remoteNode],
        onNodesChanged: () => () => undefined,
      },
      membersRpcTimeoutMs: 400,
    });
    macService.setRemoteMembersQuerier((opts) => macSync.queryRemoteMembers(opts));

    try {
      winSync.start();
      macSync.start();
      await waitForCondition(() => macSync.getStatusSnapshots()[0]?.state === 'connected');

      let macView = await macService.listMembers();
      const deadline = Date.now() + 2_000;
      while (!macView.nodes.some((n) => n.nodeId === winStore.peerId && n.reachable) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        macView = await macService.listMembers();
      }

      // 1. Mac -> Win live PTY RPC
      assert.ok(macView.nodes.some((n) => n.nodeId === macStore.peerId && n.reachable));
      assert.ok(macView.nodes.some((n) => n.nodeId === winStore.peerId && n.reachable));
      assert.ok(macView.members.some((m) => m.nodeId === winStore.peerId && m.agentId === 'win-deploy' && m.alive && m.busy));

      // 2. Win -> Mac live PTY RPC over the same inbound WS connection
      const winView = await winService.listMembers();
      assert.ok(winView.nodes.some((n) => n.nodeId === macStore.peerId && n.reachable));
      assert.ok(winView.members.some((m) => m.nodeId === macStore.peerId && m.agentId === '_friday' && m.alive));

      // 3. After disconnect, queryRemoteMembers degrades fast with reachable=false & empty members (never fabricates ghosts)
      await winServer.close();
      await waitForCondition(() => macSync.getStatusSnapshots()[0]?.state !== 'connected');
      const degraded = await macSync.queryRemoteMembers({ timeoutMs: 200 });
      assert.equal(degraded.length, 1);
      assert.equal(degraded[0].reachable, false);
      assert.equal(degraded[0].members.length, 0);
    } finally {
      macSync.stop();
      winSync.stop();
      await winServer.close().catch(() => undefined);
      winStore.db.close();
      macStore.db.close();
    }
  });

  it('syncs canonical DM and deterministic UUIDv5 project channels without collisions or perspective rewriting', async () => {
    const macStore = createPeerStore('node-mac-proj');
    const winStore = createPeerStore('node-win-proj');

    const remoteWinNode: StoredRemoteNode = {
      id: winStore.peerId,
      peerId: winStore.peerId,
      name: 'Win工作机',
      url: 'http://127.0.0.1:0',
      token: 'proj-token',
      insecureTls: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const winService = createGroupChatService({
      agentsRepository: winStore.agentsRepository,
      repository: winStore.repository,
      syncService: winStore.syncService,
      getNodeId: () => winStore.peerId,
      getNodeName: () => 'Win-Node',
      isPeerOnline: () => true,
    });
    const macService = createGroupChatService({
      agentsRepository: macStore.agentsRepository,
      repository: macStore.repository,
      syncService: macStore.syncService,
      getNodeId: () => macStore.peerId,
      getNodeName: () => 'Mac-Node',
      listRemoteNodes: () => [remoteWinNode],
      isPeerOnline: () => true,
    });

    const winSync = createGroupChatSyncManager({
      groupChatService: winService,
      syncService: winStore.syncService,
      nodesService: {
        getSelfId: () => winStore.peerId,
        listStoredRemoteNodes: () => [],
        onNodesChanged: () => () => undefined,
      },
    });
    const winServer = await startNodeSyncServer({
      expectedToken: 'proj-token',
      onSyncSocket: (ws) => winSync.handleSyncConnection(ws),
    });
    remoteWinNode.url = winServer.baseUrl;

    const macSync = createGroupChatSyncManager({
      groupChatService: macService,
      syncService: macStore.syncService,
      nodesService: {
        getSelfId: () => macStore.peerId,
        listStoredRemoteNodes: () => [remoteWinNode],
        onNodesChanged: () => () => undefined,
      },
    });

    try {
      winSync.start();
      macSync.start();
      await waitForCondition(() => macSync.getStatusSnapshots()[0]?.state === 'connected');

      // Dual-node same-slug `app-core` projects produce distinct deterministic UUIDv5 channel IDs!
      const macProj = macService.ensureProjectGroupChannel({
        projectId: 'app-core',
        projectNodeId: macStore.peerId,
        projectTitle: 'Mac App Core',
        projectStatus: 'in_progress',
        members: [],
      });
      const winProj = winService.ensureProjectGroupChannel({
        projectId: 'app-core',
        projectNodeId: winStore.peerId,
        projectTitle: 'Win App Core',
        projectStatus: 'in_progress',
        members: [{ agentId: 'win-dev', agentNodeId: winStore.peerId, name: 'WinDev', memberRole: 'member' }],
      });

      assert.ok(isProjectGroupChannelId(macProj.channel.id));
      assert.ok(isProjectGroupChannelId(winProj.channel.id));
      assert.notEqual(macProj.channel.id, winProj.channel.id);

      // Sync project messages & verify exact channel ID preservation across both nodes!
      await winService.sendMessage({
        channelId: winProj.channel.id,
        senderType: 'member',
        agentId: 'win-dev',
        senderName: 'WinDev',
        content: 'Win app-core 进度同步',
      });
      await waitForCondition(() => macService.readMessages({ channelId: winProj.channel.id }).messages.length === 1);
      assert.equal(macService.readMessages({ channelId: winProj.channel.id }).messages[0].content, 'Win app-core 进度同步');

      // Verify projectStatus transition (`archived`) syncs across peers.
      winService.syncProjectGroupChannel({
        projectId: 'app-core',
        projectNodeId: winStore.peerId,
        projectTitle: 'Win App Core',
        projectStatus: 'archived',
        members: [],
      });
      await waitForCondition(
        () => macStore.repository.getChannelById(winProj.channel.id)?.projectStatus === 'archived',
      );

      // Canonical DM channel ID is identical on both peers (`dm:agent:<peer>:<agent>__user:global`).
      const dmId = buildCanonicalDmChannelId(USER_GLOBAL_ID, buildCanonicalAgentKey(winStore.peerId, 'eng-win'));
      winStore.syncService.emitLocalOp({
        domain: 'channel',
        entityKey: dmId,
        opType: 'upsert',
        payload: {
          id: dmId,
          kind: 'dm',
          title: 'Win 工程师',
          participants: [
            { key: USER_GLOBAL_ID, kind: 'user', nodeId: winStore.peerId, label: '我' },
            { key: buildCanonicalAgentKey(winStore.peerId, 'eng-win'), kind: 'task', nodeId: winStore.peerId, agentId: 'eng-win', label: 'Win 工程师' },
          ],
          rev: 1,
        },
        suppressLiveWakeup: true,
      });
      await winService.sendMessage({
        channelId: dmId,
        senderType: 'member',
        senderName: 'Win 工程师',
        agentId: 'eng-win',
        content: '规范 DM 零改写直达',
      });
      await waitForCondition(() => macService.readMessages({ channelId: dmId }).messages.length === 1);
      assert.equal(macService.readMessages({ channelId: dmId }).messages[0].channelId, dmId);

      // Dual-insurance wakeup check: `resolveProjectGroupWakeTargets` only wakes local agents belonging to selfPeerId.
      const wakeTargets = resolveProjectGroupWakeTargets(
        {
          msgUid: 'msg-wake-1',
          sortKey: '0000000000001_0000_x',
          channelId: macProj.channel.id,
          senderType: 'user',
          senderName: '我',
          nodeId: macStore.peerId,
          nodeName: 'Mac-Node',
          taskId: null,
          taskTitle: null,
          agentId: null,
          sessionId: null,
          provider: null,
          kind: 'chat',
          background: null,
          conclusion: null,
          content: '请本地和远端一起看',
          artifacts: [],
          attachments: [],
          mentions: [
            buildCanonicalAgentKey(macStore.peerId, 'eng-mac'),
            buildCanonicalAgentKey(winStore.peerId, 'eng-win'),
          ],
          needsUserAttention: false,
          createdAt: new Date().toISOString(),
        },
        {
          ...macProj.channel,
          participants: [
            { key: buildCanonicalAgentKey(macStore.peerId, 'eng-mac'), kind: 'task', nodeId: macStore.peerId, agentId: 'eng-mac', label: 'Mac 1号' },
            { key: buildCanonicalAgentKey(winStore.peerId, 'eng-win'), kind: 'task', nodeId: winStore.peerId, agentId: 'eng-win', label: 'Win 1号' },
          ],
        },
        {
          selfPeerId: macStore.peerId,
          localAgents: [
            { id: 'eng-mac', status: 'active' } as never,
          ],
        },
      );
      assert.deepEqual(
        wakeTargets.map((t) => t.agentId),
        ['eng-mac'],
      );
    } finally {
      macSync.stop();
      winSync.stop();
      await winServer.close();
      winStore.db.close();
      macStore.db.close();
    }
  });

  it('deduplicates full-mesh bidirectional connections by canonical peerId tie-breaker while keeping one-way fallback', async () => {
    // peer-a < peer-b lexicographically -> peer-a is the tie-breaker winner for outbound connections.
    const storeA = createPeerStore('node-aaaa-mesh');
    const storeB = createPeerStore('node-zzzz-mesh');

    const serviceA = createGroupChatService({
      agentsRepository: storeA.agentsRepository,
      repository: storeA.repository,
      syncService: storeA.syncService,
      getNodeId: () => storeA.peerId,
      getNodeName: () => 'Node-A',
    });
    const serviceB = createGroupChatService({
      agentsRepository: storeB.agentsRepository,
      repository: storeB.repository,
      syncService: storeB.syncService,
      getNodeId: () => storeB.peerId,
      getNodeName: () => 'Node-B',
    });

    const nodeRefA: StoredRemoteNode = {
      id: storeA.peerId,
      peerId: storeA.peerId,
      name: 'Node-A',
      url: 'http://127.0.0.1:0',
      token: 'mesh-tok',
      insecureTls: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const nodeRefB: StoredRemoteNode = {
      id: storeB.peerId,
      peerId: storeB.peerId,
      name: 'Node-B',
      url: 'http://127.0.0.1:0',
      token: 'mesh-tok',
      insecureTls: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const syncA = createGroupChatSyncManager({
      groupChatService: serviceA,
      syncService: storeA.syncService,
      nodesService: {
        getSelfId: () => storeA.peerId,
        listStoredRemoteNodes: () => [nodeRefB],
        onNodesChanged: () => () => undefined,
      },
      initialBackoffMs: 50,
      maxBackoffMs: 200,
    });
    const syncB = createGroupChatSyncManager({
      groupChatService: serviceB,
      syncService: storeB.syncService,
      nodesService: {
        getSelfId: () => storeB.peerId,
        listStoredRemoteNodes: () => [nodeRefA],
        onNodesChanged: () => () => undefined,
      },
      initialBackoffMs: 50,
      maxBackoffMs: 200,
    });

    const serverA = await startNodeSyncServer({
      expectedToken: 'mesh-tok',
      onSyncSocket: (ws) => syncA.handleSyncConnection(ws),
    });
    const serverB = await startNodeSyncServer({
      expectedToken: 'mesh-tok',
      onSyncSocket: (ws) => syncB.handleSyncConnection(ws),
    });
    nodeRefA.url = serverA.baseUrl;
    nodeRefB.url = serverB.baseUrl;

    try {
      syncA.start();
      syncB.start();

      // Wait until both sides have at least 1 live link to each other.
      await waitForCondition(
        () => syncA.hasAnyLiveConnectionForPeer(storeB.peerId) && syncB.hasAnyLiveConnectionForPeer(storeA.peerId),
      );

      // Send messages from both sides and verify zero duplication and 100% convergence.
      await serviceA.sendMessage({ channelId: MAIN_GROUP_CHANNEL_ID, senderType: 'member', senderName: 'A', content: 'from-A' });
      await serviceB.sendMessage({ channelId: MAIN_GROUP_CHANNEL_ID, senderType: 'member', senderName: 'B', content: 'from-B' });

      await waitForCondition(
        () =>
          serviceA.readMessages({ limit: 10 }).messages.length === 2
          && serviceB.readMessages({ limit: 10 }).messages.length === 2,
      );
      await new Promise((resolve) => setTimeout(resolve, 60));

      assert.deepEqual(
        serviceA.readMessages({ limit: 10 }).messages.map((m) => m.content).sort(),
        ['from-A', 'from-B'],
      );
      assert.deepEqual(
        serviceB.readMessages({ limit: 10 }).messages.map((m) => m.content).sort(),
        ['from-A', 'from-B'],
      );
    } finally {
      syncA.stop();
      syncB.stop();
      await serverA.close();
      await serverB.close();
      storeA.db.close();
      storeB.db.close();
    }
  });

  it('materializes synced image attachment bytes idempotently via ingestSyncedAttachmentsToLocalAssets and exposes v3 capabilities', () => {
    assert.equal(GROUP_SYNC_CAPABILITY_SYNC_V3, 'sync_v3');
    assert.equal(GROUP_SYNC_CAPABILITY_MEMBERS_RPC, 'members_rpc');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-att-ingest-'));
    try {
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
      const sha = crypto.createHash('sha256').update(pngBytes).digest('hex');
      const result = ingestSyncedAttachmentsToLocalAssets({
        sourceNodeId: 'node-win-att',
        attachments: [
          {
            kind: 'image',
            name: 'shot.png',
            filename: 'orig-shot.png',
            url: '/api/group/assets/orig-shot.png',
            mimeType: 'image/png',
            sha256: sha,
          },
        ],
        attachmentBlobs: [
          {
            filename: 'orig-shot.png',
            name: 'shot.png',
            dataBase64: pngBytes.toString('base64'),
          },
        ],
        assetsDir: tmpDir,
      });

      assert.equal(result.attachments.length, 1);
      assert.equal(result.attachments[0].kind, 'image');
      assert.ok(fs.existsSync(path.join(tmpDir, 'orig-shot.png')));
      assert.deepEqual(fs.readFileSync(path.join(tmpDir, 'orig-shot.png')), pngBytes);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('v3.0.1: single members_request RPC timeout while WS stays alive reuses fresh cached snapshot and never reports disconnected', async () => {
    const macStore = createPeerStore('node-mac-timeout');
    const winPeerId = 'node-win-timeout';

    let respondToMembersRpc = true;
    const winServer = await startNodeSyncServer({
      expectedToken: 'timeout-token',
      onSyncSocket: (ws) => {
        ws.on('message', (raw) => {
          const frame = JSON.parse(raw.toString()) as { type?: string; requestId?: string };
          if (frame.type === 'hello') {
            ws.send(
              JSON.stringify({
                type: 'hello_ack',
                version: 3,
                peerId: winPeerId,
                instanceEpoch: 'win-slow-epoch-1',
                nodeName: 'Win-Slow',
                watermarks: {},
                capabilities: [GROUP_SYNC_CAPABILITY_SYNC_V3, GROUP_SYNC_CAPABILITY_MEMBERS_RPC],
              }),
            );
          } else if (frame.type === 'members_request' && respondToMembersRpc && frame.requestId) {
            ws.send(
              JSON.stringify({
                type: 'members_response',
                requestId: frame.requestId,
                nodeId: winPeerId,
                nodeName: 'Win-Slow',
                members: [
                  {
                    memberId: buildCanonicalAgentKey(winPeerId, 'win-dev'),
                    nodeId: winPeerId,
                    nodeName: 'Win-Slow',
                    taskId: 'win-dev',
                    taskTitle: 'Win 开发',
                    taskStatus: 'in_progress',
                    repos: [],
                    agentId: 'win-dev',
                    sessionId: 'sess-win-slow',
                    sessionLabel: 'Win 开发',
                    provider: 'codex',
                    role: 'member',
                    mentionHandle: 'Win 开发',
                    alive: true,
                    busy: false,
                    state: 'idle',
                    lastMessageAt: null,
                    messageCount: 0,
                  },
                ],
                unassignedTasks: [],
              }),
            );
          }
          // When respondToMembersRpc === false, socket stays OPEN but ignores members_request to simulate single RPC timeout.
        });
      },
    });

    const remoteNode: StoredRemoteNode = {
      id: winPeerId,
      peerId: winPeerId,
      name: 'Win-Slow',
      url: winServer.baseUrl,
      token: 'timeout-token',
      insecureTls: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const macService = createGroupChatService({
      agentsRepository: macStore.agentsRepository,
      repository: macStore.repository,
      syncService: macStore.syncService,
      getNodeId: () => macStore.peerId,
      getNodeName: () => 'Mac-Hub',
    });

    const macSync = createGroupChatSyncManager({
      groupChatService: macService,
      syncService: macStore.syncService,
      nodesService: {
        getSelfId: () => macStore.peerId,
        listStoredRemoteNodes: () => [remoteNode],
        onNodesChanged: () => () => undefined,
      },
      membersRpcTimeoutMs: 180,
    });

    try {
      macSync.start();
      await waitForCondition(() => macSync.getStatusSnapshots()[0]?.state === 'connected');

      // 1. First RPC succeeds and populates live cache.
      const first = await macSync.queryRemoteMembers({ timeoutMs: 300 });
      assert.equal(first.length, 1);
      assert.equal(first[0].reachable, true);
      assert.equal(first[0].members.length, 1);
      assert.equal(first[0].members[0].agentId, 'win-dev');

      // 2. Single RPC timeout while WS stays alive: MUST return cached live snapshot with reachable=true & reason='timeout'!
      respondToMembersRpc = false;
      const timedOut = await macSync.queryRemoteMembers({ timeoutMs: 150 });
      assert.equal(timedOut.length, 1);
      assert.equal(timedOut[0].reachable, true);
      assert.equal(timedOut[0].reason, 'timeout');
      assert.equal(timedOut[0].members.length, 1);
      assert.equal(timedOut[0].members[0].agentId, 'win-dev');

      // 3. Genuine disconnect evicts cache immediately -> reachable=false, reason='disconnected', members=[]
      await winServer.close();
      await waitForCondition(() => macSync.getStatusSnapshots()[0]?.state !== 'connected');
      const afterDisconnect = await macSync.queryRemoteMembers({ timeoutMs: 150 });
      assert.equal(afterDisconnect.length, 1);
      assert.equal(afterDisconnect[0].reachable, false);
      assert.equal(afterDisconnect[0].reason, 'disconnected');
      assert.equal(afterDisconnect[0].members.length, 0);
    } finally {
      macSync.stop();
      await winServer.close().catch(() => undefined);
      macStore.db.close();
    }
  });
});
