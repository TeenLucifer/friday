import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';

import { getOrCreateLocalDispatchToken } from '@/modules/auth/index.js';
import { createGroupChatRepository } from '@/modules/database/index.js';
import {
  rewriteAttachmentsNodePerspective,
  rewriteContentInlineMentionsForPerspective,
  rewriteDmChannelIdNodePerspective,
  rewriteDmChannelNodePerspective,
  rewriteMentionNodePerspective,
  rewriteProjectChannelNodePerspective,
} from '@/modules/group-chat/group-chat.sync.js';
import {
  buildNodeSyncCursorId,
  buildRemoteGroupSyncWsUrl,
  createGroupChatCoordinator,
  createGroupChatRouter,
  createGroupChatService,
  createGroupChatSyncManager,
  ingestSyncedAttachmentsToHubAssets,
  ingestSyncedAttachmentsToLocalAssets,
  resolveDmWakeTargets,
  resolveProjectGroupWakeTargets,
} from '@/modules/group-chat/index.js';
import type { StoredRemoteNode } from '@/modules/nodes/index.js';
import type { WorkbenchTaskRecord } from '@/modules/tasks/index.js';
import type { DispatchManagedPtyInput, ManagedPtyStatusSnapshot } from '@/modules/websocket/index.js';

const GROUP_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS group_channels (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('group', 'dm')),
    title TEXT NOT NULL,
    avatar TEXT,
    project_node_id TEXT,
    project_id TEXT,
    project_status TEXT,
    participants_json TEXT NOT NULL DEFAULT '[]',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT OR IGNORE INTO group_channels (id, kind, title, participants_json)
VALUES ('group', 'group', '总工作群', '[]');
CREATE TABLE IF NOT EXISTS group_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    msg_uid TEXT NOT NULL UNIQUE,
    channel_id TEXT NOT NULL DEFAULT 'group',
    sender_type TEXT NOT NULL CHECK (sender_type IN ('owner', 'member', 'user', 'system')),
    sender_name TEXT NOT NULL,
    node_id TEXT NOT NULL DEFAULT 'local',
    node_name TEXT NOT NULL DEFAULT '',
    task_id TEXT,
    task_title TEXT,
    agent_id TEXT,
    session_id TEXT,
    provider TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('report', 'chat', 'system_fallback')),
    background TEXT,
    conclusion TEXT,
    content TEXT NOT NULL DEFAULT '',
    artifacts_json TEXT NOT NULL DEFAULT '[]',
    attachments_json TEXT NOT NULL DEFAULT '[]',
    mentions_json TEXT NOT NULL DEFAULT '[]',
    needs_user_attention INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_group_messages_channel_id ON group_messages(channel_id, id);
CREATE TABLE IF NOT EXISTS group_cursors (
    reader_id TEXT PRIMARY KEY NOT NULL,
    last_message_id INTEGER NOT NULL DEFAULT 0,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`;

function createEmptyAgentsRepo() {
  return {
    listAgents: () => [],
    getAgent: () => null,
    getAgentBySession: () => null,
    updateAgent: () => null,
  };
}

function createMemoryRepo() {
  const db = new Database(':memory:');
  db.exec(GROUP_TABLES_SQL);
  return {
    db,
    repository: createGroupChatRepository(() => db),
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

function makeIdleFridaySnapshot(): ManagedPtyStatusSnapshot {
  return {
    taskId: '_friday',
    provider: 'agy',
    sessionId: 'friday-mac-1',
    ptyKey: 'mac-friday-pty',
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

describe('group-chat multi-node /ws/group-sync', () => {
  it('builds ws/wss sync URLs and passes insecureTls rejectUnauthorized flag to WebSocket client', () => {
    assert.equal(
      buildRemoteGroupSyncWsUrl('https://192.0.2.10:3443'),
      'wss://192.0.2.10:3443/ws/group-sync',
    );
    assert.equal(
      buildRemoteGroupSyncWsUrl('http://127.0.0.1:3001/subpath/'),
      'ws://127.0.0.1:3001/subpath/ws/group-sync',
    );

    const { db, repository } = createMemoryRepo();
    try {
      const hubService = createGroupChatService({ agentsRepository: createEmptyAgentsRepo(), repository, getNodeName: () => 'Mac-Hub' });
      const capturedOptions: Array<{ url: string; rejectUnauthorized?: boolean; token?: unknown }> = [];
      const listeners = new Set<(nodes: StoredRemoteNode[]) => void>();
      let storedNodes: StoredRemoteNode[] = [
        {
          id: 'node-win',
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
        nodesService: {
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
          // Return an inert fake socket so no real network connection is attempted.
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

      // Dynamic removal via nodesService.onNodesChanged clears outbound entry.
      storedNodes = [];
      for (const fn of listeners) fn(storedNodes);
      assert.equal(syncManager.getSyncStatuses().length, 0);
      syncManager.stop();
    } finally {
      db.close();
    }
  });

  it('streams upstream real-time reports to Hub, wakes Hub _friday, syncs Hub replies downstream, and prevents echo loops', async () => {
    const nodeStore = createMemoryRepo();
    const hubStore = createMemoryRepo();

    const nodeService = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository: nodeStore.repository,
      getNodeName: () => 'DESKTOP-TAC2FP7',
    });
    const hubService = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository: hubStore.repository,
      getNodeName: () => 'MacBook-Hub',
    });

    const nodeSync = createGroupChatSyncManager({ groupChatService: nodeService });
    const nodeServer = await startNodeSyncServer({
      expectedToken: 'pair-token-win',
      onSyncSocket: (ws) => nodeSync.handleSyncConnection(ws),
    });

    const hubDispatches: DispatchManagedPtyInput[] = [];
    const nodeDispatches: DispatchManagedPtyInput[] = [];
    const fridayTask = makeTask('_friday', '星期五', [{ provider: 'agy', id: 'friday-mac-1', label: 'main' }]);

    const hubCoordinator = createGroupChatCoordinator({
      agentsRepository: createEmptyAgentsRepo(),
      workbenchRoot: os.tmpdir(),
      groupChatService: hubService,
      tasksService: {
        readTask: async (id) => (id === '_friday' ? fridayTask : null),
      },
      listTaskPtySnapshots: () => [makeIdleFridaySnapshot()],
      listAllPtySnapshots: () => [makeIdleFridaySnapshot()],
      dispatchPty: (input) => {
        hubDispatches.push(input);
        return {
          status: 'reused',
          ptyKey: 'mac-friday-pty',
          sessionId: 'friday-mac-1',
          provider: input.provider,
          cwd: input.cwd,
        };
      },
      subscribePtyLifecycle: () => () => undefined,
      pollIntervalMs: 0,
      wakeupDebounceMs: 0,
    });

    const nodeCoordinator = createGroupChatCoordinator({
      agentsRepository: createEmptyAgentsRepo(),
      workbenchRoot: os.tmpdir(),
      groupChatService: nodeService,
      tasksService: {
        readTask: async (id) => (id === '_friday' ? fridayTask : null),
      },
      listTaskPtySnapshots: () => [makeIdleFridaySnapshot()],
      listAllPtySnapshots: () => [makeIdleFridaySnapshot()],
      dispatchPty: (input) => {
        nodeDispatches.push(input);
        return {
          status: 'reused',
          ptyKey: 'win-friday-pty',
          sessionId: 'friday-win-1',
          provider: input.provider,
          cwd: input.cwd,
        };
      },
      subscribePtyLifecycle: () => () => undefined,
      pollIntervalMs: 0,
      wakeupDebounceMs: 0,
    });

    const remoteNode: StoredRemoteNode = {
      id: 'node-win-1',
      name: 'Win工作机',
      remoteHostname: 'DESKTOP-TAC2FP7',
      url: nodeServer.baseUrl,
      token: 'pair-token-win',
      insecureTls: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const hubSync = createGroupChatSyncManager({
      groupChatService: hubService,
      nodesService: {
        listStoredRemoteNodes: () => [remoteNode],
        onNodesChanged: () => () => undefined,
      },
      initialBackoffMs: 50,
      maxBackoffMs: 200,
    });

    try {
      hubCoordinator.start();
      nodeCoordinator.start();
      hubSync.start();

      await waitForCondition(() => hubSync.getSyncStatuses()[0]?.state === 'connected');

      // 1a. Unmentioned remote Windows report streams upstream to Mac Hub & advances sync cursor,
      //     but under peer-equal Main Group rules it does NOT wake Hub `_friday`.
      const winReport = await nodeService.sendMessage({
        taskId: 'win-gpu-task',
        taskTitle: 'Windows GPU 压测',
        sessionId: 'win-sess-1',
        provider: 'codex',
        content: '执行 50 轮推理吞吐压测完成：P99 延迟下降 18%，压测全部通过',
        artifacts: ['D:/workbench/tasks/win-gpu-task/report.md'],
      });

      await waitForCondition(() => hubService.readMessages({ limit: 10 }).messages.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(hubDispatches.length, 0);

      const hubMessagesAfterSilent = hubService.readMessages({ limit: 10 }).messages;
      assert.equal(hubMessagesAfterSilent[0].msgUid, winReport.message.msgUid);
      assert.equal(hubMessagesAfterSilent[0].nodeId, 'node-win-1');
      assert.equal(hubMessagesAfterSilent[0].nodeName, 'DESKTOP-TAC2FP7');
      assert.equal(
        hubStore.repository.getCursor(buildNodeSyncCursorId('node-win-1')).lastMessageId,
        winReport.message.id,
      );

      // 1b. Remote Windows report with explicit structured mention (`task:hub:_friday`) wakes Hub `_friday`.
      const winMentionReport = await nodeService.sendMessage({
        taskId: 'win-gpu-task',
        taskTitle: 'Windows GPU 压测',
        sessionId: 'win-sess-1',
        provider: 'codex',
        content: '压测数据已整理，请 Mac 总控验收',
        mentions: ['task:hub:_friday'],
      });

      await waitForCondition(() => hubService.readMessages({ limit: 10 }).messages.length === 2);
      await waitForCondition(() => hubDispatches.length === 1);
      assert.equal(
        hubStore.repository.getCursor(buildNodeSyncCursorId('node-win-1')).lastMessageId,
        winMentionReport.message.id,
      );
      assert.ok(hubDispatches[0].prompt.includes('压测数据已整理'));

      // 2. Hub posts owner reply -> synced downstream to Windows Node; Node does NOT echo it back or wake local owner.
      const nodeDispatchesBeforeDownstream = nodeDispatches.length;
      const hubReply = await hubService.sendMessage({
        taskId: '_friday',
        senderType: 'owner',
        content: '收到 Windows 压测结论，已同步至总群。',
      });

      await waitForCondition(() => nodeService.readMessages({ limit: 10 }).messages.length === 3);
      // Allow any erroneous echo loop time to appear if a bug existed.
      await new Promise((resolve) => setTimeout(resolve, 100));

      const nodeMessages = nodeService.readMessages({ limit: 10 }).messages;
      assert.equal(nodeMessages.length, 3);
      assert.equal(nodeMessages[2].msgUid, hubReply.message.msgUid);
      assert.equal(nodeMessages[2].nodeId, 'hub');
      assert.equal(nodeMessages[2].nodeName, 'MacBook-Hub');
      assert.equal(hubService.readMessages({ limit: 10 }).messages.length, 3);
      assert.equal(nodeDispatches.length, nodeDispatchesBeforeDownstream);
    } finally {
      hubSync.stop();
      hubCoordinator.stop();
      nodeCoordinator.stop();
      nodeSync.stop();
      await nodeServer.close();
      nodeStore.db.close();
      hubStore.db.close();
    }
  });

  it('resumes offline backlog from persisted sync cursor across disconnects and deduplicates by msg_uid', async () => {
    const nodeStore = createMemoryRepo();
    const hubStore = createMemoryRepo();

    const nodeService = createGroupChatService({
      agentsRepository: {
        listAgents: () => [
          {
            id: 'win-deploy',
            nodeId: 'local',
            name: '部署会话',
            role: '后端',
            provider: 'codex',
            sessionId: 'sess-win-1',
            avatarPokemonId: null,
            workspaceDir: 'D:/workbench/tasks/win-deploy',
            launchCwd: 'D:/workbench/tasks/win-deploy',
            status: 'active',
          },
        ] as never,
      },
      repository: nodeStore.repository,
      getNodeName: () => 'DESKTOP-WIN',
    });
    const hubService = createGroupChatService({
      agentsRepository: {
        listAgents: () => [
          {
            id: '_friday',
            nodeId: 'local',
            name: '星期五',
            role: '总控',
            provider: 'agy',
            sessionId: 'sess-hub-friday',
            avatarPokemonId: 493,
            workspaceDir: '/workbench/tasks/_friday',
            launchCwd: '/workbench/tasks/_friday',
            status: 'active',
          },
        ] as never,
      },
      repository: hubStore.repository,
      getNodeName: () => 'Mac-Hub',
    });

    const nodeSync = createGroupChatSyncManager({ groupChatService: nodeService });
    const nodeServer = await startNodeSyncServer({
      expectedToken: 'resume-token',
      onSyncSocket: (ws) => nodeSync.handleSyncConnection(ws),
    });

    const remoteNode: StoredRemoteNode = {
      id: 'node-win-resume',
      name: 'Win工作机',
      url: nodeServer.baseUrl,
      token: 'resume-token',
      insecureTls: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const createHubSync = () =>
      createGroupChatSyncManager({
        groupChatService: hubService,
        nodesService: {
          listStoredRemoteNodes: () => [remoteNode],
          onNodesChanged: () => () => undefined,
        },
        initialBackoffMs: 50,
        maxBackoffMs: 200,
      });

    let hubSync = createHubSync();
    try {
      // Offline messages written before Hub ever connects.
      const m1 = await nodeService.sendMessage({
        taskId: 'task-1',
        content: '离线阶段 1：离线汇报 1',
      });
      const m2 = await nodeService.sendMessage({
        taskId: 'task-1',
        content: '离线阶段 2：离线汇报 2',
      });

      // Connect Hub -> replays m1 & m2.
      hubSync.start();
      await waitForCondition(() => hubService.readMessages({ limit: 10 }).messages.length === 2);
      assert.equal(
        hubStore.repository.getCursor(buildNodeSyncCursorId('node-win-resume')).lastMessageId,
        m2.message.id,
      );

      // Hub sends a downstream message (stored on Node with nodeId='hub'), then disconnects.
      await hubService.sendMessage({
        taskId: '_friday',
        senderType: 'owner',
        content: 'Hub 指令 1',
      });
      await waitForCondition(() => nodeService.readMessages({ limit: 10 }).messages.length === 3);

      hubSync.stop();

      // While Hub is disconnected, Node writes offline message m3.
      const m3 = await nodeService.sendMessage({
        taskId: 'task-2',
        content: '断线期间工作：离线汇报 3',
      });

      // Hub reconnects -> resumes strictly from cursor (only replays m3, never re-ingests Hub's own downstream message).
      hubSync = createHubSync();
      hubSync.start();

      await waitForCondition(() => hubService.readMessages({ limit: 10 }).messages.length === 4);
      await new Promise((resolve) => setTimeout(resolve, 80));

      const finalHubMsgs = hubService.readMessages({ limit: 10 }).messages;
      assert.equal(finalHubMsgs.length, 4);
      assert.equal(finalHubMsgs[0].msgUid, m1.message.msgUid);
      assert.equal(finalHubMsgs[1].msgUid, m2.message.msgUid);
      assert.equal(finalHubMsgs[3].msgUid, m3.message.msgUid);
      assert.equal(
        hubStore.repository.getCursor(buildNodeSyncCursorId('node-win-resume')).lastMessageId,
        m3.message.id,
      );

      // Idempotent msg_uid dedup check.
      const dup = hubService.ingestRemoteMessage({
        message: m3.message,
        direction: 'upstream',
        sourceNodeId: 'node-win-resume',
        sourceNodeName: 'DESKTOP-WIN',
      });
      assert.equal(dup.deduplicated, true);
      assert.equal(hubService.readMessages({ limit: 10 }).messages.length, 4);
    } finally {
      hubSync.stop();
      nodeSync.stop();
      await nodeServer.close();
      nodeStore.db.close();
      hubStore.db.close();
    }
  });

  it('supports real-time bidirectional list_group_members RPC over /ws/group-sync (Hub <-> Node)', async () => {
    const nodeStore = createMemoryRepo();
    const hubStore = createMemoryRepo();

    const makeTestTask = (id: string, title: string, sessions: Array<{ provider: 'agy' | 'codex'; id: string; label?: string }>) => ({
      id,
      title,
      status: 'in_progress' as const,
      priority: 'medium' as const,
      repos: ['claudecodeui'],
      sessions,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      checklist: { done: 0, total: 0 },
      taskDir: `/workbench/tasks/${id}`,
      readmePath: `/workbench/tasks/${id}/README.md`,
      files: [],
    });

    const nodeTask = makeTestTask('win-deploy', 'Win 节点部署', [{ provider: 'codex', id: 'sess-win-1', label: '部署会话' }]);
    const nodeEmptyTask = makeTestTask('win-idle', 'Win 待命任务', []);
    const hubFridayTask = makeTestTask('_friday', '星期五', [{ provider: 'agy', id: 'sess-hub-friday', label: '总控' }]);

    const nodeService = createGroupChatService({
      agentsRepository: {
        listAgents: () => [
          {
            id: 'win-deploy',
            nodeId: 'local',
            name: '部署会话',
            role: '后端',
            provider: 'codex',
            sessionId: 'sess-win-1',
            avatarPokemonId: null,
            workspaceDir: 'D:/workbench/tasks/win-deploy',
            launchCwd: 'D:/workbench/tasks/win-deploy',
            status: 'active',
          },
        ] as never,
      },
      repository: nodeStore.repository,
      getNodeName: () => 'DESKTOP-WIN',
      tasksService: {
        readTask: async (id) => ([nodeTask, nodeEmptyTask].find((t) => t.id === id) ?? null),
        listTasksPayload: async () => ({
          workbenchRoot: 'D:/workbench',
          workbenchProjectId: 'proj-win',
          tasksRoot: 'D:/workbench/tasks',
          tasks: [nodeTask, nodeEmptyTask],
          availableRepos: [],
        }),
      },
      listTaskPtySnapshots: (taskId) =>
        taskId === 'win-deploy'
          ? [{
              taskId: 'win-deploy',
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
            }]
          : [],
      listAllPtySnapshots: () => [],
    });

    const hubService = createGroupChatService({
      agentsRepository: {
        listAgents: () => [
          {
            id: '_friday',
            nodeId: 'local',
            name: '星期五',
            role: '总控',
            provider: 'agy',
            sessionId: 'sess-hub-friday',
            avatarPokemonId: 493,
            workspaceDir: '/workbench/tasks/_friday',
            launchCwd: '/workbench/tasks/_friday',
            status: 'active',
          },
        ] as never,
      },
      repository: hubStore.repository,
      getNodeName: () => 'Mac-Hub',
      tasksService: {
        readTask: async (id) => (id === '_friday' ? hubFridayTask : null),
        listTasksPayload: async () => ({
          workbenchRoot: '/workbench',
          workbenchProjectId: 'proj-mac',
          tasksRoot: '/workbench/tasks',
          tasks: [hubFridayTask],
          availableRepos: [],
        }),
      },
      listTaskPtySnapshots: () => [{
        taskId: '_friday',
        provider: 'agy',
        sessionId: 'sess-hub-friday',
        ptyKey: 'mac-pty-friday',
        cwd: '/workbench',
        alive: true,
        attachedClients: 1,
        busy: false,
        state: 'idle',
        turnCompleted: true,
        recentOutput: '',
        lastOutputAt: null,
        lastDispatchedAt: null,
        userTypingActive: false,
        externalLockDetected: false,
        agySummary: null,
      }],
      listAllPtySnapshots: () => [],
    });

    const nodeSync = createGroupChatSyncManager({ groupChatService: nodeService, membersRpcTimeoutMs: 500 });
    nodeService.setRemoteMembersQuerier((opts) => nodeSync.queryRemoteMembers(opts));

    const nodeServer = await startNodeSyncServer({
      expectedToken: 'rpc-token',
      onSyncSocket: (ws) => nodeSync.handleSyncConnection(ws),
    });

    const remoteNode: StoredRemoteNode = {
      id: 'node-win-rpc',
      name: 'Win工作机',
      url: nodeServer.baseUrl,
      token: 'rpc-token',
      insecureTls: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const hubSync = createGroupChatSyncManager({
      groupChatService: hubService,
      nodesService: {
        listStoredRemoteNodes: () => [remoteNode],
        onNodesChanged: () => () => undefined,
      },
      initialBackoffMs: 50,
      maxBackoffMs: 200,
      membersRpcTimeoutMs: 500,
    });
    hubService.setRemoteMembersQuerier((opts) => hubSync.queryRemoteMembers(opts));

    try {
      hubSync.start();
      await waitForCondition(() => hubSync.getSyncStatuses()[0]?.state === 'connected');
      // Wait for hello_ack capabilities exchange to complete before issuing RPC.
      let hubView = await hubService.listMembers();
      const deadline = Date.now() + 2_000;
      while (!hubView.nodes.some((n) => n.nodeId === 'node-win-rpc' && n.reachable) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        hubView = await hubService.listMembers();
      }

      // 1. Hub -> Node real-time query.
      assert.equal(hubView.nodes.length, 2);
      assert.ok(hubView.nodes.every((n) => n.reachable));
      assert.ok(hubView.members.some((m) => m.memberId === 'local:_friday:sess-hub-friday' && m.alive && !m.busy));
      assert.ok(hubView.members.some((m) => m.memberId === 'node-win-rpc:win-deploy:sess-win-1' && m.alive && m.busy && m.state === 'running'));
      assert.ok(hubView.unassignedTasks.some((t) => t.nodeId === 'node-win-rpc' && t.taskId === 'win-idle'));

      // 2. Node -> Hub real-time query over the same inbound WS connection.
      const nodeView = await nodeService.listMembers();
      assert.equal(nodeView.nodes.length, 2);
      assert.ok(nodeView.nodes.every((n) => n.reachable));
      assert.ok(nodeView.members.some((m) => m.memberId === 'local:win-deploy:sess-win-1' && m.busy));
      assert.ok(nodeView.members.some((m) => m.memberId === 'hub:_friday:sess-hub-friday' && m.role === 'owner' && m.alive));
    } finally {
      hubSync.stop();
      nodeSync.stop();
      await nodeServer.close();
      nodeStore.db.close();
      hubStore.db.close();
    }
  });

  it('handles out-of-order concurrent requestIds without cross-talk and degrades fast on legacy, timeout, and disconnect without fake members', async () => {
    const hubStore = createMemoryRepo();
    const hubService = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository: hubStore.repository,
      getNodeName: () => 'Mac-Hub',
    });

    // Seed a historical message from the remote node to prove unreachable peers NEVER fabricate fake members from message history.
    await hubService.sendMessage({
      nodeId: 'node-custom',
      nodeName: 'CustomNode',
      taskId: 'old-ghost-task',
      sessionId: 'old-ghost-sess',
      content: '历史消息不应冒充实时成员',
    });

    type MockPeerMode = 'out_of_order' | 'legacy' | 'timeout' | 'drop_on_request';
    let mode: MockPeerMode = 'out_of_order';
    let bufferedFirstRequest: { ws: any; requestId: string; includeDone: boolean } | null = null;

    const customServer = await startNodeSyncServer({
      expectedToken: 'edge-token',
      onSyncSocket: (ws) => {
        ws.on('message', (raw) => {
          const frame = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
          if (frame.type === 'hello') {
            ws.send(JSON.stringify({
              type: 'hello_ack',
              nodeName: 'CustomNode',
              latestId: 0,
              replayedCount: 0,
              ...(mode === 'legacy' ? {} : { capabilities: ['members_rpc'] }),
            }));
            return;
          }
          if (frame.type !== 'members_request') return;
          const requestId = String(frame.requestId);
          const includeDone = frame.includeDone === true;

          if (mode === 'timeout') {
            // Intentionally never respond.
            return;
          }
          if (mode === 'drop_on_request') {
            ws.close(1011, 'simulated drop');
            return;
          }
          if (mode === 'out_of_order') {
            if (!bufferedFirstRequest) {
              bufferedFirstRequest = { ws, requestId, includeDone };
              return;
            }
            // Reply to the 2nd request FIRST, then the 1st request SECOND.
            const first = bufferedFirstRequest;
            bufferedFirstRequest = null;
            ws.send(JSON.stringify({
              type: 'members_response',
              requestId,
              ok: true,
              nodeId: 'local',
              nodeName: 'CustomNode',
              members: [{
                memberId: 'local:t-second:s-2',
                nodeId: 'local',
                nodeName: 'CustomNode',
                taskId: 't-second',
                taskTitle: 'Second',
                taskStatus: includeDone ? 'done' : 'in_progress',
                repos: [],
                sessionId: 's-2',
                provider: 'codex',
                sessionLabel: null,
                role: 'member',
                mentionHandle: '@t-second',
                alive: true,
                busy: false,
                state: 'idle',
                lastMessageAt: null,
                messageCount: 0,
              }],
              unassignedTasks: [],
            }));
            ws.send(JSON.stringify({
              type: 'members_response',
              requestId: first.requestId,
              ok: true,
              nodeId: 'local',
              nodeName: 'CustomNode',
              members: [{
                memberId: 'local:t-first:s-1',
                nodeId: 'local',
                nodeName: 'CustomNode',
                taskId: 't-first',
                taskTitle: 'First',
                taskStatus: first.includeDone ? 'done' : 'in_progress',
                repos: [],
                sessionId: 's-1',
                provider: 'agy',
                sessionLabel: null,
                role: 'member',
                mentionHandle: '@t-first',
                alive: true,
                busy: true,
                state: 'running',
                lastMessageAt: null,
                messageCount: 0,
              }],
              unassignedTasks: [],
            }));
          }
        });
      },
    });

    const remoteNode: StoredRemoteNode = {
      id: 'node-custom',
      name: 'CustomNode',
      url: customServer.baseUrl,
      token: 'edge-token',
      insecureTls: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const runWithFreshSync = async (
      nextMode: MockPeerMode,
      fn: (sync: ReturnType<typeof createGroupChatSyncManager>) => Promise<void>,
    ) => {
      mode = nextMode;
      bufferedFirstRequest = null;
      const sync = createGroupChatSyncManager({
        groupChatService: hubService,
        nodesService: {
          listStoredRemoteNodes: () => [remoteNode],
          onNodesChanged: () => () => undefined,
        },
        initialBackoffMs: 500,
        maxBackoffMs: 1_000,
        membersRpcTimeoutMs: 120,
      });
      hubService.setRemoteMembersQuerier((opts) => sync.queryRemoteMembers(opts));
      sync.start();
      try {
        await waitForCondition(() => sync.getSyncStatuses()[0]?.state === 'connected');
        // Allow hello_ack frame to be processed.
        await new Promise((resolve) => setTimeout(resolve, 40));
        await fn(sync);
      } finally {
        sync.stop();
      }
    };

    try {
      // 1. Out-of-order concurrent requestIds must correlate cleanly without cross-talk.
      await runWithFreshSync('out_of_order', async () => {
        const [firstRes, secondRes] = await Promise.all([
          hubService.listMembers({ includeDone: false }),
          hubService.listMembers({ includeDone: true }),
        ]);
        assert.deepEqual(
          firstRes.members.map((m) => m.memberId),
          ['node-custom:t-first:s-1'],
        );
        assert.deepEqual(
          secondRes.members.map((m) => m.memberId),
          ['node-custom:t-second:s-2'],
        );
      });

      // 2. Legacy node without `capabilities: ['members_rpc']` degrades immediately (`unsupported_version`, 0 fake members).
      await runWithFreshSync('legacy', async () => {
        const startedAt = Date.now();
        const res = await hubService.listMembers();
        const elapsed = Date.now() - startedAt;
        assert.ok(elapsed < 100, `Expected immediate degradation for legacy peer, took ${elapsed}ms`);
        const remoteStatus = res.nodes.find((n) => n.nodeId === 'node-custom');
        assert.equal(remoteStatus?.reachable, false);
        assert.equal(remoteStatus?.reason, 'unsupported_version');
        assert.equal(res.members.length, 0);
      });

      // 3. Unresponsive peer hits hard timeout (`timeout`, 0 fake members).
      await runWithFreshSync('timeout', async () => {
        const res = await hubService.listMembers();
        const remoteStatus = res.nodes.find((n) => n.nodeId === 'node-custom');
        assert.equal(remoteStatus?.reachable, false);
        assert.equal(remoteStatus?.reason, 'timeout');
        assert.equal(res.members.length, 0);
      });

      // 4. Socket drop mid-request settles immediately (`disconnected`, 0 fake members).
      await runWithFreshSync('drop_on_request', async () => {
        const startedAt = Date.now();
        const res = await hubService.listMembers({ timeoutMs: 1_500 });
        const elapsed = Date.now() - startedAt;
        assert.ok(elapsed < 500, `Expected immediate settle on disconnect, took ${elapsed}ms`);
        const remoteStatus = res.nodes.find((n) => n.nodeId === 'node-custom');
        assert.equal(remoteStatus?.reachable, false);
        assert.equal(remoteStatus?.reason, 'disconnected');
        assert.equal(res.members.length, 0);
      });
    } finally {
      await customServer.close();
      hubStore.db.close();
    }
  });

  it('syncs cross-node transparent DMs bidirectionally, wakes target task on remote Node, and wakes Hub _friday on reply without echo loops', async () => {
    const nodeStore = createMemoryRepo();
    const hubStore = createMemoryRepo();

    const winGpuTask = makeTask('win-gpu-task', 'Windows GPU 压测', [{ provider: 'codex', id: 'win-gpu-sess-1' }]);
    const hubFridayTask = makeTask('_friday', '星期五', [{ provider: 'agy', id: 'friday-mac-1' }]);

    const nodeService = createGroupChatService({
      agentsRepository: {
        listAgents: () => [
          {
            id: 'win-deploy',
            nodeId: 'local',
            name: '部署会话',
            role: '后端',
            provider: 'codex',
            sessionId: 'sess-win-1',
            avatarPokemonId: null,
            workspaceDir: 'D:/workbench/tasks/win-deploy',
            launchCwd: 'D:/workbench/tasks/win-deploy',
            status: 'active',
          },
        ] as never,
      },
      repository: nodeStore.repository,
      getNodeName: () => 'DESKTOP-WIN',
      tasksService: {
        readTask: async (id) => (id === 'win-gpu-task' ? winGpuTask : null),
      },
    });
    const hubService = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository: hubStore.repository,
      getNodeName: () => 'MacBook-Hub',
      resolveRemoteNodeName: (nodeId) => (nodeId === 'node-win-dm' ? 'Win工作机' : null),
      tasksService: {
        readTask: async (id) => (id === '_friday' ? hubFridayTask : null),
      },
    });

    const nodeDispatches: DispatchManagedPtyInput[] = [];
    const hubDispatches: DispatchManagedPtyInput[] = [];

    const nodeCoordinator = createGroupChatCoordinator({
      agentsRepository: createEmptyAgentsRepo(),
      workbenchRoot: os.tmpdir(),
      groupChatService: nodeService,
      tasksService: {
        readTask: async (id) => (id === 'win-gpu-task' ? winGpuTask : null),
      },
      listTaskPtySnapshots: (taskId) =>
        taskId === 'win-gpu-task'
          ? [{
              taskId: 'win-gpu-task',
              provider: 'codex',
              sessionId: 'win-gpu-sess-1',
              ptyKey: 'win-gpu-pty',
              cwd: os.tmpdir(),
              alive: true,
              attachedClients: 0,
              busy: false,
              state: 'idle',
              turnCompleted: true,
              recentOutput: '',
              lastOutputAt: null,
              lastDispatchedAt: null,
              userTypingActive: false,
              externalLockDetected: false,
              agySummary: null,
            }]
          : [],
      listAllPtySnapshots: () => [],
      dispatchPty: (input) => {
        nodeDispatches.push(input);
        return {
          status: 'reused',
          ptyKey: 'win-gpu-pty',
          sessionId: input.sessionId ?? 'win-gpu-sess-1',
          provider: input.provider,
          cwd: input.cwd,
        };
      },
      subscribePtyLifecycle: () => () => undefined,
      pollIntervalMs: 0,
      wakeupDebounceMs: 0,
    });

    const hubCoordinator = createGroupChatCoordinator({
      agentsRepository: createEmptyAgentsRepo(),
      workbenchRoot: os.tmpdir(),
      groupChatService: hubService,
      tasksService: {
        readTask: async (id) => (id === '_friday' ? hubFridayTask : null),
      },
      listTaskPtySnapshots: (taskId) => (taskId === '_friday' ? [makeIdleFridaySnapshot()] : []),
      listAllPtySnapshots: () => [makeIdleFridaySnapshot()],
      dispatchPty: (input) => {
        hubDispatches.push(input);
        return {
          status: 'reused',
          ptyKey: 'mac-friday-pty',
          sessionId: 'friday-mac-1',
          provider: input.provider,
          cwd: input.cwd,
        };
      },
      subscribePtyLifecycle: () => () => undefined,
      pollIntervalMs: 0,
      wakeupDebounceMs: 0,
    });

    const nodeSync = createGroupChatSyncManager({ groupChatService: nodeService });
    const nodeServer = await startNodeSyncServer({
      expectedToken: 'dm-sync-token',
      onSyncSocket: (ws) => nodeSync.handleSyncConnection(ws),
    });

    const remoteNode: StoredRemoteNode = {
      id: 'node-win-dm',
      name: 'Win工作机',
      url: nodeServer.baseUrl,
      token: 'dm-sync-token',
      insecureTls: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const hubSync = createGroupChatSyncManager({
      groupChatService: hubService,
      nodesService: {
        listStoredRemoteNodes: () => [remoteNode],
        onNodesChanged: () => () => undefined,
      },
      initialBackoffMs: 50,
      maxBackoffMs: 200,
    });

    try {
      nodeCoordinator.start();
      hubCoordinator.start();
      hubSync.start();

      await waitForCondition(() => hubSync.getSyncStatuses()[0]?.state === 'connected');
      await waitForCondition(() => nodeService.getAssignedNodeIdOnHub() === 'node-win-dm');

      // 1. Hub `_friday` initiates a cross-node DM to Windows `win-gpu-task`.
      const dmFromHub = await hubService.sendMessage({
        taskId: '_friday',
        toNodeId: 'node-win-dm',
        toTaskId: 'win-gpu-task',
        content: '请在 Windows 上跑一轮 GPU 基准测试并回复结果。',
      });

      // Hub must NOT wake itself; Windows Node receives the DM downstream and wakes `win-gpu-task`.
      await waitForCondition(() => nodeDispatches.length === 1);
      assert.equal(hubDispatches.length, 0);
      assert.equal(nodeDispatches[0].taskId, 'win-gpu-task');
      assert.ok(nodeDispatches[0].prompt.includes(dmFromHub.channelId));
      assert.ok(nodeDispatches[0].prompt.includes('GPU 基准测试'));

      // 2. Windows `win-gpu-task` replies in the same DM channel -> syncs upstream -> Hub wakes `_friday`, Windows does NOT self-wake or echo!
      const replyFromWin = await nodeService.sendMessage({
        channelId: dmFromHub.channelId,
        taskId: 'win-gpu-task',
        sessionId: 'win-gpu-sess-1',
        provider: 'codex',
        content: '基准测试已完成，吞吐 420 tok/s。',
      });

      await waitForCondition(() => hubDispatches.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 100));

      assert.equal(hubDispatches[0].taskId, '_friday');
      assert.ok(hubDispatches[0].prompt.includes('420 tok/s'));
      assert.equal(nodeDispatches.length, 1);

      const hubDmMessages = hubService.readMessages({ channelId: dmFromHub.channelId, limit: 10 }).messages;
      const nodeDmMessages = nodeService.readMessages({ channelId: dmFromHub.channelId, limit: 10 }).messages;
      assert.equal(hubDmMessages.length, 2);
      assert.equal(nodeDmMessages.length, 2);
      assert.equal(hubDmMessages[1].msgUid, replyFromWin.message.msgUid);

      // 3. Cross-node session-level DM targeting a specific parallel session (`win-gpu-sess-2`) on Windows:
      //    preserves `targetSessionId` over `/ws/group-sync` and wakes ONLY `win-gpu-sess-2` (never `win-gpu-sess-1`)!
      winGpuTask.sessions.push({ provider: 'agy', id: 'win-gpu-sess-2', label: 'Win 并行会话2' });
      const sessionDmFromHub = await hubService.sendMessage({
        taskId: '_friday',
        toMemberId: 'node-win-dm:win-gpu-task:win-gpu-sess-2',
        content: '精准单聊只唤醒 Windows 并行会话2',
      });
      assert.ok(sessionDmFromHub.channelId.includes('session:node-win-dm:win-gpu-task:win-gpu-sess-2'));

      await waitForCondition(() => nodeDispatches.length === 2);
      assert.equal(nodeDispatches[1].taskId, 'win-gpu-task');
      assert.equal(nodeDispatches[1].sessionId, 'win-gpu-sess-2');
      assert.equal(nodeDispatches[1].provider, 'agy');
      assert.ok(nodeDispatches[1].prompt.includes('精准单聊只唤醒 Windows 并行会话2'));

      // 4. Cross-node Main Group boss `@`mention: Hub user mentions remote Windows session `node-win-dm:win-gpu-task:win-gpu-sess-2`
      //    -> synced downstream -> Windows coordinator wakes ONLY `win-gpu-sess-2` with `[总工作群 · 老板 @了你]`,
      //    while ordinary member `@`mention in main group NEVER wakes remote Windows sessions!
      await hubService.sendMessage({
        taskId: 'mac-worker',
        content: '普通成员群内点名不应唤醒远端',
        mentions: ['node-win-dm:win-gpu-task:win-gpu-sess-2'],
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(nodeDispatches.length, 2);

      await hubService.sendMessage({
        senderType: 'user',
        content: '老板在总群点名 Windows 会话2 请汇报显存占用',
        mentions: ['node-win-dm:win-gpu-task:win-gpu-sess-2'],
      });
      await waitForCondition(() => nodeDispatches.length === 3);
      assert.equal(nodeDispatches[2].taskId, 'win-gpu-task');
      assert.equal(nodeDispatches[2].sessionId, 'win-gpu-sess-2');
      assert.equal(nodeDispatches[2].provider, 'agy');
      assert.ok(nodeDispatches[2].prompt.includes('[总工作群 · 用户 @了你'));
      assert.ok(nodeDispatches[2].prompt.includes('显存占用'));
    } finally {
      hubSync.stop();
      hubCoordinator.stop();
      nodeCoordinator.stop();
      nodeSync.stop();
      await nodeServer.close();
      nodeStore.db.close();
      hubStore.db.close();
    }
  });

  it('replicates remote Node image attachment bytes into Hub assets over /ws/group-sync and rewrites remote file nodeId', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-sync-att-test-'));
    const nodeWorkbench = path.join(tempRoot, 'win-workbench');
    const nodeHome = path.join(tempRoot, 'win-home');
    const nodeAssets = path.join(nodeHome, '.cloudcli', 'assets');
    const hubWorkbench = path.join(tempRoot, 'mac-workbench');
    const hubHome = path.join(tempRoot, 'mac-home');
    const hubAssets = path.join(hubHome, '.cloudcli', 'assets');

    fs.mkdirSync(path.join(nodeWorkbench, 'tasks', 'win-img'), { recursive: true });
    fs.mkdirSync(nodeAssets, { recursive: true });
    fs.mkdirSync(hubWorkbench, { recursive: true });
    fs.mkdirSync(hubAssets, { recursive: true });

    const winImagePath = path.join(nodeWorkbench, 'tasks', 'win-img', 'gpu-loss.png');
    const winImageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 3, 5, 7, 9]);
    fs.writeFileSync(winImagePath, winImageBytes);

    const winScriptPath = path.join(nodeWorkbench, 'tasks', 'win-img', 'eval.py');
    fs.writeFileSync(winScriptPath, 'print("ok")\n');

    const nodeStore = createMemoryRepo();
    const hubStore = createMemoryRepo();
    const nodeService = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository: nodeStore.repository,
      workbenchRoot: nodeWorkbench,
      homeDir: nodeHome,
      assetsDir: nodeAssets,
      getNodeName: () => 'Win工作机',
    });
    const hubService = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository: hubStore.repository,
      workbenchRoot: hubWorkbench,
      homeDir: hubHome,
      assetsDir: hubAssets,
      getNodeName: () => 'Mac-Hub',
    });

    const nodeSync = createGroupChatSyncManager({ groupChatService: nodeService });
    const nodeServer = await startNodeSyncServer({
      expectedToken: 'sync-img-token',
      onSyncSocket: (ws) => nodeSync.handleSyncConnection(ws),
    });

    const remoteNode: StoredRemoteNode = {
      id: 'node-win-img-sync',
      name: 'Win工作机',
      url: nodeServer.baseUrl,
      token: 'sync-img-token',
      insecureTls: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const hubSync = createGroupChatSyncManager({
      groupChatService: hubService,
      nodesService: {
        listStoredRemoteNodes: () => [remoteNode],
        onNodesChanged: () => () => undefined,
      },
      initialBackoffMs: 40,
      maxBackoffMs: 120,
    });

    try {
      hubSync.start();
      await waitForCondition(() => hubSync.getSyncStatuses()[0]?.state === 'connected');
      await new Promise((resolve) => setTimeout(resolve, 60));

      // Windows Node sends a message with both a local image and a local code file.
      const sentOnNode = await nodeService.sendMessage({
        taskId: 'win-img',
        content: 'Windows 训练曲线和评估脚本',
        artifacts: ['tasks/win-img/gpu-loss.png', 'tasks/win-img/eval.py'],
      });
      assert.equal(sentOnNode.message.attachments?.length, 2);
      assert.equal(sentOnNode.message.attachments?.[0]?.kind, 'image');

      // Wait until Hub ingests the upstream message and writes the image bytes into Hub's assetsDir.
      await waitForCondition(() => hubService.readMessages({ limit: 10 }).messages.length === 1);
      const hubMsg = hubService.readMessages({ limit: 10 }).messages[0];
      assert.equal(hubMsg.nodeId, 'node-win-img-sync');
      assert.equal(hubMsg.attachments?.length, 2);

      const hubImg = hubMsg.attachments![0];
      assert.equal(hubImg.kind, 'image');
      assert.equal(hubImg.nodeId, 'node-win-img-sync');
      assert.ok(hubImg.url.startsWith('/api/assets/images/'));

      const hubFile = hubMsg.attachments![1];
      assert.equal(hubFile.kind, 'file');
      assert.equal(hubFile.nodeId, 'node-win-img-sync');
      assert.equal(hubFile.path, path.resolve(winScriptPath));

      // Even after deleting Windows Node's original image and stopping sync, Hub's local archived copy remains intact!
      fs.unlinkSync(winImagePath);
      const hubArchivedPath = path.join(hubAssets, hubImg.filename);
      assert.ok(fs.existsSync(hubArchivedPath));
      assert.deepEqual(fs.readFileSync(hubArchivedPath), winImageBytes);

      // Hub's persisted `artifacts` rewrites the image entry to Hub's local absolute path while keeping non-image files intact.
      assert.deepEqual(hubMsg.artifacts, [hubArchivedPath, 'tasks/win-img/eval.py']);
    } finally {
      hubSync.stop();
      nodeSync.stop();
      await nodeServer.close();
      nodeStore.db.close();
      hubStore.db.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('syncs active remote project groups on handshake and live upsert with node-scoped IDs (preventing collisions), skips done/archived, and routes bidirectional messages + wakeups', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-sync-proj-test-'));
    const nodeStore = createMemoryRepo();
    const hubStore = createMemoryRepo();

    const nodeTasks = new Map<string, { id: string; title: string; status: string; taskDir: string; repos: string[]; sessions: Array<{ id: string; provider: string; label?: string }> }>([
      [
        'ai-draw',
        {
          id: 'ai-draw',
          title: 'ai出图项目',
          status: 'in_progress',
          taskDir: path.join(tempRoot, 'win', 'tasks', 'ai-draw'),
          repos: ['comfyui'],
          sessions: [{ id: 'sess-win-pm', provider: 'codex', label: 'Win PM' }],
        },
      ],
      [
        'friday-desktop',
        {
          id: 'friday-desktop',
          title: 'Win 桌面端',
          status: 'todo',
          taskDir: path.join(tempRoot, 'win', 'tasks', 'friday-desktop'),
          repos: [],
          sessions: [{ id: 'sess-win-desk', provider: 'codex', label: 'Win 桌面' }],
        },
      ],
      [
        'old-done',
        {
          id: 'old-done',
          title: '已完成旧项目',
          status: 'done',
          taskDir: path.join(tempRoot, 'win', 'tasks', 'old-done'),
          repos: [],
          sessions: [],
        },
      ],
      [
        'old-archived',
        {
          id: 'old-archived',
          title: '已归档旧项目',
          status: 'archived',
          taskDir: path.join(tempRoot, 'win', 'tasks', 'old-archived'),
          repos: [],
          sessions: [],
        },
      ],
      [
        'live-new-proj',
        {
          id: 'live-new-proj',
          title: '实时新建项目',
          status: 'in_review',
          taskDir: path.join(tempRoot, 'win', 'tasks', 'live-new-proj'),
          repos: [],
          sessions: [],
        },
      ],
    ]);
    for (const task of nodeTasks.values()) {
      fs.mkdirSync(task.taskDir, { recursive: true });
    }

    const nodeAgents = new Map<string, any>([
      [
        'win-pm',
        {
          id: 'win-pm',
          nodeId: 'local',
          name: 'Win PM',
          role: '项目经理',
          provider: 'codex',
          sessionId: 'sess-win-pm',
          avatarPokemonId: 384,
          workspaceDir: path.join(tempRoot, 'win', 'agents', 'win-pm'),
          launchCwd: path.join(tempRoot, 'win', 'agents', 'win-pm'),
          status: 'active',
        },
      ],
      [
        'win-dev',
        {
          id: 'win-dev',
          nodeId: 'local',
          name: 'Win 成员',
          role: '算法全栈',
          provider: 'codex',
          sessionId: null,
          avatarPokemonId: 133,
          workspaceDir: path.join(tempRoot, 'win', 'agents', 'win-dev'),
          launchCwd: path.join(tempRoot, 'win', 'agents', 'win-dev'),
          status: 'active',
        },
      ],
    ]);
    for (const ag of nodeAgents.values()) {
      fs.mkdirSync(ag.workspaceDir, { recursive: true });
    }

    const nodeTasksService = {
      readTask: async (taskId: string) => nodeTasks.get(taskId) ?? null,
    } as never;
    const nodeAgentsRepo = {
      listAgents: () => [...nodeAgents.values()],
      getAgent: (id: string) => nodeAgents.get(id) ?? null,
      updateAgent: (id: string, patch: Record<string, unknown>) => {
        const cur = nodeAgents.get(id);
        if (!cur) return null;
        const next = { ...cur, ...patch };
        nodeAgents.set(id, next);
        return next;
      },
    } as never;

    const nodeService = createGroupChatService({
      repository: nodeStore.repository,
      tasksService: nodeTasksService,
      agentsRepository: nodeAgentsRepo,
      workbenchRoot: path.join(tempRoot, 'win'),
      getNodeName: () => 'Win工作机',
    });
    const hubService = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository: hubStore.repository,
      workbenchRoot: path.join(tempRoot, 'mac'),
      getNodeName: () => 'Mac-Hub',
    });

    // Mac Hub already has its own `friday-desktop` — Win's `friday-desktop` has its own global UUID and MUST NOT collide!
    const macDesktopCreated = hubService.ensureProjectGroupChannel({
      projectId: 'friday-desktop',
      projectTitle: 'Mac 桌面端',
      avatar: 'badge:boulder',
      members: [
        { agentId: 'mac-eng', taskId: 'friday-desktop', sessionId: 'sess-mac-1', name: 'Mac 工程', memberRole: 'pm', avatarPokemonId: 7 },
      ],
    });
    const macDesktopId = macDesktopCreated.channel.id;
    assert.match(macDesktopId, /^project:[0-9a-f-]{36}$/i);

    // Pre-create 2 active + 2 inactive project groups on Win BEFORE Hub connects (all with 0 messages!).
    const winAiDrawCreated = nodeService.ensureProjectGroupChannel({
      projectId: 'ai-draw',
      projectTitle: 'ai出图项目',
      avatar: 'badge:volcano',
      members: [
        { agentId: 'win-pm', taskId: 'ai-draw', sessionId: 'sess-win-pm', name: 'Win PM', memberRole: 'pm', avatarPokemonId: 384 },
        { agentId: 'win-dev', taskId: 'ai-draw', sessionId: null, name: 'Win 成员', memberRole: 'member', avatarPokemonId: 133 },
      ],
    });
    const winDesktopCreated = nodeService.ensureProjectGroupChannel({
      projectId: 'friday-desktop',
      projectTitle: 'Win 桌面端',
      avatar: 'badge:thunder',
      members: [
        { agentId: 'win-desk', taskId: 'friday-desktop', sessionId: 'sess-win-desk', name: 'Win 桌面', memberRole: 'pm', avatarPokemonId: 25 },
      ],
    });
    const winOldDoneCreated = nodeService.ensureProjectGroupChannel({
      projectId: 'old-done',
      projectTitle: '已完成旧项目',
      members: [{ agentId: 'win-pm', taskId: 'old-done', sessionId: 'sess-win-pm', name: 'Win PM', memberRole: 'pm' }],
    });
    const winOldArchivedCreated = nodeService.ensureProjectGroupChannel({
      projectId: 'old-archived',
      projectTitle: '已归档旧项目',
      members: [{ agentId: 'win-pm', taskId: 'old-archived', sessionId: 'sess-win-pm', name: 'Win PM', memberRole: 'pm' }],
    });
    const winAiDrawId = winAiDrawCreated.channel.id;
    const winDesktopId = winDesktopCreated.channel.id;
    assert.match(winAiDrawId, /^project:[0-9a-f-]{36}$/i);
    assert.match(winDesktopId, /^project:[0-9a-f-]{36}$/i);
    assert.notEqual(macDesktopId, winDesktopId);

    const nodeDispatches: Array<{ taskId: string; sessionId?: string; cwd: string; prompt: string }> = [];
    const nodeCoordinator = createGroupChatCoordinator({
      workbenchRoot: path.join(tempRoot, 'win'),
      groupChatService: nodeService,
      tasksService: nodeTasksService,
      agentsRepository: nodeAgentsRepo,
      broadcastAgentsUpdated: () => undefined,
      listTaskPtySnapshots: () => [],
      listAllPtySnapshots: () => [],
      dispatchPty: (input) => {
        nodeDispatches.push({
          taskId: input.taskId,
          sessionId: input.sessionId,
          cwd: input.cwd,
          prompt: input.prompt,
        });
        const boundId = input.sessionId ?? 'sess-win-dev-new';
        if (!input.sessionId) {
          input.onSessionBound?.(boundId);
        }
        return {
          status: input.sessionId ? 'reused' : 'created',
          ptyKey: `task:${input.taskId}:${input.provider}:${boundId}`,
          sessionId: boundId,
          provider: input.provider,
          cwd: input.cwd,
        };
      },
      subscribePtyLifecycle: () => () => undefined,
      pollIntervalMs: 0,
      wakeupDebounceMs: 0,
    });

    const nodeSync = createGroupChatSyncManager({ groupChatService: nodeService });
    const nodeServer = await startNodeSyncServer({
      expectedToken: 'sync-proj-token',
      onSyncSocket: (ws) => nodeSync.handleSyncConnection(ws),
    });

    const remoteNode: StoredRemoteNode = {
      id: 'node-win',
      name: 'Win工作机',
      url: nodeServer.baseUrl,
      token: 'sync-proj-token',
      insecureTls: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const hubSync = createGroupChatSyncManager({
      groupChatService: hubService,
      nodesService: {
        listStoredRemoteNodes: () => [remoteNode],
        onNodesChanged: () => () => undefined,
      },
      initialBackoffMs: 40,
      maxBackoffMs: 120,
    });

    try {
      nodeCoordinator.start();
      nodeSync.start();
      hubSync.start();

      // 1. Handshake automatically syncs active empty Win project groups to Hub with IDENTICAL immutable `project:<uuid>` IDs!
      await waitForCondition(() =>
        Boolean(
          hubService.repository.getChannelById(winAiDrawId)
          && hubService.repository.getChannelById(winDesktopId),
        ),
      );

      // Inactive (`done` / `archived`) Win project groups MUST NOT be synced to Hub!
      assert.equal(hubService.repository.getChannelById(winOldDoneCreated.channel.id), null);
      assert.equal(hubService.repository.getChannelById(winOldArchivedCreated.channel.id), null);

      // Mac's own `friday-desktop` and Win's `friday-desktop` coexist cleanly under distinct UUIDs + projectNodeId!
      const macDesktop = hubService.repository.getChannelById(macDesktopId);
      const winDesktop = hubService.repository.getChannelById(winDesktopId);
      assert.equal(macDesktop?.title, 'Mac 桌面端 · 项目群');
      assert.equal(macDesktop?.avatar, 'badge:boulder');
      assert.equal(macDesktop?.projectNodeId, 'local');
      assert.equal(macDesktop?.projectId, 'friday-desktop');
      assert.equal(winDesktop?.title, 'Win 桌面端 · 项目群');
      assert.equal(winDesktop?.avatar, 'badge:thunder');
      assert.equal(winDesktop?.projectNodeId, 'node-win');
      assert.equal(winDesktop?.projectId, 'friday-desktop');

      // Rewritten participants preserve `nodeId: 'node-win'`, key prefix, `memberRole`, `agentId`, and `avatarPokemonId`.
      const hubAiDraw = hubService.repository.getChannelById(winAiDrawId)!;
      assert.equal(hubAiDraw.avatar, 'badge:volcano');
      assert.equal(hubAiDraw.projectNodeId, 'node-win');
      assert.equal(hubAiDraw.projectId, 'ai-draw');
      const hubWinPm = hubAiDraw.participants.find((p) => p.agentId === 'win-pm');
      const hubWinDev = hubAiDraw.participants.find((p) => p.agentId === 'win-dev');
      assert.equal(hubWinPm?.nodeId, 'node-win');
      assert.equal(hubWinPm?.key, 'session:node-win:ai-draw:sess-win-pm');
      assert.equal(hubWinPm?.memberRole, 'pm');
      assert.equal(hubWinPm?.avatarPokemonId, 384);
      assert.equal(hubWinDev?.nodeId, 'node-win');
      assert.equal(hubWinDev?.key, 'agent:node-win:win-dev');
      assert.equal(hubWinDev?.avatarPokemonId, 133);

      // 2. Live upsert: creating a new active project group on Win pushes `channel_upsert` to Hub with identical UUID!
      const liveNewCreated = nodeService.ensureProjectGroupChannel({
        projectId: 'live-new-proj',
        projectTitle: '实时新建项目',
        avatar: 'badge:marsh',
        members: [
          { agentId: 'win-pm', taskId: 'live-new-proj', sessionId: 'sess-win-pm', name: 'Win PM', memberRole: 'pm', avatarPokemonId: 384 },
        ],
      });
      await waitForCondition(() => Boolean(hubService.repository.getChannelById(liveNewCreated.channel.id)));
      assert.equal(hubService.repository.getChannelById(liveNewCreated.channel.id)?.avatar, 'badge:marsh');
      assert.equal(hubService.repository.getChannelById(liveNewCreated.channel.id)?.projectNodeId, 'node-win');

      // 3. Boss on Hub posts unmentioned message in `winAiDrawId`:
      //    Hub forwards downstream -> Win stores in the EXACT same `winAiDrawId` (zero ID rewrite!)
      //    and wakes Win's default PM (`sess-win-pm`).
      await hubService.sendMessage({
        channelId: winAiDrawId,
        senderType: 'user',
        content: '出图进度同步一下',
      });
      await waitForCondition(() => nodeDispatches.length === 1);
      assert.equal(nodeService.readMessages({ channelId: winAiDrawId, limit: 10 }).messages.length, 1);
      assert.equal(nodeDispatches[0].taskId, 'ai-draw');
      assert.equal(nodeDispatches[0].sessionId, 'sess-win-pm');
      assert.ok(nodeDispatches[0].prompt.includes('出图进度同步一下'));
      assert.ok(nodeDispatches[0].prompt.includes(`channelId="${winAiDrawId}"`));

      // 4. Win PM replies in `winAiDrawId` -> Hub receives reply in the EXACT same `winAiDrawId` (zero duplicate channel)!
      await nodeService.sendMessage({
        channelId: winAiDrawId,
        senderType: 'member',
        taskId: 'ai-draw',
        sessionId: 'sess-win-pm',
        senderName: 'Win PM',
        content: '收到，Flux 出图管线已跑通',
      });
      await waitForCondition(
        () => hubService.readMessages({ channelId: winAiDrawId, limit: 10 }).messages.length === 2,
      );
      const hubMsgs = hubService.readMessages({ channelId: winAiDrawId, limit: 10 }).messages;
      assert.equal(hubMsgs[1].nodeId, 'node-win');
      assert.equal(hubMsgs[1].content, '收到，Flux 出图管线已跑通');
      assert.equal(hubService.repository.getChannelById('project:local:ai-draw'), null);
      assert.equal(hubService.repository.getChannelById('project:node-win:ai-draw'), null);

      // 5. Boss on Hub @mentions sessionless Win dev (`agent:node-win:win-dev`) -> wakes ONLY `win-dev` in its workspace!
      await hubService.sendMessage({
        channelId: winAiDrawId,
        senderType: 'user',
        content: '@Win 成员 帮看下显存占用',
        mentions: ['agent:node-win:win-dev'],
      });
      await waitForCondition(() => nodeDispatches.length === 2);
      assert.equal(nodeDispatches[1].taskId, 'ai-draw');
      assert.equal(nodeDispatches[1].sessionId, undefined);
      assert.equal(nodeDispatches[1].cwd, nodeAgents.get('win-dev').workspaceDir);
      assert.ok(nodeDispatches[1].prompt.includes('帮看下显存占用'));
    } finally {
      nodeCoordinator.stop();
      hubSync.stop();
      nodeSync.stop();
      await nodeServer.close();
      nodeStore.db.close();
      hubStore.db.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('preserves immutable project:<uuid> channelId across Hub <-> Node round-trips without rewriting, isolates dual-node same-slug app-core, and keeps legacy anti-split fallback', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-sync-hub-proj-test-'));
    const hubStore = createMemoryRepo();
    const nodeStore = createMemoryRepo();

    const winAlgoWorkspace = path.join(tempRoot, 'win', 'agents', 'win-algo-1');
    fs.mkdirSync(winAlgoWorkspace, { recursive: true });

    const nodeAgents = new Map<string, any>([
      [
        'win-algo-1',
        {
          id: 'win-algo-1',
          nodeId: 'local',
          name: 'Win 算法 1 号',
          role: '算法全栈',
          provider: 'codex',
          sessionId: 'sess-win-algo-1',
          avatarPokemonId: 445,
          workspaceDir: winAlgoWorkspace,
          launchCwd: winAlgoWorkspace,
          status: 'active',
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T00:00:00.000Z',
        },
      ],
    ]);

    const nodeAgentsRepo: any = {
      listAgents: () => [...nodeAgents.values()],
      getAgent: (id: string) => nodeAgents.get(id) ?? null,
      updateAgent: (id: string, patch: any) => {
        const prev = nodeAgents.get(id);
        if (!prev) return null;
        const next = { ...prev, ...patch };
        nodeAgents.set(id, next);
        return next;
      },
    };

    const nodeService = createGroupChatService({
      repository: nodeStore.repository,
      agentsRepository: nodeAgentsRepo,
      workbenchRoot: path.join(tempRoot, 'win'),
      getNodeName: () => 'Win工作机',
    });
    const hubService = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository: hubStore.repository,
      workbenchRoot: path.join(tempRoot, 'mac'),
      getNodeName: () => 'Mac-Hub',
    });

    // Hub owns `adas-development` with an immutable `project:<uuid>` ID, a Mac PM, and a borrowed Win member (`node-win`).
    const hubAdasCreated = hubService.ensureProjectGroupChannel({
      projectId: 'adas-development',
      projectTitle: 'ADAS 开发',
      avatar: 'badge:soul',
      members: [
        {
          agentId: 'adas-pm',
          agentNodeId: 'local',
          taskId: 'adas-development',
          sessionId: 'sess-adas-pm',
          name: 'ADAS PM',
          role: '项目经理',
          memberRole: 'pm',
          avatarPokemonId: 384,
        },
        {
          agentId: 'win-algo-1',
          agentNodeId: 'node-win',
          taskId: 'adas-development',
          sessionId: 'sess-win-algo-1',
          name: 'Win 算法 1 号',
          role: '算法全栈',
          memberRole: 'member',
          avatarPokemonId: 445,
        },
      ],
    });
    const hubAdasId = hubAdasCreated.channel.id;
    assert.match(hubAdasId, /^project:[0-9a-f-]{36}$/i);

    // Dual-node same-slug `app-core` on BOTH Mac and Win -> two independent immutable `project:<uuid>` channels!
    const macAppCore = hubService.ensureProjectGroupChannel({
      projectId: 'app-core',
      projectTitle: 'Mac app-core',
      members: [{ agentId: 'adas-pm', agentNodeId: 'local', taskId: 'app-core', sessionId: 'sess-adas-pm', name: 'ADAS PM', memberRole: 'pm' }],
    });
    const winAppCore = nodeService.ensureProjectGroupChannel({
      projectId: 'app-core',
      projectTitle: 'Win app-core',
      members: [{ agentId: 'win-algo-1', agentNodeId: 'local', taskId: 'app-core', sessionId: 'sess-win-algo-1', name: 'Win 算法 1 号', memberRole: 'pm' }],
    });
    assert.notEqual(macAppCore.channel.id, winAppCore.channel.id);

    const nodeDispatches: Array<{ taskId: string; sessionId?: string; cwd: string; prompt: string }> = [];
    const nodeCoordinator = createGroupChatCoordinator({
      workbenchRoot: path.join(tempRoot, 'win'),
      groupChatService: nodeService,
      tasksService: {
        readTask: async () => null,
      },
      agentsRepository: nodeAgentsRepo,
      broadcastAgentsUpdated: () => undefined,
      listTaskPtySnapshots: () => [],
      listAllPtySnapshots: () => [],
      dispatchPty: (input) => {
        nodeDispatches.push({
          taskId: input.taskId,
          sessionId: input.sessionId,
          cwd: input.cwd,
          prompt: input.prompt,
        });
        const sid = input.sessionId ?? 'sess-win-algo-1';
        return {
          status: 'reused',
          ptyKey: `task:${input.taskId}:${input.provider}:${sid}`,
          sessionId: sid,
          provider: input.provider,
          cwd: input.cwd,
        };
      },
      subscribePtyLifecycle: () => () => undefined,
      pollIntervalMs: 0,
      wakeupDebounceMs: 0,
    });

    const nodeSync = createGroupChatSyncManager({ groupChatService: nodeService });
    const nodeServer = await startNodeSyncServer({
      expectedToken: 'sync-hub-proj-token',
      onSyncSocket: (ws) => nodeSync.handleSyncConnection(ws),
    });

    const remoteNode: StoredRemoteNode = {
      id: 'node-win',
      name: 'Win工作机',
      url: nodeServer.baseUrl,
      token: 'sync-hub-proj-token',
      insecureTls: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const hubSync = createGroupChatSyncManager({
      groupChatService: hubService,
      nodesService: {
        listStoredRemoteNodes: () => [remoteNode],
        onNodesChanged: () => () => undefined,
      },
      initialBackoffMs: 40,
      maxBackoffMs: 120,
    });

    try {
      nodeCoordinator.start();
      nodeSync.start();
      hubSync.start();

      // Wait until Node handshake completes and knows its assignedNodeIdOnHub (`node-win`) and Win's `app-core` syncs to Hub.
      await waitForCondition(
        () =>
          nodeService.getAssignedNodeIdOnHub() === 'node-win'
          && Boolean(hubService.repository.getChannelById(winAppCore.channel.id)),
      );
      // Both `app-core` groups coexist cleanly on Hub with independent UUIDs & distinct `projectNodeId`!
      assert.equal(hubService.repository.getChannelById(macAppCore.channel.id)?.projectNodeId, 'local');
      assert.equal(hubService.repository.getChannelById(winAppCore.channel.id)?.projectNodeId, 'node-win');

      // 1. Hub sends a message mentioning borrowed Win member (`agent:node-win:win-algo-1`) in `hubAdasId`.
      await hubService.sendMessage({
        channelId: hubAdasId,
        senderType: 'member',
        taskId: 'adas-development',
        sessionId: 'sess-adas-pm',
        senderName: 'ADAS PM',
        content: '@Win 算法 1 号 请帮忙跑一下 ADAS 离线回放评测',
        mentions: ['agent:node-win:win-algo-1'],
      });

      // 2. Node MUST store it under the EXACT SAME immutable `hubAdasId` (ZERO channelId rewrite!),
      //    normalize metadata `projectNodeId: 'hub'` + participants (`node-win` -> `local`, `local` -> `hub`), and wake `Win 算法 1 号`!
      await waitForCondition(() => nodeDispatches.length === 1);
      assert.equal(nodeService.repository.getChannelById('project:local:adas-development'), null);
      assert.equal(nodeService.repository.getChannelById('project:hub:adas-development'), null);
      const nodeHubChannel = nodeService.repository.getChannelById(hubAdasId);
      assert.ok(nodeHubChannel, 'Node must preserve exact immutable project:<uuid> ID from Hub');
      assert.equal(nodeHubChannel.projectNodeId, 'hub');
      assert.equal(nodeHubChannel.projectId, 'adas-development');
      const winParticipantOnNode = nodeHubChannel.participants.find((p) => p.agentId === 'win-algo-1');
      const hubPmOnNode = nodeHubChannel.participants.find((p) => p.agentId === 'adas-pm');
      assert.equal(winParticipantOnNode?.nodeId, 'local');
      assert.equal(hubPmOnNode?.nodeId, 'hub');
      assert.equal(nodeDispatches[0].sessionId, 'sess-win-algo-1');
      assert.ok(nodeDispatches[0].prompt.includes(`channelId="${hubAdasId}"`));

      // 3. `Win 算法 1 号` replies in `hubAdasId` on Node ->
      //    upstream sync MUST land in Hub's EXACT SAME `hubAdasId` with ZERO duplicate channels!
      await nodeService.sendMessage({
        channelId: hubAdasId,
        senderType: 'member',
        taskId: 'adas-development',
        sessionId: 'sess-win-algo-1',
        senderName: 'Win 算法 1 号',
        content: '收到，已开始跑 ADAS 离线回放评测',
      });

      await waitForCondition(
        () => hubService.readMessages({ channelId: hubAdasId, limit: 10 }).messages.length === 2,
      );
      assert.equal(hubService.repository.getChannelById('project:node-win:adas-development'), null);
      const hubMessages = hubService.readMessages({ channelId: hubAdasId, limit: 10 }).messages;
      assert.equal(hubMessages[1].nodeId, 'node-win');
      assert.equal(hubMessages[1].content, '收到，已开始跑 ADAS 离线回放评测');
      // Hub's authoritative local project channel metadata & participants remain intact.
      const hubChannelAfter = hubService.repository.getChannelById(hubAdasId);
      assert.equal(hubChannelAfter?.avatar, 'badge:soul');
      assert.equal(hubChannelAfter?.projectNodeId, 'local');
      assert.equal(hubChannelAfter?.projectId, 'adas-development');
      assert.equal(hubChannelAfter?.participants.find((p) => p.agentId === 'adas-pm')?.nodeId, 'local');
      assert.equal(hubChannelAfter?.participants.find((p) => p.agentId === 'win-algo-1')?.nodeId, 'node-win');

      // 4. Legacy Node anti-split fallback: even if an un-upgraded Node sends upstream with `project:local:adas-development`
      //    (both with and without `channel` payload), Hub MUST merge straight into `hubAdasId` without splitting!
      hubService.ingestRemoteMessage({
        direction: 'upstream',
        sourceNodeId: 'node-win',
        sourceNodeName: 'Win工作机',
        channel: {
          id: 'project:local:adas-development',
          kind: 'group',
          title: 'ADAS 开发 · 项目群',
          participants: [
            { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
            {
              key: 'session:node-win:adas-development:sess-win-algo-1',
              kind: 'session',
              nodeId: 'node-win',
              taskId: 'adas-development',
              sessionId: 'sess-win-algo-1',
              agentId: 'win-algo-1',
              label: 'Win 算法 1 号',
            },
          ],
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T00:00:00.000Z',
        },
        message: {
          id: 9001,
          msgUid: 'legacy-node-echo-1',
          channelId: 'project:local:adas-development',
          senderType: 'member',
          senderName: 'Win 算法 1 号',
          nodeId: 'local',
          nodeName: 'Win工作机',
          taskId: 'adas-development',
          taskTitle: 'ADAS 开发',
          sessionId: 'sess-win-algo-1',
          provider: 'codex',
          kind: 'chat',
          background: null,
          conclusion: null,
          content: '旧版节点回流消息（带 channel）',
          artifacts: [],
          attachments: [],
          mentions: [],
          needsUserAttention: false,
          createdAt: '2026-12-06T13:20:00.000Z',
        },
      });
      hubService.ingestRemoteMessage({
        direction: 'upstream',
        sourceNodeId: 'node-win',
        sourceNodeName: 'Win工作机',
        message: {
          id: 9002,
          msgUid: 'legacy-node-echo-2',
          channelId: 'project:local:adas-development',
          senderType: 'member',
          senderName: 'Win 算法 1 号',
          nodeId: 'local',
          nodeName: 'Win工作机',
          taskId: 'adas-development',
          taskTitle: 'ADAS 开发',
          sessionId: 'sess-win-algo-1',
          provider: 'codex',
          kind: 'chat',
          background: null,
          conclusion: null,
          content: '旧版节点回流消息（无 channel）',
          artifacts: [],
          attachments: [],
          mentions: [],
          needsUserAttention: false,
          createdAt: '2026-12-06T13:21:00.000Z',
        },
      });

      assert.equal(hubService.repository.getChannelById('project:node-win:adas-development'), null);
      assert.equal(hubService.repository.getChannelById('project:local:adas-development'), null);
      const hubMessagesAfterLegacy = hubService.readMessages({
        channelId: hubAdasId,
        limit: 10,
      }).messages;
      assert.equal(hubMessagesAfterLegacy.length, 4);
      // B07 deterministic `(created_at, msg_uid, id)` timeline places 2026-12-06 legacy messages
      // chronologically ahead of freshly generated current-time messages.
      assert.equal(hubMessagesAfterLegacy[0].content, '旧版节点回流消息（带 channel）');
      assert.equal(hubMessagesAfterLegacy[1].content, '旧版节点回流消息（无 channel）');
    } finally {
      nodeCoordinator.stop();
      hubSync.stop();
      nodeSync.stop();
      await nodeServer.close();
      nodeStore.db.close();
      hubStore.db.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('replicates Hub -> Node downstream image blobs into remote assetsDir, rewrites artifacts to local absolute paths, preserves non-image files, and stays idempotent', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-sync-downstream-img-test-'));
    const hubWorkbench = path.join(tempRoot, 'mac-workbench');
    const hubHome = path.join(tempRoot, 'mac-home');
    const hubAssets = path.join(hubHome, '.friday', 'assets');
    const nodeWorkbench = path.join(tempRoot, 'win-workbench');
    const nodeHome = path.join(tempRoot, 'win-home');
    const nodeAssets = path.join(nodeHome, '.friday', 'assets');
    const winAgentWorkspace = path.join(nodeWorkbench, 'agents', 'win-vision');

    fs.mkdirSync(path.join(hubWorkbench, 'tasks', 'vision'), { recursive: true });
    fs.mkdirSync(hubAssets, { recursive: true });
    fs.mkdirSync(winAgentWorkspace, { recursive: true });
    // Intentionally do NOT pre-create `nodeAssets` to verify atomic mkdirSync on first downstream image receipt.

    const macShotPath = path.join(hubWorkbench, 'tasks', 'vision', 'ui-bug.png');
    const macShotBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 10, 20, 30, 40]);
    fs.writeFileSync(macShotPath, macShotBytes);

    const macPastedFilename = '1796612051906-420024-pasted.png';
    const macPastedPath = path.join(hubAssets, macPastedFilename);
    const macPastedBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 55, 66, 77, 88]);
    fs.writeFileSync(macPastedPath, macPastedBytes);

    const hubStore = createMemoryRepo();
    const nodeStore = createMemoryRepo();

    const nodeAgents = new Map<string, any>([
      [
        'win-vision',
        {
          id: 'win-vision',
          nodeId: 'local',
          name: 'Win 视觉工程',
          role: '工程',
          provider: 'codex',
          sessionId: 'sess-win-vision-1',
          avatarPokemonId: 25,
          workspaceDir: winAgentWorkspace,
          launchCwd: winAgentWorkspace,
          status: 'active',
          createdAt: '2026-12-07T00:00:00.000Z',
          updatedAt: '2026-12-07T00:00:00.000Z',
        },
      ],
    ]);
    const nodeAgentsRepo: any = {
      listAgents: () => [...nodeAgents.values()],
      getAgent: (id: string) => nodeAgents.get(id) ?? null,
      updateAgent: (id: string, patch: any) => {
        const cur = nodeAgents.get(id);
        if (!cur) return null;
        const next = { ...cur, ...patch };
        nodeAgents.set(id, next);
        return next;
      },
    };

    const nodeService = createGroupChatService({
      repository: nodeStore.repository,
      agentsRepository: nodeAgentsRepo,
      workbenchRoot: nodeWorkbench,
      homeDir: nodeHome,
      assetsDir: nodeAssets,
      getNodeName: () => 'Win工作机',
    });
    const hubService = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository: hubStore.repository,
      workbenchRoot: hubWorkbench,
      homeDir: hubHome,
      assetsDir: hubAssets,
      getNodeName: () => 'Mac-Hub',
    });

    const nodeDispatches: Array<{ taskId: string; sessionId?: string; prompt: string }> = [];
    const nodeCoordinator = createGroupChatCoordinator({
      workbenchRoot: nodeWorkbench,
      groupChatService: nodeService,
      tasksService: {
        readTask: async () => null,
      },
      agentsRepository: nodeAgentsRepo,
      broadcastAgentsUpdated: () => undefined,
      listTaskPtySnapshots: () => [],
      listAllPtySnapshots: () => [],
      dispatchPty: (input) => {
        nodeDispatches.push({
          taskId: input.taskId,
          sessionId: input.sessionId,
          prompt: input.prompt,
        });
        return {
          status: 'reused',
          ptyKey: `task:${input.taskId}:${input.provider}:${input.sessionId ?? 'sess-win-vision-1'}`,
          sessionId: input.sessionId ?? 'sess-win-vision-1',
          provider: input.provider,
          cwd: input.cwd,
        };
      },
      subscribePtyLifecycle: () => () => undefined,
      pollIntervalMs: 0,
      wakeupDebounceMs: 0,
    });

    const nodeSync = createGroupChatSyncManager({ groupChatService: nodeService });
    const nodeServer = await startNodeSyncServer({
      expectedToken: 'downstream-img-token',
      onSyncSocket: (ws) => nodeSync.handleSyncConnection(ws),
    });

    const remoteNode: StoredRemoteNode = {
      id: 'node-win-vision',
      name: 'Win工作机',
      url: nodeServer.baseUrl,
      token: 'downstream-img-token',
      insecureTls: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const hubSync = createGroupChatSyncManager({
      groupChatService: hubService,
      nodesService: {
        listStoredRemoteNodes: () => [remoteNode],
        onNodesChanged: () => () => undefined,
      },
      initialBackoffMs: 40,
      maxBackoffMs: 120,
    });

    try {
      nodeCoordinator.start();
      nodeSync.start();
      hubSync.start();

      await waitForCondition(() => hubSync.getSyncStatuses()[0]?.state === 'connected');
      await waitForCondition(() => nodeService.getAssignedNodeIdOnHub() === 'node-win-vision');

      // Shared project group on Hub with borrowed Win member.
      const proj = hubService.ensureProjectGroupChannel({
        projectId: 'vision-sync',
        projectTitle: '视觉联调',
        members: [
          {
            agentId: 'win-vision',
            agentNodeId: 'node-win-vision',
            taskId: 'vision-sync',
            sessionId: 'sess-win-vision-1',
            name: 'Win 视觉工程',
            memberRole: 'pm',
          },
        ],
      });

      // 1. Boss on Mac Hub sends 2 images (1 workbench screenshot + 1 pasted asset) + 1 non-image code path.
      const sentOnHub = await hubService.sendMessage({
        channelId: proj.channel.id,
        senderType: 'user',
        content: '@Win 视觉工程 看下这两张截图和代码文件',
        mentions: ['agent:node-win-vision:win-vision'],
        artifacts: [
          'tasks/vision/ui-bug.png',
          macPastedPath,
          'server/modules/group-chat/group-chat.sync.ts',
        ],
      });

      const hubImg0 = sentOnHub.message.attachments?.[0];
      const hubImg1 = sentOnHub.message.attachments?.[1];
      assert.equal(hubImg0?.kind, 'image');
      assert.equal(hubImg1?.kind, 'image');
      assert.equal(hubImg1.filename, macPastedFilename);

      // 2. Wait until Windows Node receives downstream message & wakes `Win 视觉工程`.
      await waitForCondition(() => nodeDispatches.length === 1);
      const nodeMsgs = nodeService.readMessages({ channelId: proj.channel.id, limit: 10 }).messages;
      assert.equal(nodeMsgs.length, 1);
      const nodeMsg = nodeMsgs[0];

      // Delete Mac originals to prove Windows Node wrote its own independent local copies.
      fs.unlinkSync(macShotPath);
      fs.unlinkSync(macPastedPath);

      const expectedNodeImg0Path = path.join(nodeAssets, hubImg0.filename);
      const expectedNodeImg1Path = path.join(nodeAssets, macPastedFilename);
      assert.ok(fs.existsSync(expectedNodeImg0Path));
      assert.ok(fs.existsSync(expectedNodeImg1Path));
      assert.deepEqual(fs.readFileSync(expectedNodeImg0Path), macShotBytes);
      assert.deepEqual(fs.readFileSync(expectedNodeImg1Path), macPastedBytes);

      // Windows Node's `artifacts` rewrites both images to Windows local absolute paths, drops Mac paths, and preserves the code file!
      assert.deepEqual(nodeMsg.artifacts, [
        expectedNodeImg0Path,
        expectedNodeImg1Path,
        'server/modules/group-chat/group-chat.sync.ts',
      ]);

      // Windows Node's structured `attachments` normalize `nodeId: 'hub'` and keep `/api/assets/images/...` URLs.
      assert.equal(nodeMsg.attachments?.length, 3);
      assert.equal(nodeMsg.attachments![0].kind, 'image');
      assert.equal(nodeMsg.attachments![0].nodeId, 'hub');
      assert.equal(nodeMsg.attachments![1].kind, 'image');
      assert.equal(nodeMsg.attachments![1].nodeId, 'hub');
      assert.equal(nodeMsg.attachments![2].kind, 'file');
      assert.equal(nodeMsg.attachments![2].nodeId, 'hub');

      // Wake-up prompt delivered to the Windows Agent exposes Windows local absolute paths (never Mac foreign paths!).
      assert.ok(nodeDispatches[0].prompt.includes(expectedNodeImg0Path));
      assert.ok(nodeDispatches[0].prompt.includes(expectedNodeImg1Path));
      assert.ok(nodeDispatches[0].prompt.includes('server/modules/group-chat/group-chat.sync.ts'));
      assert.ok(!nodeDispatches[0].prompt.includes(macPastedPath));

      // 3. Idempotency & edge-case checks on `ingestSyncedAttachmentsToLocalAssets` and legacy `ingestSyncedAttachmentsToHubAssets`:
      const existingFilename = '1799999999999-aaaa1111-keep.png';
      const existingTargetPath = path.join(nodeAssets, existingFilename);
      const originalSentinelBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
      const differentIncomingBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9, 9]);
      fs.writeFileSync(existingTargetPath, originalSentinelBytes);

      const idempotentResult = ingestSyncedAttachmentsToLocalAssets({
        assetsDir: nodeAssets,
        sourceNodeId: 'hub',
        artifacts: [
          `/Users/mac-boss/.friday/assets/${existingFilename}`,
          `/api/assets/images/${existingFilename}`,
          'README.md',
        ],
        attachments: [
          {
            kind: 'image',
            filename: existingFilename,
            url: `/api/assets/images/${existingFilename}`,
            name: 'keep.png',
            nodeId: 'local',
            originalPath: `/Users/mac-boss/.friday/assets/${existingFilename}`,
          },
          {
            kind: 'file',
            nodeId: 'local',
            path: '/Users/mac-boss/workbench/README.md',
            name: 'README.md',
          },
        ],
        attachmentBlobs: [
          {
            filename: existingFilename,
            name: 'keep.png',
            dataBase64: differentIncomingBytes.toString('base64'),
          },
        ],
      });
      // Must NOT overwrite existing file and must deduplicate rewritten image path while preserving non-image artifact.
      assert.deepEqual(fs.readFileSync(existingTargetPath), originalSentinelBytes);
      assert.deepEqual(idempotentResult.artifacts, [existingTargetPath, 'README.md']);

      // Re-ingesting without blobs when file already exists in assetsDir still rewrites foreign path & appends missing artifacts.
      const withoutBlobResult = ingestSyncedAttachmentsToLocalAssets({
        assetsDir: nodeAssets,
        sourceNodeId: 'hub',
        artifacts: [],
        attachments: [
          {
            kind: 'image',
            filename: existingFilename,
            url: `/api/assets/images/${existingFilename}`,
            name: 'keep.png',
            nodeId: 'local',
          },
        ],
        attachmentBlobs: undefined,
      });
      assert.deepEqual(withoutBlobResult.artifacts, [existingTargetPath]);

      // Backward-compatible `ingestSyncedAttachmentsToHubAssets` export keeps returning `GroupMessageAttachment[]`.
      const legacyAttachments = ingestSyncedAttachmentsToHubAssets({
        assetsDir: nodeAssets,
        sourceNodeId: 'node-win-vision',
        attachments: [
          {
            kind: 'image',
            filename: existingFilename,
            url: `/api/assets/images/${existingFilename}`,
            name: 'keep.png',
            nodeId: 'local',
          },
        ],
        attachmentBlobs: undefined,
      });
      assert.equal(legacyAttachments.length, 1);
      assert.equal(legacyAttachments[0].kind, 'image');
      assert.equal(legacyAttachments[0].nodeId, 'node-win-vision');
    } finally {
      nodeCoordinator.stop();
      hubSync.stop();
      nodeSync.stop();
      await nodeServer.close();
      nodeStore.db.close();
      hubStore.db.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('self-heals member nodeId in syncProjectGroupChannel and applies dual-insurance (nodeId + hasLocalAgent) wakeup without waking foreign nodes', () => {
    const nodeStore = createMemoryRepo();
    try {
      const localAgents = [
        {
          id: 'win-qa-2',
          nodeId: 'local',
          name: 'Win 验收 2 号',
          role: '验收',
          provider: 'codex',
          sessionId: 'sess-win-qa-2',
          avatarPokemonId: 196,
          workspaceDir: '/win/agents/win-qa-2',
          launchCwd: '/win/agents/win-qa-2',
          status: 'active',
        },
        {
          id: 'win-eng-1',
          nodeId: 'local',
          name: 'Win 工程 1 号',
          role: '工程',
          provider: 'codex',
          sessionId: 'sess-win-eng-1',
          avatarPokemonId: 25,
          workspaceDir: '/win/agents/win-eng-1',
          launchCwd: '/win/agents/win-eng-1',
          status: 'active',
        },
      ];
      const nodeService = createGroupChatService({
        repository: nodeStore.repository,
        agentsRepository: {
          listAgents: () => localAgents as never,
        },
        getSelfPeerId: () => 'peer-win-self',
        getNodeName: () => 'DESKTOP-TAC2FP7',
      });

      // 1. Cold-start (assignedNodeIdOnHub === null): `syncProjectGroupChannel` normalizes our own
      //    `selfPeerId` to `'local'` while NEVER hijacking a foreign peer's same-name agent (`node-other:win-qa-2`)!
      const coldSynced = nodeService.syncProjectGroupChannel({
        projectId: 'app-core',
        projectTitle: 'app-core标记改图',
        members: [
          { agentId: 'win-qa-2', agentNodeId: 'peer-win-self', name: 'Win 验收 2 号', memberRole: 'pm' },
          { agentId: 'win-qa-2', agentNodeId: 'node-foreign', name: 'Foreign Same-Name QA', memberRole: 'member' },
          { agentId: 'mac-pm', agentNodeId: 'hub', name: 'Mac PM', sessionId: 'sess-mac-pm', memberRole: 'member' },
          { agentId: 'other-dev', agentNodeId: 'node-other', name: 'Other Dev', sessionId: 'sess-other', memberRole: 'member' },
        ],
      });
      assert.ok(coldSynced.channel);
      const coldWinQa = coldSynced.channel.participants.find((p) => p.agentId === 'win-qa-2' && p.nodeId === 'local');
      const foreignSameName = coldSynced.channel.participants.find((p) => p.agentId === 'win-qa-2' && p.nodeId === 'node-foreign');
      const coldMacPm = coldSynced.channel.participants.find((p) => p.agentId === 'mac-pm');
      const coldOtherDev = coldSynced.channel.participants.find((p) => p.agentId === 'other-dev');
      assert.equal(coldWinQa?.nodeId, 'local');
      assert.equal(coldWinQa?.sessionId, 'sess-win-qa-2');
      assert.equal(coldWinQa?.key, 'session:local:app-core:sess-win-qa-2');
      assert.equal(foreignSameName?.nodeId, 'node-foreign');
      assert.equal(coldMacPm?.nodeId, 'hub');
      assert.equal(coldOtherDev?.nodeId, 'node-other');

      // 2. Handshake completed (`assignedNodeIdOnHub === 'node-63b0110dc139'`):
      //    even an agent not yet in `listAgents` with `agentNodeId === assignedNodeIdOnHub` normalizes to `'local'`.
      nodeService.setAssignedNodeIdOnHub('node-63b0110dc139');
      const postHandshake = nodeService.syncProjectGroupChannel({
        projectId: 'app-core',
        projectTitle: 'app-core标记改图',
        members: [
          { agentId: 'win-fresh', agentNodeId: 'node-63b0110dc139', name: 'Win 新人', memberRole: 'member' },
        ],
      });
      const freshParticipant = postHandshake.channel?.participants.find((p) => p.agentId === 'win-fresh');
      assert.equal(freshParticipant?.nodeId, 'local');
      assert.equal(freshParticipant?.key, 'agent:local:win-fresh');

      // 3. `resolveProjectGroupWakeTargets` dual-insurance wakeup & anti-false-wakeup checks:
      const dirtyProjectChannel = {
        id: 'project:00000000-0000-4000-8000-000000000123',
        kind: 'group' as const,
        title: 'app-core标记改图 · 项目群',
        projectNodeId: 'local',
        projectId: 'app-core',
        participants: [
          { key: 'user:local', kind: 'user' as const, nodeId: 'local', label: '黄皮耗子' },
          // Dirty legacy participant stored with remote nodeId instead of `'local'`.
          {
            key: 'session:node-63b0110dc139:app-core:sess-win-qa-2',
            kind: 'session' as const,
            nodeId: 'node-63b0110dc139',
            taskId: 'app-core',
            sessionId: 'sess-win-qa-2',
            agentId: 'win-qa-2',
            memberRole: 'pm',
            label: 'Win 验收 2 号',
          },
          // Borrowed Hub participant (must NEVER be woken on Windows!).
          {
            key: 'session:hub:app-core:sess-mac-pm',
            kind: 'session' as const,
            nodeId: 'hub',
            taskId: 'app-core',
            sessionId: 'sess-mac-pm',
            agentId: 'mac-pm',
            memberRole: 'member',
            label: 'Mac PM',
          },
          // Truly foreign third-node participant (must NEVER be woken on Windows!).
          {
            key: 'session:node-other:app-core:sess-other-1',
            kind: 'session' as const,
            nodeId: 'node-other',
            taskId: 'app-core',
            sessionId: 'sess-other-1',
            agentId: 'other-dev',
            memberRole: 'member',
            label: 'Other Dev',
          },
        ],
        createdAt: '2026-12-07T00:00:00.000Z',
        updatedAt: '2026-12-07T00:00:00.000Z',
      };

      const makeBossMsg = (content: string, mentions: string[] = []) => ({
        id: 1,
        msgUid: `msg-${Math.random()}`,
        channelId: dirtyProjectChannel.id,
        senderType: 'user' as const,
        senderName: '黄皮耗子',
        nodeId: 'hub',
        nodeName: 'MacBook',
        taskId: null,
        taskTitle: null,
        sessionId: null,
        provider: null,
        kind: 'chat' as const,
        background: null,
        conclusion: null,
        content,
        artifacts: [],
        attachments: [],
        mentions,
        needsUserAttention: false,
        createdAt: '2026-12-07T03:40:00.000Z',
      });

      const localAgentIds = new Set(['win-qa-2', 'win-eng-1']);
      const hasLocalAgent = (id: string) => localAgentIds.has(id);

      // 3a. Insurance #1 (`assignedNodeIdOnHub` matches dirty participant even when `targetNodeId === 'local'`).
      const wokenByAssignedNodeId = resolveProjectGroupWakeTargets({
        message: makeBossMsg('@Win 验收 2 号 看下这张改图', ['agent:node-63b0110dc139:win-qa-2']),
        channel: dirtyProjectChannel,
        origin: 'downstream',
        assignedNodeIdOnHub: 'node-63b0110dc139',
        targetNodeId: 'local',
      });
      assert.deepEqual(wokenByAssignedNodeId, [
        { taskId: 'app-core', sessionId: 'sess-win-qa-2', agentId: 'win-qa-2' },
      ]);

      // 3b. Insurance #2 (cold-start: `assignedNodeIdOnHub === null`, `hasLocalAgent` hits local `workbench_agents`).
      const wokenByLocalAgentTable = resolveProjectGroupWakeTargets({
        message: makeBossMsg('老板未点名直接发消息，应默认唤醒本机 PM'),
        channel: dirtyProjectChannel,
        origin: 'downstream',
        assignedNodeIdOnHub: null,
        targetNodeId: 'local',
        hasLocalAgent,
      });
      assert.deepEqual(wokenByLocalAgentTable, [
        { taskId: 'app-core', sessionId: 'sess-win-qa-2', agentId: 'win-qa-2' },
      ]);

      // 3c. Anti-false-wakeup: mentioning Hub member (`nodeId: 'hub'`) NEVER wakes on remote Node,
      //     even if `hasLocalAgent` hypothetically returned true.
      const hubMentionTargets = resolveProjectGroupWakeTargets({
        message: makeBossMsg('@Mac PM 请审核方案', ['agent:hub:mac-pm']),
        channel: dirtyProjectChannel,
        origin: 'downstream',
        assignedNodeIdOnHub: 'node-63b0110dc139',
        targetNodeId: 'local',
        hasLocalAgent: () => true,
      });
      assert.deepEqual(hubMentionTargets, []);

      // 3d. Anti-false-wakeup: mentioning foreign third-node member (`nodeId: 'node-other'`) NEVER wakes on this Node.
      const foreignMentionTargets = resolveProjectGroupWakeTargets({
        message: makeBossMsg('@Other Dev 跑个测试', ['agent:node-other:other-dev']),
        channel: dirtyProjectChannel,
        origin: 'downstream',
        assignedNodeIdOnHub: 'node-63b0110dc139',
        targetNodeId: 'local',
        hasLocalAgent,
      });
      assert.deepEqual(foreignMentionTargets, []);

      // 3e. Anti-false-wakeup on un-normalized Hub-perspective downstream channel:
      //     Hub's own PM still carries `nodeId: 'local'`, while `targetNodeId === 'node-63b0110dc139'` -> MUST NOT wake Hub PM!
      const unnormalizedHubChannel = {
        ...dirtyProjectChannel,
        projectNodeId: undefined,
        participants: [
          { key: 'user:local', kind: 'user' as const, nodeId: 'local', label: '黄皮耗子' },
          {
            key: 'session:local:app-core:sess-mac-pm',
            kind: 'session' as const,
            nodeId: 'local',
            taskId: 'app-core',
            sessionId: 'sess-mac-pm',
            agentId: 'mac-pm',
            memberRole: 'pm',
            label: 'Mac PM',
          },
          {
            key: 'session:node-63b0110dc139:app-core:sess-win-qa-2',
            kind: 'session' as const,
            nodeId: 'node-63b0110dc139',
            taskId: 'app-core',
            sessionId: 'sess-win-qa-2',
            agentId: 'win-qa-2',
            memberRole: 'member',
            label: 'Win 验收 2 号',
          },
        ],
      };
      const unnormalizedMacPmTargets = resolveProjectGroupWakeTargets({
        message: makeBossMsg('@Mac PM 请确认', ['agent:local:mac-pm']),
        channel: unnormalizedHubChannel,
        origin: 'downstream',
        assignedNodeIdOnHub: 'node-63b0110dc139',
        targetNodeId: 'node-63b0110dc139',
        hasLocalAgent,
      });
      assert.deepEqual(unnormalizedMacPmTargets, []);
    } finally {
      nodeStore.db.close();
    }
  });

  it('syncs remote projectStatus transitions (including archived) over /ws/group-sync and retains archived status in Hub offline snapshot', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-sync-project-status-'));
    const nodeStore = createMemoryRepo();
    const hubStore = createMemoryRepo();
    const nodeTasks = new Map<string, Record<string, unknown>>([
      [
        'win-proxy',
        {
          id: 'win-proxy',
          title: 'Win 代理项目',
          status: 'in_progress',
          taskDir: path.join(tempRoot, 'win', 'tasks', 'win-proxy'),
          repos: [],
          sessions: [],
        },
      ],
      [
        'win-never-synced-old',
        {
          id: 'win-never-synced-old',
          title: '未同步旧归档',
          status: 'archived',
          taskDir: path.join(tempRoot, 'win', 'tasks', 'win-never-synced-old'),
          repos: [],
          sessions: [],
        },
      ],
    ]);

    const nodeService = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository: nodeStore.repository,
      tasksService: {
        readTask: async (taskId: string) => nodeTasks.get(taskId) ?? null,
      } as never,
      workbenchRoot: path.join(tempRoot, 'win'),
      getNodeName: () => 'Win工作机',
    });
    const hubService = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository: hubStore.repository,
      workbenchRoot: path.join(tempRoot, 'mac'),
      getNodeName: () => 'Mac-Hub',
    });
    const hubWsFrames: Array<Record<string, unknown>> = [];
    hubService.attachWebSocketClient({
      readyState: 1,
      send: (payload: string) => {
        hubWsFrames.push(JSON.parse(payload) as Record<string, unknown>);
      },
    });

    const createdWinProxy = nodeService.ensureProjectGroupChannel({
      projectId: 'win-proxy',
      projectTitle: 'Win 代理项目',
      projectStatus: 'in_progress',
      members: [{ agentId: 'win-eng', taskId: 'win-proxy', name: 'Win 工程', memberRole: 'pm' }],
    });
    const createdOldArchived = nodeService.ensureProjectGroupChannel({
      projectId: 'win-never-synced-old',
      projectTitle: '未同步旧归档',
      projectStatus: 'archived',
      members: [{ agentId: 'win-eng', taskId: 'win-never-synced-old', name: 'Win 工程', memberRole: 'pm' }],
    });

    const nodeSync = createGroupChatSyncManager({ groupChatService: nodeService });
    const nodeServer = await startNodeSyncServer({
      expectedToken: 'sync-status-token',
      onSyncSocket: (ws) => nodeSync.handleSyncConnection(ws),
    });

    const remoteNode: StoredRemoteNode = {
      id: 'node-win',
      name: 'Win工作机',
      url: nodeServer.baseUrl,
      token: 'sync-status-token',
      insecureTls: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const hubSync = createGroupChatSyncManager({
      groupChatService: hubService,
      nodesService: {
        listStoredRemoteNodes: () => [remoteNode],
        onNodesChanged: () => () => undefined,
      },
      initialBackoffMs: 40,
      maxBackoffMs: 120,
    });

    try {
      nodeSync.start();
      hubSync.start();

      // 1. Handshake syncs active project with projectStatus = 'in_progress' and skips unseen archived project.
      await waitForCondition(
        () => hubService.repository.getChannelById(createdWinProxy.channel.id)?.projectStatus === 'in_progress',
      );
      assert.equal(hubService.repository.getChannelById(createdOldArchived.channel.id), null);

      // 2. Archiving on remote Node syncs projectStatus = 'archived' to Hub and broadcasts to UI.
      hubWsFrames.length = 0;
      nodeTasks.set('win-proxy', {
        ...nodeTasks.get('win-proxy')!,
        status: 'archived',
      });
      nodeService.syncProjectGroupChannel({
        projectId: 'win-proxy',
        projectTitle: 'Win 代理项目',
        projectStatus: 'archived',
        members: [],
        onlyIfExists: true,
      });

      await waitForCondition(
        () => hubService.repository.getChannelById(createdWinProxy.channel.id)?.projectStatus === 'archived',
      );
      const archivedBroadcast = hubWsFrames.find(
        (frame) =>
          frame.type === 'group_chat.channel'
          && (frame.channel as { id?: string; projectStatus?: string })?.id === createdWinProxy.channel.id
          && (frame.channel as { projectStatus?: string })?.projectStatus === 'archived',
      );
      assert.ok(archivedBroadcast);

      // 3. After remote node disconnects (offline), Hub still deterministically serves archived projectStatus from SQLite snapshot.
      hubSync.stop();
      nodeSync.stop();
      await nodeServer.close();

      const offlineSummary = hubService
        .listChannels()
        .channels.find((ch) => ch.id === createdWinProxy.channel.id);
      assert.equal(offlineSummary?.projectStatus, 'archived');
    } finally {
      hubSync.stop();
      nodeSync.stop();
      await nodeServer.close().catch(() => undefined);
      nodeStore.db.close();
      hubStore.db.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('supports peer-equal multi-machine Fridays: Main Group anti-collision wakeup, sessionless Win Friday boot, and Friday-to-Friday DM', async () => {
    const nodeStore = createMemoryRepo();
    const hubStore = createMemoryRepo();

    const macFridayAgent = {
      id: 'friday-high',
      nodeId: 'local',
      name: '星期五 · high',
      role: '总控',
      provider: 'agy',
      sessionId: 'friday-mac-1',
      avatarPokemonId: 493,
      workspaceDir: os.tmpdir(),
      launchCwd: os.tmpdir(),
      status: 'active' as const,
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:00.000Z',
    };

    const winFridayAgent = {
      id: '_friday',
      nodeId: 'local',
      name: '星期五',
      role: '总控',
      provider: 'agy',
      sessionId: null as string | null, // Sessionless fresh Windows Friday!
      avatarPokemonId: 493,
      workspaceDir: os.tmpdir(),
      launchCwd: os.tmpdir(),
      status: 'active' as const,
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:00.000Z',
    };

    const hubAgentsRepo = {
      listAgents: () => [macFridayAgent],
      getAgent: (id: string) => (id === macFridayAgent.id ? macFridayAgent : null),
      updateAgent: () => macFridayAgent,
    };
    const nodeAgentsRepo = {
      listAgents: () => [winFridayAgent],
      getAgent: (id: string) => (id === winFridayAgent.id ? winFridayAgent : null),
      updateAgent: (_id: string, patch: { sessionId?: string | null }) => {
        if (patch.sessionId !== undefined) winFridayAgent.sessionId = patch.sessionId;
        return winFridayAgent;
      },
    };

    const hubService = createGroupChatService({
      repository: hubStore.repository,
      getNodeName: () => 'Mac-Hub',
      agentsRepository: hubAgentsRepo,
    });

    const nodeService = createGroupChatService({
      repository: nodeStore.repository,
      getNodeName: () => 'Win-Node',
      agentsRepository: nodeAgentsRepo,
    });

    const hubDispatches: DispatchManagedPtyInput[] = [];
    const nodeDispatches: DispatchManagedPtyInput[] = [];
    const macFridayTask = makeTask('_friday', '星期五', [{ provider: 'agy', id: 'friday-mac-1', label: 'high' }]);

    const hubCoordinator = createGroupChatCoordinator({
      workbenchRoot: os.tmpdir(),
      groupChatService: hubService,
      tasksService: {
        readTask: async (id) => (id === '_friday' ? macFridayTask : null),
      },
      agentsRepository: hubAgentsRepo,
      listTaskPtySnapshots: () => [makeIdleFridaySnapshot()],
      listAllPtySnapshots: () => [makeIdleFridaySnapshot()],
      dispatchPty: (input) => {
        hubDispatches.push(input);
        return {
          status: 'reused',
          ptyKey: 'mac-friday-pty',
          sessionId: input.sessionId ?? 'friday-mac-1',
          provider: input.provider,
          cwd: input.cwd,
        };
      },
      subscribePtyLifecycle: () => () => undefined,
      pollIntervalMs: 0,
      wakeupDebounceMs: 0,
    });

    const nodeCoordinator = createGroupChatCoordinator({
      workbenchRoot: os.tmpdir(),
      groupChatService: nodeService,
      tasksService: {
        readTask: async () => null,
      },
      agentsRepository: nodeAgentsRepo,
      listTaskPtySnapshots: () => [],
      listAllPtySnapshots: () => [],
      dispatchPty: (input) => {
        nodeDispatches.push(input);
        return {
          status: 'created',
          ptyKey: 'win-friday-pty',
          sessionId: input.sessionId ?? 'win-friday-booted-1',
          provider: input.provider,
          cwd: input.cwd,
        };
      },
      subscribePtyLifecycle: () => () => undefined,
      pollIntervalMs: 0,
      wakeupDebounceMs: 0,
    });

    const nodeSync = createGroupChatSyncManager({ groupChatService: nodeService });
    const nodeServer = await startNodeSyncServer({
      expectedToken: 'peer-friday-token',
      onSyncSocket: (ws) => nodeSync.handleSyncConnection(ws),
    });

    const remoteNode: StoredRemoteNode = {
      id: 'node-win-peer',
      name: 'Win工作机',
      remoteHostname: 'DESKTOP-WIN-PEER',
      url: nodeServer.baseUrl,
      token: 'peer-friday-token',
      insecureTls: true,
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:00.000Z',
    };

    const hubSync = createGroupChatSyncManager({
      groupChatService: hubService,
      nodesService: {
        listStoredRemoteNodes: () => [remoteNode],
        onNodesChanged: () => () => undefined,
      },
      initialBackoffMs: 40,
      maxBackoffMs: 120,
    });

    try {
      hubCoordinator.start();
      nodeCoordinator.start();
      nodeSync.start();
      hubSync.start();

      await waitForCondition(
        () =>
          hubSync.getSyncStatuses()[0]?.state === 'connected'
          && nodeService.getAssignedNodeIdOnHub() === 'node-win-peer',
      );

      // 1. Main Group unmentioned user message -> NEITHER Mac Friday NOR Win Friday wakes!
      await hubService.sendMessage({
        senderType: 'user',
        content: '大家看一眼总群公告，不点名谁都不要抢答',
      });
      await waitForCondition(() => nodeService.readMessages({ limit: 10 }).messages.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(hubDispatches.length, 0);
      assert.equal(nodeDispatches.length, 0);

      // 2. Main Group explicit mention of Mac Friday (`agent:local:friday-high`) -> ONLY Mac Friday wakes!
      await hubService.sendMessage({
        senderType: 'user',
        content: '@星期五 · high 请整理一下 Mac 端发布清单',
        mentions: ['agent:local:friday-high'],
      });
      await waitForCondition(() => hubDispatches.length === 1);
      await waitForCondition(() => nodeService.readMessages({ limit: 10 }).messages.length === 2);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(hubDispatches.length, 1);
      assert.equal(nodeDispatches.length, 0);

      // 3. Main Group explicit mention of Win Friday (`agent:node-win-peer:_friday`, sessionless!) -> ONLY Win Friday wakes!
      await hubService.sendMessage({
        senderType: 'user',
        content: '@Win 星期五 检查一下 Windows 显卡显存占用',
        mentions: ['agent:node-win-peer:_friday'],
      });
      await waitForCondition(() => nodeDispatches.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(nodeDispatches.length, 1);
      assert.equal(nodeDispatches[0].taskId, '_friday');
      assert.equal(hubDispatches.length, 1);

      // 4. Local `system_fallback` on Windows Node -> wakes ONLY Win Friday, NOT Mac Friday!
      await nodeService.postSystemFallback({
        taskId: 'win-gpu-job',
        taskTitle: 'Windows GPU 作业',
        sessionId: 'win-crash-sess',
        provider: 'codex',
        content: 'Windows GPU 作业异常退出 (exit_code=1)',
      });
      await waitForCondition(() => nodeDispatches.length === 2);
      await waitForCondition(() => hubService.readMessages({ limit: 10 }).messages.length === 4);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(nodeDispatches.length, 2);
      assert.equal(hubDispatches.length, 1);

      // 5. Peer Friday-to-Friday DM (`local:_friday` <-> `node-win-peer:_friday`) succeeds with ZERO `SELF_DM_NOT_ALLOWED`
      //    and wakes Win Friday cleanly!
      const peerDm = await hubService.sendMessage({
        senderType: 'owner',
        taskId: '_friday',
        sessionId: 'friday-mac-1',
        toTaskId: '_friday',
        toNodeId: 'node-win-peer',
        toAgentId: '_friday',
        content: 'Win 总控你好，同步一下今晚的双机联调窗口',
      });
      assert.equal(peerDm.channel.kind, 'dm');
      await waitForCondition(() => nodeDispatches.length === 3);
      assert.equal(nodeDispatches[2].taskId, '_friday');
      assert.ok(nodeDispatches[2].prompt.includes('今晚的双机联调窗口'));
    } finally {
      hubSync.stop();
      hubCoordinator.stop();
      nodeCoordinator.stop();
      nodeSync.stop();
      await nodeServer.close().catch(() => undefined);
      nodeStore.db.close();
      hubStore.db.close();
    }
  });

  it('deduplicates full-mesh bidirectional /ws/group-sync connections by canonical peerId while preserving one-way firewall fallback', async () => {
    const storeA = createMemoryRepo();
    const storeB = createMemoryRepo();
    const peerIdA = 'node-aaa111222333';
    const peerIdB = 'node-bbb444555666';
    const tokenA = 'mesh-token-a';
    const tokenB = 'mesh-token-b';

    const serviceA = createGroupChatService({
      repository: storeA.repository,
      getNodeName: () => 'Peer-A-Mac',
      agentsRepository: {
        listAgents: () => [
          {
            id: '_friday',
            nodeId: 'local',
            name: '星期五 A',
            role: '总控',
            provider: 'agy',
            sessionId: 'sess-a',
            avatarPokemonId: 493,
            workspaceDir: '/mac/_friday',
            launchCwd: '/mac/_friday',
            status: 'active',
          },
        ] as never,
      },
      tasksService: {
        readTask: async () => null,
        listTasksPayload: async () => ({
          workbenchRoot: '/mac',
          workbenchProjectId: null,
          tasksRoot: '/mac/tasks',
          tasks: [
            {
              id: '_friday',
              title: '星期五 A',
              status: 'in_progress',
              repos: [],
              sessions: [{ provider: 'agy', id: 'sess-a', label: '星期五 A' }],
              createdAt: '2026-12-10T00:00:00.000Z',
              updatedAt: '2026-12-10T00:00:00.000Z',
              checklist: { done: 0, total: 0 },
              taskDir: '/mac/_friday',
              readmePath: '/mac/_friday/README.md',
              files: [],
            },
          ],
          availableRepos: [],
        }),
      } as never,
    });

    const serviceB = createGroupChatService({
      repository: storeB.repository,
      getNodeName: () => 'Peer-B-Win',
      agentsRepository: {
        listAgents: () => [
          {
            id: '_friday',
            nodeId: 'local',
            name: '固拉多 B',
            role: '总控',
            provider: 'codex',
            sessionId: 'sess-b',
            avatarPokemonId: 383,
            workspaceDir: 'D:/win/_friday',
            launchCwd: 'D:/win/_friday',
            status: 'active',
          },
        ] as never,
      },
      tasksService: {
        readTask: async () => null,
        listTasksPayload: async () => ({
          workbenchRoot: 'D:/win',
          workbenchProjectId: null,
          tasksRoot: 'D:/win/tasks',
          tasks: [
            {
              id: '_friday',
              title: '固拉多 B',
              status: 'in_progress',
              repos: [],
              sessions: [{ provider: 'codex', id: 'sess-b', label: '固拉多 B' }],
              createdAt: '2026-12-10T00:00:00.000Z',
              updatedAt: '2026-12-10T00:00:00.000Z',
              checklist: { done: 0, total: 0 },
              taskDir: 'D:/win/_friday',
              readmePath: 'D:/win/_friday/README.md',
              files: [],
            },
          ],
          availableRepos: [],
        }),
      } as never,
    });

    let inboundFramesOnA = 0;
    let inboundFramesOnB = 0;

    let syncA!: ReturnType<typeof createGroupChatSyncManager>;
    let syncB!: ReturnType<typeof createGroupChatSyncManager>;

    const serverA = await startNodeSyncServer({
      expectedToken: tokenA,
      onSyncSocket: (ws) => {
        ws.on('message', (raw) => {
          try {
            const parsed = JSON.parse(String(raw)) as { type?: string };
            if (parsed.type === 'message' || parsed.type === 'downstream_message') {
              inboundFramesOnA += 1;
            }
          } catch {
            // ignore
          }
        });
        syncA.handleSyncConnection(ws);
      },
    });

    const serverB = await startNodeSyncServer({
      expectedToken: tokenB,
      onSyncSocket: (ws) => {
        ws.on('message', (raw) => {
          try {
            const parsed = JSON.parse(String(raw)) as { type?: string };
            if (parsed.type === 'message' || parsed.type === 'downstream_message') {
              inboundFramesOnB += 1;
            }
          } catch {
            // ignore
          }
        });
        syncB.handleSyncConnection(ws);
      },
    });

    const nowIso = '2026-12-10T00:00:00.000Z';
    const nodeBRecord: StoredRemoteNode = {
      id: peerIdB,
      peerId: peerIdB,
      name: 'Peer-B-Win',
      url: serverB.baseUrl,
      token: tokenB,
      insecureTls: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const nodeARecord: StoredRemoteNode = {
      id: peerIdA,
      peerId: peerIdA,
      name: 'Peer-A-Mac',
      url: serverA.baseUrl,
      token: tokenA,
      insecureTls: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    let bNodes: StoredRemoteNode[] = [nodeARecord];
    const bListeners = new Set<(nodes: StoredRemoteNode[]) => void>();

    syncA = createGroupChatSyncManager({
      groupChatService: serviceA,
      nodesService: {
        getSelfId: () => peerIdA,
        listStoredRemoteNodes: () => [nodeBRecord],
        onNodesChanged: () => () => undefined,
      },
      initialBackoffMs: 50,
      maxBackoffMs: 200,
    });

    syncB = createGroupChatSyncManager({
      groupChatService: serviceB,
      nodesService: {
        getSelfId: () => peerIdB,
        listStoredRemoteNodes: () => bNodes,
        onNodesChanged: (cb) => {
          bListeners.add(cb);
          return () => bListeners.delete(cb);
        },
      },
      initialBackoffMs: 50,
      maxBackoffMs: 200,
    });

    try {
      // 1. Full bidirectional mesh: BOTH A->B and B->A connect and exchange peerIds.
      syncA.start();
      syncB.start();

      await waitForCondition(
        () =>
          syncA.getSyncStatuses()[0]?.state === 'connected'
          && syncB.getSyncStatuses()[0]?.state === 'connected',
      );
      // Give hello/hello_ack a short tick to complete on both directions.
      await new Promise((resolve) => setTimeout(resolve, 120));

      // Querying remote members from BOTH sides returns exactly 1 reachable peer (no duplicates!).
      const membersSeenByA = await syncA.queryRemoteMembers({ timeoutMs: 1000 });
      assert.equal(membersSeenByA.length, 1);
      assert.equal(membersSeenByA[0]?.reachable, true);
      assert.equal(membersSeenByA[0]?.members[0]?.sessionLabel, '固拉多 B');

      const membersSeenByB = await syncB.queryRemoteMembers({ timeoutMs: 1000 });
      assert.equal(membersSeenByB.length, 1);
      assert.equal(membersSeenByB[0]?.reachable, true);
      assert.equal(membersSeenByB[0]?.members[0]?.sessionLabel, '星期五 A');

      // Reset frame counters after handshake, then send 1 message from A and 1 from B.
      inboundFramesOnA = 0;
      inboundFramesOnB = 0;

      await serviceA.sendMessage({
        senderType: 'user',
        content: '来自 Peer A 的对等消息',
      });
      await waitForCondition(() =>
        serviceB.readMessages({ limit: 10 }).messages.some((m) => m.content === '来自 Peer A 的对等消息'),
      );

      await serviceB.sendMessage({
        senderType: 'user',
        content: '来自 Peer B 的对等消息',
      });
      await waitForCondition(() =>
        serviceA.readMessages({ limit: 10 }).messages.some((m) => m.content === '来自 Peer B 的对等消息'),
      );

      await new Promise((resolve) => setTimeout(resolve, 120));

      // High-peerId side (B) skipped redundant outbound B->A (inboundFramesOnA === 0),
      // and low-peerId side (A) skipped redundant inbound B->A (inboundFramesOnB === 1).
      assert.equal(inboundFramesOnB, 1, 'Peer A should deliver to Peer B once over canonical A->B link');
      assert.equal(inboundFramesOnA, 0, 'Peer B should use greeted inbound A->B link instead of redundant outbound B->A');

      // 2. One-way firewall resilience: break B's outbound URL to A while A->B stays connected!
      bNodes = [
        {
          id: peerIdA,
          peerId: peerIdA,
          name: 'Peer-A-Mac',
          url: 'http://127.0.0.1:1',
          token: tokenA,
          insecureTls: false,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ];
      for (const listener of bListeners) listener(bNodes);
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Even with outbound B->A broken, B still queries A cleanly over inbound A->B (1 reachable, 0 disconnected)!
      const membersInFirewall = await syncB.queryRemoteMembers({ timeoutMs: 1000 });
      assert.equal(membersInFirewall.length, 1);
      assert.equal(membersInFirewall[0]?.reachable, true);
      assert.equal(membersInFirewall[0]?.nodeId, peerIdA);

      // B can still send messages to A over the surviving inbound A->B socket!
      await serviceB.sendMessage({
        senderType: 'user',
        content: '单向防火墙下的 B 消息',
      });
      await waitForCondition(() =>
        serviceA.readMessages({ limit: 10 }).messages.some((m) => m.content === '单向防火墙下的 B 消息'),
      );
    } finally {
      syncA.stop();
      syncB.stop();
      await serverA.close().catch(() => undefined);
      await serverB.close().catch(() => undefined);
      storeA.db.close();
      storeB.db.close();
    }
  });

  it('rewrites structured mention node perspectives cleanly across Win <-> Mac upstream & downstream sync while preserving user:local and all', async () => {
    // 1. Pure unit tests on `rewriteMentionNodePerspective` (single-pass swap, no double-rewrite).
    assert.equal(
      rewriteMentionNodePerspective('agent:local:win-4', { localAsNodeId: 'node-win', nodeIdAsLocal: 'node-mac' }),
      'agent:node-win:win-4',
    );
    assert.equal(
      rewriteMentionNodePerspective('agent:node-mac:mac-1', { localAsNodeId: 'node-win', nodeIdAsLocal: 'node-mac' }),
      'agent:local:mac-1',
    );
    assert.equal(
      rewriteMentionNodePerspective('agent:node-win:win-4', { localAsNodeId: 'node-mac', nodeIdAsLocal: 'node-win' }),
      'agent:local:win-4',
    );
    assert.equal(
      rewriteMentionNodePerspective('session:local:proj-a:sess-1', { localAsNodeId: 'node-win', nodeIdAsLocal: 'node-mac' }),
      'session:node-win:proj-a:sess-1',
    );
    assert.equal(
      rewriteMentionNodePerspective('session:node-win:proj-a:sess-1', { localAsNodeId: 'node-mac', nodeIdAsLocal: 'node-win' }),
      'session:local:proj-a:sess-1',
    );
    assert.equal(
      rewriteMentionNodePerspective('task:local:proj-a', { localAsNodeId: 'node-win', nodeIdAsLocal: 'node-mac' }),
      'task:node-win:proj-a',
    );
    assert.equal(
      rewriteMentionNodePerspective('task:node-win:proj-a', { localAsNodeId: 'node-mac', nodeIdAsLocal: 'node-win' }),
      'task:local:proj-a',
    );
    assert.equal(
      rewriteMentionNodePerspective('agent:node-linux:linux-1', { localAsNodeId: 'node-win', nodeIdAsLocal: 'node-mac' }),
      'agent:node-linux:linux-1',
    );
    assert.equal(
      rewriteMentionNodePerspective('user:local', { localAsNodeId: 'node-win', nodeIdAsLocal: 'node-mac' }),
      'user:local',
    );
    assert.equal(
      rewriteMentionNodePerspective('all', { localAsNodeId: 'node-win', nodeIdAsLocal: 'node-mac' }),
      'all',
    );

    // 2. Real `/ws/group-sync` bidirectional integration test (Win -> Mac upstream & Mac -> Win downstream).
    const macStore = createMemoryRepo();
    const winStore = createMemoryRepo();
    const macService = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository: macStore.repository,
      getNodeName: () => 'Mac-Peer',
    });
    const winService = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository: winStore.repository,
      getNodeName: () => 'Win-Peer',
    });

    const winSync = createGroupChatSyncManager({
      groupChatService: winService,
      getSelfPeerId: () => 'node-win',
    });
    const winServer = await startNodeSyncServer({
      expectedToken: 'sync-mention-perspective-token',
      onSyncSocket: (ws) => winSync.handleSyncConnection(ws),
    });

    const winRemoteNode: StoredRemoteNode = {
      id: 'node-win',
      peerId: 'node-win',
      name: 'Win-Peer',
      url: winServer.baseUrl,
      token: 'sync-mention-perspective-token',
      insecureTls: false,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    };

    const macSync = createGroupChatSyncManager({
      groupChatService: macService,
      getSelfPeerId: () => 'node-mac',
      nodesService: {
        getSelfId: () => 'node-mac',
        listStoredRemoteNodes: () => [winRemoteNode],
        onNodesChanged: () => () => undefined,
      },
      initialBackoffMs: 50,
      maxBackoffMs: 200,
    });

    try {
      macSync.start();
      await waitForCondition(
        () =>
          macSync.getSyncStatuses()[0]?.state === 'connected'
          && winService.getAssignedNodeIdOnHub() === 'node-win',
      );

      // 2a. Win -> Mac upstream: Win mentions local `win-4`, remote `mac-1`, `session`, `task`, `user:local`, `all` (both `mentions[]` and inline `@{...}` body tokens).
      await winService.sendMessage({
        taskId: 'win-qa-1',
        agentId: 'win-qa-agent-1',
        senderName: 'Win 验收 1 号',
        content:
          '@{agent:local:win-4} 请复核，抄送 @{agent:node-mac:mac-1|Mac 旧名}、@{session:local:proj-win:sess-4}、@{task:local:proj-win}、@{user:local}、@{all}，保留普通文本 @{plain-brace} 与 {local}',
        mentions: [
          'agent:local:win-4',
          'agent:node-mac:mac-1',
          'session:local:proj-win:sess-4',
          'task:local:proj-win',
          'user:local',
          'all',
        ],
      });

      await waitForCondition(() =>
        macService.readMessages({ limit: 10 }).messages.some((m) => m.content.includes('请复核')),
      );
      const macUpstreamMsg = macService
        .readMessages({ limit: 10 })
        .messages.find((m) => m.content.includes('请复核'))!;
      assert.equal(macUpstreamMsg.agentId, 'win-qa-agent-1');
      assert.equal(
        macUpstreamMsg.content,
        '@{agent:node-win:win-4} 请复核，抄送 @{agent:local:mac-1|Mac 旧名}、@{session:node-win:proj-win:sess-4}、@{task:node-win:proj-win}、@{user:local}、@{all}，保留普通文本 @{plain-brace} 与 {local}',
      );
      assert.deepEqual(macUpstreamMsg.mentions, [
        'agent:node-win:win-4',
        'agent:local:mac-1',
        'session:node-win:proj-win:sess-4',
        'task:node-win:proj-win',
        'user:local',
        'all',
      ]);

      // 2b. Mac -> Win downstream: Mac mentions remote `win-4`, local `mac-1`, `session`, `task`, `user:local`, `all` (both `mentions[]` and inline `@{...}` body tokens).
      await macService.sendMessage({
        senderType: 'member',
        taskId: 'mac-dev-1',
        agentId: 'mac-dev-agent-1',
        senderName: 'Mac 1 号',
        content: '@{agent:node-win:win-4} 和 @{agent:local:mac-1} 同步进度 @{user:local} @{all} @{not_structured}',
        mentions: [
          'agent:node-win:win-4',
          'agent:local:mac-1',
          'session:node-win:proj-win:sess-4',
          'task:node-win:proj-win',
          'user:local',
          'all',
        ],
      });

      await waitForCondition(() =>
        winService.readMessages({ limit: 10 }).messages.some((m) => m.content.includes('同步进度')),
      );
      const winDownstreamMsg = winService
        .readMessages({ limit: 10 })
        .messages.find((m) => m.content.includes('同步进度'))!;
      assert.equal(winDownstreamMsg.agentId, 'mac-dev-agent-1');
      assert.equal(winDownstreamMsg.nodeId, 'node-mac');
      assert.equal(
        winDownstreamMsg.content,
        '@{agent:local:win-4} 和 @{agent:node-mac:mac-1} 同步进度 @{user:local} @{all} @{not_structured}',
      );
      // Pure helper check: plain text without `@{` and unrelated brace expressions stay untouched.
      assert.equal(
        rewriteContentInlineMentionsForPerspective('plain {local} @{foo} @{agent:local:a1}', {
          localAsNodeId: 'node-win',
          nodeIdAsLocal: 'node-mac',
        }),
        'plain {local} @{foo} @{agent:node-win:a1}',
      );
      assert.deepEqual(winDownstreamMsg.mentions, [
        'agent:local:win-4',
        'agent:node-mac:mac-1',
        'session:local:proj-win:sess-4',
        'task:local:proj-win',
        'user:local',
        'all',
      ]);

      // 3. Full cross-node perspective audit: `attachments[].nodeId`, `channel.projectNodeId`, `channel.participants[].nodeId` + `key`.
      const rewrittenAtts = rewriteAttachmentsNodePerspective(
        [
          { kind: 'file', nodeId: 'local', path: 'D:\\workbench\\a.ts', name: 'a.ts' },
          { kind: 'file', nodeId: 'node-mac', path: '/Users/dev/b.ts', name: 'b.ts' },
          { kind: 'image', filename: 'x.png', url: '/api/assets/images/x.png', name: 'x.png', nodeId: 'local' },
        ],
        { localAsNodeId: 'node-win', nodeIdAsLocal: 'node-mac' },
      )!;
      assert.equal(rewrittenAtts[0].nodeId, 'node-win');
      assert.equal(rewrittenAtts[1].nodeId, 'local');
      assert.equal(rewrittenAtts[2].nodeId, 'node-win');

      const macProject = macService.ensureProjectGroupChannel({
        projectId: 'p2p-proj-mac',
        projectTitle: 'Mac 对等项目',
        members: [
          { agentId: 'mac-pm', agentNodeId: 'local', taskId: 'p2p-proj-mac', sessionId: 'sess-mac-pm', name: 'Mac PM', memberRole: 'pm' },
          { agentId: 'win-dev', agentNodeId: 'node-win', taskId: 'p2p-proj-mac', sessionId: 'sess-win-dev', name: 'Win Dev', memberRole: 'member' },
        ],
      });
      await macService.sendMessage({
        channelId: macProject.channel.id,
        senderType: 'member',
        taskId: 'p2p-proj-mac',
        agentId: 'mac-pm',
        senderName: 'Mac PM',
        content: '检查双机文件附件视角',
        attachments: [
          { nodeId: 'local', path: '/Users/dev/mac-file.ts', name: 'mac-file.ts' },
          { nodeId: 'node-win', path: 'D:\\workbench\\win-file.ts', name: 'win-file.ts' },
        ],
      });

      await waitForCondition(() =>
        winService.readMessages({ channelId: macProject.channel.id, limit: 10 }).messages.length === 1,
      );
      const winReceivedChannel = winService.repository.getChannelById(macProject.channel.id)!;
      assert.equal(winReceivedChannel.projectNodeId, 'node-mac');
      assert.equal(winReceivedChannel.participants.find((p) => p.agentId === 'mac-pm')?.nodeId, 'node-mac');
      assert.equal(winReceivedChannel.participants.find((p) => p.agentId === 'mac-pm')?.key, 'session:node-mac:p2p-proj-mac:sess-mac-pm');
      assert.equal(winReceivedChannel.participants.find((p) => p.agentId === 'win-dev')?.nodeId, 'local');
      assert.equal(winReceivedChannel.participants.find((p) => p.agentId === 'win-dev')?.key, 'session:local:p2p-proj-mac:sess-win-dev');

      const winReceivedMsg = winService.readMessages({ channelId: macProject.channel.id, limit: 10 }).messages[0]!;
      assert.equal(winReceivedMsg.nodeId, 'node-mac');
      assert.equal(winReceivedMsg.attachments?.find((a) => a.name === 'mac-file.ts')?.nodeId, 'node-mac');
      assert.equal(winReceivedMsg.attachments?.find((a) => a.name === 'win-file.ts')?.nodeId, 'local');

      // Pure unit check on `rewriteProjectChannelNodePerspective` for Win -> Mac upstream project channel.
      const upstreamRewrittenCh = rewriteProjectChannelNodePerspective(
        {
          id: 'project:11111111-2222-4333-8444-555555555555',
          kind: 'group',
          title: 'Win 项目 · 项目群',
          projectNodeId: 'local',
          projectId: 'win-proj',
          participants: [
            { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
            { key: 'agent:local:win-1', kind: 'task', nodeId: 'local', agentId: 'win-1', taskId: 'win-proj', label: 'Win 1' },
            { key: 'agent:node-mac:mac-1', kind: 'task', nodeId: 'node-mac', agentId: 'mac-1', taskId: 'win-proj', label: 'Mac 1' },
          ],
          createdAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
        },
        { localAsNodeId: 'node-win', nodeIdAsLocal: 'node-mac', localNodeName: 'Mac-Peer' },
      )!;
      assert.equal(upstreamRewrittenCh.projectNodeId, 'node-win');
      assert.equal(upstreamRewrittenCh.participants.find((p) => p.agentId === 'win-1')?.nodeId, 'node-win');
      assert.equal(upstreamRewrittenCh.participants.find((p) => p.agentId === 'win-1')?.key, 'agent:node-win:win-1');
      assert.equal(upstreamRewrittenCh.participants.find((p) => p.agentId === 'mac-1')?.nodeId, 'local');
      assert.equal(upstreamRewrittenCh.participants.find((p) => p.agentId === 'mac-1')?.key, 'agent:local:mac-1');

      // Pure unit check on `rewriteDmChannelIdNodePerspective` & `rewriteDmChannelNodePerspective` (Mac <-> Win dm:agent:*).
      assert.equal(
        rewriteDmChannelIdNodePerspective('dm:agent:local:mac-pm__agent:node-win:win-dev', {
          localAsNodeId: 'node-mac',
          nodeIdAsLocal: 'node-win',
        }),
        'dm:agent:local:win-dev__agent:node-mac:mac-pm',
      );
      assert.equal(
        rewriteDmChannelIdNodePerspective('dm:agent:node-win:win-dev__user:local', {
          localAsNodeId: 'node-mac',
          nodeIdAsLocal: 'node-win',
        }),
        'dm:agent:local:win-dev__user:local',
      );
      // Hub-namespace guard: when `localAsNodeId` already appears in DM keys, `'local'` is NOT double-rewritten.
      assert.equal(
        rewriteDmChannelIdNodePerspective('dm:agent:local:friday-high__agent:node-win:win-dev', {
          localAsNodeId: 'node-win',
        }),
        'dm:agent:local:friday-high__agent:node-win:win-dev',
      );

      const dmRewritten = rewriteDmChannelNodePerspective(
        {
          id: 'dm:agent:local:mac-pm__agent:node-win:win-dev',
          kind: 'dm',
          title: 'Mac PM ↔ Win Dev',
          participants: [
            { key: 'agent:local:mac-pm', kind: 'task', nodeId: 'local', agentId: 'mac-pm', taskId: 'mac-pm', label: 'Mac PM' },
            { key: 'agent:node-win:win-dev', kind: 'task', nodeId: 'node-win', agentId: 'win-dev', taskId: 'win-dev', label: 'Win Dev' },
          ],
          createdAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
        },
        { localAsNodeId: 'node-mac', nodeIdAsLocal: 'node-win', localNodeName: 'Win-Peer', remoteNodeName: 'Mac-Peer' },
      )!;
      assert.equal(dmRewritten.id, 'dm:agent:local:win-dev__agent:node-mac:mac-pm');
      assert.equal(dmRewritten.participants.find((p) => p.agentId === 'win-dev')?.nodeId, 'local');
      assert.equal(dmRewritten.participants.find((p) => p.agentId === 'win-dev')?.key, 'agent:local:win-dev');
      assert.equal(dmRewritten.participants.find((p) => p.agentId === 'mac-pm')?.nodeId, 'node-mac');
      assert.equal(dmRewritten.participants.find((p) => p.agentId === 'mac-pm')?.key, 'agent:node-mac:mac-pm');

      // Live P2P round-trip of `dm:agent:*` over `/ws/group-sync` between Mac (`node-mac`) and Win (`node-win`).
      const macToWinDm = await macService.sendMessage({
        senderType: 'user',
        toNodeId: 'node-win',
        toAgentId: 'win-dev',
        content: '跨机 dm:agent 双向同步测试 Mac->Win',
      });
      assert.equal(macToWinDm.channelId, 'dm:agent:node-win:win-dev__user:local');

      await waitForCondition(() =>
        winService.readMessages({ channelId: 'dm:agent:local:win-dev__user:local', limit: 10 }).messages.length === 1,
      );
      const winDmChannel = winService.repository.getChannelById('dm:agent:local:win-dev__user:local')!;
      assert.ok(winDmChannel);
      assert.equal(winDmChannel.participants.find((p) => p.agentId === 'win-dev')?.nodeId, 'local');
      assert.equal(winDmChannel.participants.find((p) => p.agentId === 'win-dev')?.key, 'agent:local:win-dev');

      await winService.sendMessage({
        channelId: 'dm:agent:local:win-dev__user:local',
        senderType: 'member',
        taskId: 'win-dev',
        agentId: 'win-dev',
        content: '跨机 dm:agent 双向同步测试 Win->Mac 回复',
      });

      await waitForCondition(() =>
        macService.readMessages({ channelId: 'dm:agent:node-win:win-dev__user:local', limit: 10 }).messages.length === 2,
      );
      const macDmMsgs = macService.readMessages({ channelId: 'dm:agent:node-win:win-dev__user:local', limit: 10 }).messages;
      assert.equal(macDmMsgs[1].content, '跨机 dm:agent 双向同步测试 Win->Mac 回复');
    } finally {
      macSync.stop();
      winSync.stop();
      await winServer.close().catch(() => undefined);
      macStore.db.close();
      winStore.db.close();
    }
  });

  it('broadcasts agent.progression_updated over /ws/group and forwards bidirectionally over /ws/group-sync with nodeId rewritten to peer perspective', async () => {
    const macStore = createMemoryRepo();
    const winStore = createMemoryRepo();
    const macService = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository: macStore.repository,
      getNodeName: () => 'Mac-Hub',
    });
    const winService = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository: winStore.repository,
      getNodeName: () => 'Win-Node',
    });

    const macBrowserFrames: Array<Record<string, unknown>> = [];
    const winBrowserFrames: Array<Record<string, unknown>> = [];
    macService.attachWebSocketClient({
      readyState: 1,
      send: (raw) => macBrowserFrames.push(JSON.parse(raw) as Record<string, unknown>),
    });
    winService.attachWebSocketClient({
      readyState: 1,
      send: (raw) => winBrowserFrames.push(JSON.parse(raw) as Record<string, unknown>),
    });

    const winSync = createGroupChatSyncManager({
      groupChatService: winService,
      getSelfPeerId: () => 'peer-win-exp',
    });
    const winServer = await startNodeSyncServer({
      expectedToken: 'sync-exp-token',
      onSyncSocket: (ws) => winSync.handleSyncConnection(ws),
    });

    const winRemoteNode: StoredRemoteNode = {
      id: 'node-win-stored',
      peerId: 'peer-win-exp',
      name: 'Win-Node',
      url: winServer.baseUrl,
      token: 'sync-exp-token',
      insecureTls: false,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    };

    const macSync = createGroupChatSyncManager({
      groupChatService: macService,
      getSelfPeerId: () => 'peer-mac-exp',
      nodesService: {
        getSelfId: () => 'peer-mac-exp',
        listStoredRemoteNodes: () => [winRemoteNode],
        onNodesChanged: () => () => undefined,
      },
      initialBackoffMs: 50,
      maxBackoffMs: 200,
    });

    try {
      macSync.start();
      await waitForCondition(
        () =>
          macSync.getSyncStatuses()[0]?.state === 'connected'
          && winService.getAssignedNodeIdOnHub() === 'node-win-stored',
      );

      // 1. Win agent levels up to Lv.16 and unlocks evolution -> Win local browser gets nodeId='local',
      //    Mac Hub browser gets nodeId='node-win-stored' (exact remote node ID on Mac) with zero echo back to Win!
      winService.publishAgentProgressionUpdated({
        nodeId: 'local',
        agentId: 'win-squirtle',
        sessionId: 'sess-win-squirtle',
        avatarPokemonId: 7,
        expTokens: 41_000_000,
        exp: 4100,
        level: 16,
        currentLevelExp: 4,
        nextLevelExp: 817,
        levelProgressPct: 0.5,
        isMaxLevel: false,
        everstone: false,
        availableEvolutions: [{ to: 8, minLevel: 16, trigger: 'level-up' }],
        leveledUp: true,
        evolutionUnlocked: true,
      });

      await waitForCondition(() =>
        macBrowserFrames.some(
          (frame) => frame.type === 'agent.progression_updated' && frame.agentId === 'win-squirtle',
        ),
      );

      const winLocalProg = winBrowserFrames.filter(
        (frame) => frame.type === 'agent.progression_updated' && frame.agentId === 'win-squirtle',
      );
      assert.equal(winLocalProg.length, 1);
      assert.equal(winLocalProg[0]?.nodeId, 'local');
      assert.equal(winLocalProg[0]?.level, 16);
      assert.equal(winLocalProg[0]?.leveledUp, true);
      assert.equal(winLocalProg[0]?.evolutionUnlocked, true);

      const macRemoteProg = macBrowserFrames.find(
        (frame) => frame.type === 'agent.progression_updated' && frame.agentId === 'win-squirtle',
      )!;
      assert.equal(macRemoteProg.nodeId, 'node-win-stored');
      assert.equal(macRemoteProg.sessionId, 'sess-win-squirtle');
      assert.equal(macRemoteProg.avatarPokemonId, 7);
      assert.equal(macRemoteProg.level, 16);
      assert.equal(macRemoteProg.leveledUp, true);
      assert.equal(macRemoteProg.evolutionUnlocked, true);
      assert.deepEqual(macRemoteProg.availableEvolutions, [{ to: 8, minLevel: 16, trigger: 'level-up' }]);

      // 2. Mac agent levels up -> Mac local browser gets nodeId='local', Win browser gets nodeId='peer-mac-exp'.
      macService.publishAgentProgressionUpdated({
        nodeId: 'local',
        agentId: 'mac-bulbasaur',
        sessionId: 'sess-mac-bulba',
        avatarPokemonId: 1,
        expTokens: 42_000_000,
        exp: 4200,
        level: 16,
        currentLevelExp: 104,
        nextLevelExp: 817,
        levelProgressPct: 12.7,
        isMaxLevel: false,
        everstone: false,
        availableEvolutions: [{ to: 2, minLevel: 16, trigger: 'level-up' }],
        leveledUp: true,
        evolutionUnlocked: true,
      });

      await waitForCondition(() =>
        winBrowserFrames.some(
          (frame) => frame.type === 'agent.progression_updated' && frame.agentId === 'mac-bulbasaur',
        ),
      );

      const macLocalProg = macBrowserFrames.find(
        (frame) => frame.type === 'agent.progression_updated' && frame.agentId === 'mac-bulbasaur',
      )!;
      assert.equal(macLocalProg.nodeId, 'local');

      const winRemoteProg = winBrowserFrames.find(
        (frame) => frame.type === 'agent.progression_updated' && frame.agentId === 'mac-bulbasaur',
      )!;
      assert.equal(winRemoteProg.nodeId, 'peer-mac-exp');
      assert.equal(winRemoteProg.level, 16);
      assert.equal(winRemoteProg.evolutionUnlocked, true);

      // Verify zero echo loop back to Win for its own `win-squirtle` event
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(
        winBrowserFrames.filter(
          (frame) => frame.type === 'agent.progression_updated' && frame.agentId === 'win-squirtle',
        ).length,
        1,
      );
    } finally {
      macSync.stop();
      winSync.stop();
      await winServer.close().catch(() => undefined);
      macStore.db.close();
      winStore.db.close();
    }
  });

  it('v2.9.0 symmetric /ws/group-sync: bidirectional reconnect replay, downstream cursor & notifications, main-group avatar sync, agent.meta_updated sync, and peer-mesh DM/wakeup parity', async () => {
    const macStore = createMemoryRepo();
    const winStore = createMemoryRepo();
    const macSelfPeerId = 'peer-mac-v290';
    const winSelfPeerId = 'peer-win-v290';

    const macRemoteNode: StoredRemoteNode = {
      id: 'node-win-v290',
      peerId: winSelfPeerId,
      name: 'Win工作机',
      url: 'http://127.0.0.1:1',
      token: 'tok-v290',
      insecureTls: false,
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    };
    const winRemoteNode: StoredRemoteNode = {
      id: 'node-mac-v290',
      peerId: macSelfPeerId,
      name: 'MacBook',
      url: 'http://127.0.0.1:1',
      token: 'tok-v290',
      insecureTls: false,
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    };

    const macStatusChanges: Array<{ nodeId: string; status: 'online' | 'offline' }> = [];
    const winStatusChanges: Array<{ nodeId: string; status: 'online' | 'offline' }> = [];
    const proxiedAvatarCalls: Array<{ nodeId: string; channelId: string; avatar: string | null }> = [];

    const macService = createGroupChatService({
      repository: macStore.repository,
      getNodeName: () => 'MacBook',
      getSelfPeerId: () => macSelfPeerId,
      listRemoteNodes: () => [macRemoteNode],
      getRemoteNodeById: (id) => (id === macRemoteNode.id || id === winSelfPeerId ? macRemoteNode : null),
      proxyRemoteChannelAvatar: async (node, channelId, avatar) => {
        proxiedAvatarCalls.push({ nodeId: node.id, channelId, avatar });
      },
    });
    const winService = createGroupChatService({
      repository: winStore.repository,
      getNodeName: () => 'Win工作机',
      getSelfPeerId: () => winSelfPeerId,
      listRemoteNodes: () => [winRemoteNode],
      getRemoteNodeById: (id) => (id === winRemoteNode.id || id === macSelfPeerId ? winRemoteNode : null),
    });

    const winNotifications: Array<{ messageId: number; content: string }> = [];
    winService.subscribeDesktopNotifications((n) => {
      winNotifications.push({ messageId: n.messageId, content: n.body });
    });

    const macBrowserFrames: Array<Record<string, unknown>> = [];
    const winBrowserFrames: Array<Record<string, unknown>> = [];
    macService.attachWebSocketClient({
      readyState: WebSocket.OPEN,
      send: (raw: string) => macBrowserFrames.push(JSON.parse(raw) as Record<string, unknown>),
    });
    const winWs = {
      readyState: WebSocket.OPEN,
      send: (raw: string) => winBrowserFrames.push(JSON.parse(raw) as Record<string, unknown>),
    };
    winService.attachWebSocketClient(winWs);
    winService.setClientVisibility(winWs, 'hidden');

    const winSync = createGroupChatSyncManager({
      groupChatService: winService,
      getSelfPeerId: () => winSelfPeerId,
      nodesService: {
        getSelfId: () => winSelfPeerId,
        listStoredRemoteNodes: () => [winRemoteNode],
        onNodesChanged: () => () => undefined,
        markNodeStatus: (nodeId, status) => {
          winStatusChanges.push({ nodeId, status });
          return true;
        },
      },
    });
    const winServer = await startNodeSyncServer({
      expectedToken: 'tok-v290',
      onSyncSocket: (ws) => winSync.handleSyncConnection(ws),
    });
    macRemoteNode.url = winServer.baseUrl;

    const macSync = createGroupChatSyncManager({
      groupChatService: macService,
      getSelfPeerId: () => macSelfPeerId,
      initialBackoffMs: 50,
      maxBackoffMs: 200,
      nodesService: {
        getSelfId: () => macSelfPeerId,
        listStoredRemoteNodes: () => [macRemoteNode],
        onNodesChanged: () => () => undefined,
        markNodeStatus: (nodeId, status) => {
          macStatusChanges.push({ nodeId, status });
          return true;
        },
      },
    });

    try {
      // 1. Pre-connection offline message on Mac (initiator) -> must be replayed to Win on `hello_ack` with `isReplay: true` (no notification storm!).
      const missedOnMac = await macService.sendMessage({
        channelId: 'group',
        senderType: 'member',
        agentId: 'mac-eng',
        senderName: 'Mac 工程',
        content: '离线期间 Mac 发的补传消息',
        needsUserAttention: true,
      });

      winSync.start();
      macSync.start();

      await waitForCondition(() => macSync.getSyncStatuses()[0]?.state === 'connected');
      await waitForCondition(() =>
        winService.readMessages({ channelId: 'group', limit: 20 }).messages.some(
          (m) => m.msgUid === missedOnMac.message.msgUid,
        ),
      );
      // Replay MUST NOT trigger desktop notifications, and Win advances its downstream `sync:` cursor!
      assert.equal(winNotifications.length, 0);
      assert.ok(winService.repository.getCursor(buildNodeSyncCursorId('node-mac-v290')).lastMessageId >= missedOnMac.message.id);
      assert.equal(macStatusChanges.at(-1)?.status, 'online');
      assert.equal(winStatusChanges.at(-1)?.status, 'online');

      // 2. Real-time downstream message from Mac -> Win MUST trigger Win desktop notification symmetrically!
      const liveFromMac = await macService.sendMessage({
        channelId: 'group',
        senderType: 'member',
        agentId: 'mac-eng',
        senderName: 'Mac 工程',
        content: '实时提醒 Win 用户',
        needsUserAttention: true,
      });
      await waitForCondition(() => winNotifications.length === 1);
      assert.ok(winNotifications[0]?.content.includes('实时提醒 Win 用户'));
      assert.ok(winService.repository.getCursor(buildNodeSyncCursorId('node-mac-v290')).lastMessageId >= liveFromMac.message.id);

      // 3. Mutual cross-node DMs converge onto ONE canonical local-perspective channel on each machine (zero DM split!).
      const macDm = await macService.sendMessage({
        senderType: 'member',
        agentId: 'mac-eng',
        senderName: 'Mac 工程',
        toNodeId: 'node-win-v290',
        toAgentId: 'win-eng',
        content: 'Mac 发起私聊',
      });
      assert.equal(macDm.channelId, 'dm:agent:local:mac-eng__agent:node-win-v290:win-eng');
      await waitForCondition(() =>
        winService.readMessages({ channelId: 'dm:agent:local:win-eng__agent:node-mac-v290:mac-eng', limit: 10 }).messages.length === 1,
      );
      // Win initiates back via `toNodeId: macSelfPeerId` (not passing `channelId`): MUST hit the exact same DM channel!
      const winDmReply = await winService.sendMessage({
        senderType: 'member',
        agentId: 'win-eng',
        senderName: 'Win 工程',
        toNodeId: macSelfPeerId,
        toAgentId: 'mac-eng',
        content: 'Win 反向点名私聊',
      });
      assert.equal(winDmReply.channelId, 'dm:agent:local:win-eng__agent:node-mac-v290:mac-eng');
      await waitForCondition(() =>
        macService.readMessages({ channelId: macDm.channelId, limit: 10 }).messages.length === 2,
      );
      assert.equal(
        winService.listChannels().channels.filter((c) => c.kind === 'dm').length,
        1,
      );
      assert.equal(
        macService.listChannels().channels.filter((c) => c.kind === 'dm').length,
        1,
      );

      // 4. Main-group (`group`) avatar update syncs across `/ws/group-sync`.
      await macService.updateProjectChannelAvatar('group', 'ball:master');
      await waitForCondition(() => winService.repository.getChannelById('group')?.avatar === 'ball:master');

      // 5. Remote-owned project avatar update proxies back to owning node (`macRemoteNode`).
      const remoteProj = macService.repository.upsertChannel({
        id: 'project:11111111-1111-4111-8111-111111111111',
        kind: 'group',
        title: 'Win 视觉项目 · 项目群',
        projectNodeId: 'node-win-v290',
        projectId: 'win-vision',
        participants: [{ key: 'user:local', kind: 'user', nodeId: 'local', label: '老板' }],
      }).channel;
      await macService.updateProjectChannelAvatar(remoteProj.id, 'stone:fire');
      assert.deepEqual(proxiedAvatarCalls, [
        { nodeId: 'node-win-v290', channelId: remoteProj.id, avatar: 'stone:fire' },
      ]);

      // 6. Remote agent metadata update (`agent.meta_updated`: evolve/rename/archive) syncs across peers
      //    and pushes `agents_updated` over `/ws/group`.
      winService.publishAgentMetaUpdated(
        {
          nodeId: 'local',
          agentId: 'win-eng',
          name: 'Win 喷火龙',
          avatarPokemonId: 6,
          status: 'active',
        },
        { origin: 'local' },
      );
      await waitForCondition(() =>
        macBrowserFrames.some((f) => f.type === 'agents_updated' && f.agentId === 'win-eng'),
      );
      const dmAfterRename = macService.listChannels().channels.find((c) => c.id === macDm.channelId);
      const winParticipant = dmAfterRename?.participants.find((p) => p.agentId === 'win-eng');
      assert.equal(winParticipant?.avatarPokemonId, 6);
      assert.equal(winParticipant?.label, 'Win 喷火龙');

      // 7. 3-node self-aliases (`Set<string>`): adding peer C alias never clobbers peer B alias!
      macService.setAssignedNodeIdOnHub('mac-on-win');
      macService.setAssignedNodeIdOnHub('mac-on-linux');
      assert.equal(macService.isSelfNodeId('mac-on-win'), true);
      assert.equal(macService.isSelfNodeId('mac-on-linux'), true);
      assert.equal(macService.isSelfNodeId(macSelfPeerId), true);
      assert.equal(macService.isSelfNodeId('node-other-stranger'), false);

      // 8. `broadcastNodesUpdated` pushes `{ type: 'nodes_updated', nodeId, status }` to `/ws/group` clients.
      macService.broadcastNodesUpdated({ nodeId: 'node-win-v290', status: 'offline' });
      assert.ok(
        macBrowserFrames.some(
          (f) => f.type === 'nodes_updated' && f.nodeId === 'node-win-v290' && f.status === 'offline',
        ),
      );

      // 9. `wakeup-routing.ts` peer-mesh `downstream` with `mentionsNormalizedToLocal: true` resolves sender from `message.nodeId`.
      const dmChannelForWake = {
        id: 'dm:agent:local:win-eng__agent:node-mac-v290:mac-eng',
        kind: 'dm' as const,
        title: 'Win 工程 ↔ Mac 工程',
        participants: [
          {
            key: 'agent:local:win-eng',
            kind: 'task' as const,
            nodeId: 'local',
            taskId: 'win-eng',
            agentId: 'win-eng',
            label: 'Win 工程',
          },
          {
            key: 'agent:node-mac-v290:mac-eng',
            kind: 'task' as const,
            nodeId: 'node-mac-v290',
            taskId: 'mac-eng',
            agentId: 'mac-eng',
            label: 'Mac 工程',
          },
        ],
        createdAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:00:00.000Z',
      };
      const wakeTargets = resolveDmWakeTargets({
        message: {
          id: 99,
          msgUid: 'msg-dm-mesh-1',
          channelId: dmChannelForWake.id,
          senderType: 'member',
          senderName: 'Mac 工程',
          nodeId: 'node-mac-v290',
          nodeName: 'MacBook',
          taskId: 'mac-eng',
          taskTitle: 'Mac 工程',
          agentId: 'mac-eng',
          sessionId: null,
          provider: 'agy',
          kind: 'chat',
          background: null,
          conclusion: null,
          content: 'ping from mac peer',
          artifacts: [],
          attachments: [],
          mentions: ['agent:local:win-eng'],
          needsUserAttention: false,
          createdAt: '2026-12-08T00:00:00.000Z',
        },
        channel: dmChannelForWake,
        origin: 'downstream',
        assignedNodeIdOnHub: null,
        targetNodeId: 'local',
        mentionsNormalizedToLocal: true,
      });
      assert.equal(wakeTargets.length, 1);
      assert.equal(wakeTargets[0]?.agentId, 'win-eng');
    } finally {
      macSync.stop();
      winSync.stop();
      await winServer.close().catch(() => undefined);
      macStore.db.close();
      winStore.db.close();
    }
  });

  it('v2.9.0 remote-avatar-cache dual-key (id/peerId), no 15s offline null lock, invalidateNode, and GET /api/group/artifact-image?nodeId=<selfPeerId>', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v290-avatar-art-'));
    const store = createMemoryRepo();
    const selfPeerId = 'peer-mac-art-self';
    const remotePeerId = 'peer-win-art-remote';
    const remoteNode: StoredRemoteNode = {
      id: 'node-win-art',
      peerId: remotePeerId,
      name: 'Win Art',
      url: 'http://127.0.0.1:1',
      token: 'tok',
      insecureTls: false,
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    };

    let remoteOnline = false;
    let fetchCalls = 0;
    let currentAvatar = 25;

    const service = createGroupChatService({
      repository: store.repository,
      workbenchRoot: tmpRoot,
      getSelfPeerId: () => selfPeerId,
      listRemoteNodes: () => [remoteNode],
      getRemoteNodeById: (id) => (id === remoteNode.id || id === remotePeerId ? remoteNode : null),
      remoteAvatarCacheTtlMs: 60_000,
      fetchRemoteNodeAgents: async () => {
        fetchCalls += 1;
        if (!remoteOnline) return null;
        return [{ id: 'win-artist', name: 'Win 画师', avatarPokemonId: currentAvatar }];
      },
    });

    const app = express();
    app.use('/api/group', createGroupChatRouter(service, {
      workbenchRoot: tmpRoot,
      getRemoteNodeById: (id) => (id === remoteNode.id || id === remotePeerId ? remoteNode : null),
    }));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;

    try {
      // 1. Offline initial fetch returns null -> must NOT lock empty cache for 60s!
      await service.refreshRemoteAgentAvatars();
      assert.equal(fetchCalls, 1);

      // Node comes online immediately -> next refresh fetches without waiting for 60s TTL!
      remoteOnline = true;
      await service.refreshRemoteAgentAvatars();
      assert.equal(fetchCalls, 2);

      // Dual-key lookup: both `node.id` and `node.peerId` resolve the cached avatar!
      const dmByPeerId = await service.ensureDmChannel({
        toNodeId: remotePeerId,
        toAgentId: 'win-artist',
      });
      assert.equal(
        dmByPeerId.channel.participants.find((p) => p.agentId === 'win-artist')?.avatarPokemonId,
        25,
      );

      // invalidateRemoteAvatarNode forces immediate re-fetch on next refresh!
      currentAvatar = 26;
      service.invalidateRemoteAvatarNode(remotePeerId);
      await service.refreshRemoteAgentAvatars();
      assert.equal(fetchCalls, 3);
      const refreshedCh = service.listChannels().channels.find((c) => c.id === dmByPeerId.channel.id);
      assert.equal(
        refreshedCh?.participants.find((p) => p.agentId === 'win-artist')?.avatarPokemonId,
        26,
      );

      // 2. GET /api/group/artifact-image?nodeId=<selfPeerId> serves local PNG instead of 404!
      const samplePngPath = path.join(tmpRoot, 'sample.png');
      fs.writeFileSync(samplePngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const dispatchToken = getOrCreateLocalDispatchToken();
      const res = await fetch(
        `http://127.0.0.1:${port}/api/group/artifact-image?nodeId=${encodeURIComponent(selfPeerId)}&path=${encodeURIComponent(samplePngPath)}`,
        {
          headers: {
            'X-Dispatch-Token': dispatchToken,
          },
        },
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/png');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
