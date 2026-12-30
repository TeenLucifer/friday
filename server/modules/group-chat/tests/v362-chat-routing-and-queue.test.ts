import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import type {
  DeleteGroupPendingQueueItemResponse,
  GroupPendingQueueListResponse,
  SteerGroupPendingQueueItemResponse,
  UpdateGroupChannelSettingsResponse,
  UpdateGroupPendingQueueItemResponse,
} from '@shared/group-chat-wave3-contract.js';
import { buildCanonicalAgentKey, USER_GLOBAL_ID } from '@shared/sync-contract.js';
import {
  generateToken,
  getOrCreateLocalDispatchToken,
  mintMcpActorToken,
} from '@/modules/auth/index.js';
import {
  APP_CONFIG_TABLE_SCHEMA_SQL,
  createGroupChatRepository,
  createWorkbenchAgentsRepository,
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  SYNC_V3_TABLES_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import { createGroupChatCoordinator } from '@/modules/group-chat/group-chat.coordinator.js';
import { createGroupChatMcpRouter } from '@/modules/group-chat/group-chat.mcp.js';
import { createGroupChatRouter } from '@/modules/group-chat/group-chat.routes.js';
import {
  createGroupChatService,
  MAIN_GROUP_CHANNEL_ID,
} from '@/modules/group-chat/group-chat.service.js';
import {
  resolveDmWakeTargets,
  resolveMainGroupDefaultWakeTargets,
  resolveProjectGroupWakeTargets,
  shouldWakeGroupOwner,
} from '@/modules/group-chat/wakeup-routing.js';
import { createSyncBlobStore, createSyncRepository, createSyncService } from '@/modules/sync/index.js';
import type {
  DispatchManagedPtyInput,
  DispatchManagedPtyResult,
  ManagedPtyStatusSnapshot,
} from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';

function createNodeStore(peerId: string, assetsDir: string) {
  const db = new Database(':memory:');
  db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
  db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
  db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
  db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
  db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
  db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
  db.exec(SYNC_V3_TABLES_SCHEMA_SQL);

  const syncRepo = createSyncRepository(() => db);
  const blobStore = createSyncBlobStore({ blobsDir: assetsDir, repository: syncRepo });
  const syncService = createSyncService({
    repository: syncRepo,
    blobStore,
    getSelfPeerId: () => peerId,
  });

  return {
    db,
    peerId,
    syncRepo,
    syncService,
    groupRepo: createGroupChatRepository(() => db),
    agentsRepo: createWorkbenchAgentsRepository(() => db),
  };
}

function createMockWsClient() {
  const sentFrames: Array<Record<string, unknown>> = [];
  const ws = {
    readyState: 1,
    send(data: string) {
      sentFrames.push(JSON.parse(data) as Record<string, unknown>);
    },
    on() {
      return ws;
    },
  };
  return { ws, sentFrames };
}

async function startHttpServer(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function mountErrorHandler(app: express.Express) {
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({ ok: false, code: err.code, error: err.message });
      return;
    }
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  });
}

describe('v3.6.2 Wave 3: defaultResponder, deliveryMode status-silence, and channel pending-queue API', () => {
  it('migrates legacy tables idempotently, routes defaultResponder across project/main groups, validates settings API, and syncs across nodes', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-v362-routing-'));
    const peerA = 'node-mac-v362-a';
    const peerB = 'node-win-v362-b';
    const storeA = createNodeStore(peerA, path.join(tmpDir, 'assets-a'));
    const storeB = createNodeStore(peerB, path.join(tmpDir, 'assets-b'));

    try {
      // 1. Verify backward-compatible migration on a legacy DB missing `default_responder` & `delivery_mode`.
      const legacyDb = new Database(':memory:');
      legacyDb.exec(`
        CREATE TABLE group_channels (
          id TEXT PRIMARY KEY NOT NULL,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          participants_json TEXT NOT NULL DEFAULT '[]',
          rev INTEGER NOT NULL DEFAULT 1,
          deleted_at TEXT,
          hidden INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE group_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          msg_uid TEXT NOT NULL UNIQUE,
          sort_key TEXT NOT NULL DEFAULT '',
          channel_id TEXT NOT NULL DEFAULT 'group',
          sender_type TEXT NOT NULL,
          sender_name TEXT NOT NULL,
          node_id TEXT NOT NULL DEFAULT '',
          node_name TEXT NOT NULL DEFAULT '',
          task_id TEXT,
          task_title TEXT,
          agent_id TEXT,
          session_id TEXT,
          provider TEXT,
          avatar_pokemon_id INTEGER,
          kind TEXT NOT NULL,
          background TEXT,
          conclusion TEXT,
          content TEXT NOT NULL DEFAULT '',
          artifacts_json TEXT NOT NULL DEFAULT '[]',
          attachments_json TEXT NOT NULL DEFAULT '[]',
          mentions_json TEXT NOT NULL DEFAULT '[]',
          needs_user_attention INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE replicated_tasks (
          owner_peer_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          status TEXT NOT NULL,
          deleted_at TEXT
        );
        INSERT INTO group_channels (id, kind, title, participants_json) VALUES ('group', 'group', '总工作群', '[]');
      `);
      const legacyRepo = createGroupChatRepository(() => legacyDb);
      const legacyMain = legacyRepo.getChannelById('group');
      assert.equal(legacyMain?.defaultResponder, null);
      const insertedLegacy = legacyRepo.insertMessage({
        channelId: 'group',
        senderType: 'user',
        senderName: '老板',
        nodeId: peerA,
        kind: 'chat',
        content: 'legacy action default',
      });
      assert.equal(insertedLegacy.message.deliveryMode, 'action');
      legacyDb.close();

      // 2. Seed agents on Node A.
      for (const agent of [
        { id: 'friday-coord', name: '阿尔宙斯', isCoordinator: true, sessionId: 'sess-coord', status: 'active' as const },
        { id: 'pm-1', name: '代欧奇希斯', isCoordinator: false, sessionId: 'sess-pm1', status: 'active' as const },
        { id: 'eng-1', name: '工程 1 号', isCoordinator: false, sessionId: 'sess-eng1', status: 'active' as const },
        { id: 'eng-2', name: '工程 2 号', isCoordinator: false, sessionId: 'sess-eng2', status: 'active' as const },
        { id: 'retired-1', name: '退役员工', isCoordinator: false, sessionId: 'sess-ret1', status: 'archived' as const },
      ]) {
        const wsDir = path.join(tmpDir, 'agents', agent.id);
        await fs.mkdir(wsDir, { recursive: true });
        storeA.agentsRepo.createAgent({
          ...agent,
          nodeId: peerA,
          provider: 'agy',
          workspaceDir: wsDir,
        });
      }

      const serviceA = createGroupChatService({
        repository: storeA.groupRepo,
        agentsRepository: storeA.agentsRepo,
        syncService: storeA.syncService,
        workbenchRoot: tmpDir,
        homeDir: tmpDir,
        assetsDir: path.join(tmpDir, 'assets-a'),
        getNodeId: () => peerA,
        getNodeName: () => 'Mac-A',
        isPeerOnline: () => true,
      });

      const serviceB = createGroupChatService({
        repository: storeB.groupRepo,
        agentsRepository: storeB.agentsRepo,
        syncService: storeB.syncService,
        workbenchRoot: tmpDir,
        homeDir: tmpDir,
        assetsDir: path.join(tmpDir, 'assets-b'),
        getNodeId: () => peerB,
        getNodeName: () => 'Win-B',
        isPeerOnline: () => true,
      });

      const { channel: projCh } = serviceA.ensureProjectGroupChannel({
        projectId: 'proj-routing',
        projectNodeId: peerA,
        projectTitle: '路由测试项目',
        members: [
          { agentNodeId: peerA, agentId: 'pm-1', name: '代欧奇希斯', memberRole: 'pm' },
          { agentNodeId: peerA, agentId: 'eng-1', name: '工程 1 号', memberRole: 'member' },
          { agentNodeId: peerA, agentId: 'eng-2', name: '工程 2 号', memberRole: 'member' },
        ],
        announceOnCreate: false,
      });

      const { channel: archivedProjCh } = serviceA.ensureProjectGroupChannel({
        projectId: 'proj-archived',
        projectNodeId: peerA,
        projectTitle: '已归档项目',
        projectStatus: 'archived',
        members: [{ agentNodeId: peerA, agentId: 'pm-1', name: '代欧奇希斯', memberRole: 'pm' }],
        announceOnCreate: false,
      });

      const dmRes = await serviceA.ensureDmChannel({
        toAgentId: 'eng-1',
        toNodeId: peerA,
        callerActorKey: USER_GLOBAL_ID,
      });

      // 3. Verify pure wakeup routing for project group policies.
      const allAgents = storeA.agentsRepo.listAgents({ includeArchived: true });
      const baseProjChannel = storeA.groupRepo.getChannelById(projCh.id)!;
      const unmentionedBossMsg = {
        msgUid: 'm-unmentioned',
        sortKey: '0001',
        channelId: projCh.id,
        senderType: 'user' as const,
        senderName: '老板',
        nodeId: peerA,
        nodeName: 'Mac-A',
        taskId: null,
        taskTitle: null,
        agentId: null,
        sessionId: null,
        provider: null,
        kind: 'chat' as const,
        background: null,
        conclusion: null,
        content: '大家进展如何？',
        artifacts: [],
        attachments: [],
        mentions: [],
        needsUserAttention: false,
        deliveryMode: 'action' as const,
        createdAt: new Date().toISOString(),
      };

      // Default (`null`) & `'pm'` -> wakes PM only.
      assert.deepEqual(
        resolveProjectGroupWakeTargets(unmentionedBossMsg, { ...baseProjChannel, defaultResponder: null }, { selfPeerId: peerA, localAgents: allAgents }).map((t) => t.agentId),
        ['pm-1'],
      );
      assert.deepEqual(
        resolveProjectGroupWakeTargets(unmentionedBossMsg, { ...baseProjChannel, defaultResponder: 'pm' }, { selfPeerId: peerA, localAgents: allAgents }).map((t) => t.agentId),
        ['pm-1'],
      );
      // `'mentions_only'` -> wakes nobody on unmentioned; still wakes explicit @eng-1.
      assert.deepEqual(
        resolveProjectGroupWakeTargets(unmentionedBossMsg, { ...baseProjChannel, defaultResponder: 'mentions_only' }, { selfPeerId: peerA, localAgents: allAgents }),
        [],
      );
      assert.deepEqual(
        resolveProjectGroupWakeTargets(
          { ...unmentionedBossMsg, mentions: [buildCanonicalAgentKey(peerA, 'eng-1')] },
          { ...baseProjChannel, defaultResponder: 'mentions_only' },
          { selfPeerId: peerA, localAgents: allAgents },
        ).map((t) => t.agentId),
        ['eng-1'],
      );
      // `'all'` -> wakes all non-self local participants.
      assert.deepEqual(
        resolveProjectGroupWakeTargets(unmentionedBossMsg, { ...baseProjChannel, defaultResponder: 'all' }, { selfPeerId: peerA, localAgents: allAgents }).map((t) => t.agentId).sort(),
        ['eng-1', 'eng-2', 'pm-1'],
      );
      // `'agent:<peerA>:eng-2'` -> wakes only eng-2 (and never self-wakes when eng-2 posts).
      assert.deepEqual(
        resolveProjectGroupWakeTargets(
          unmentionedBossMsg,
          { ...baseProjChannel, defaultResponder: `agent:${peerA}:eng-2` },
          { selfPeerId: peerA, localAgents: allAgents },
        ).map((t) => t.agentId),
        ['eng-2'],
      );
      assert.deepEqual(
        resolveProjectGroupWakeTargets(
          { ...unmentionedBossMsg, senderType: 'member', agentId: 'eng-2', taskId: 'eng-2', sessionId: 'sess-eng2' },
          { ...baseProjChannel, defaultResponder: `agent:${peerA}:eng-2` },
          { selfPeerId: peerA, localAgents: allAgents },
        ),
        [],
      );

      // 4. Verify Main Group defaultResponder policies (`null`/`mentions_only` silent; `pm`/`all`/`agent:...` route).
      const mainMsg = { ...unmentionedBossMsg, channelId: MAIN_GROUP_CHANNEL_ID };
      const mainChannel = storeA.groupRepo.getChannelById(MAIN_GROUP_CHANNEL_ID)!;
      assert.deepEqual(
        resolveMainGroupDefaultWakeTargets(mainMsg, { ...mainChannel, defaultResponder: null }, { selfPeerId: peerA, localAgents: allAgents }),
        { ownerTargets: [], memberTargets: [] },
      );
      assert.deepEqual(
        resolveMainGroupDefaultWakeTargets(mainMsg, { ...mainChannel, defaultResponder: 'mentions_only' }, { selfPeerId: peerA, localAgents: allAgents }),
        { ownerTargets: [], memberTargets: [] },
      );
      assert.deepEqual(
        resolveMainGroupDefaultWakeTargets(mainMsg, { ...mainChannel, defaultResponder: 'pm' }, { selfPeerId: peerA, localAgents: allAgents }).ownerTargets.map((t) => t.agentId),
        ['friday-coord'],
      );
      const mainAllRes = resolveMainGroupDefaultWakeTargets(mainMsg, { ...mainChannel, defaultResponder: 'all' }, { selfPeerId: peerA, localAgents: allAgents });
      assert.deepEqual(mainAllRes.ownerTargets.map((t) => t.agentId), ['friday-coord']);
      assert.deepEqual(mainAllRes.memberTargets.map((t) => t.agentId).sort(), ['eng-1', 'eng-2', 'pm-1']);
      assert.deepEqual(
        resolveMainGroupDefaultWakeTargets(mainMsg, { ...mainChannel, defaultResponder: `agent:${peerA}:eng-1` }, { selfPeerId: peerA, localAgents: allAgents }).memberTargets.map((t) => t.agentId),
        ['eng-1'],
      );

      // 5. Exercise HTTP `PATCH /api/group/channels/:channelId/settings` + validation + cross-node sync.
      const app = express();
      app.use('/api/group', createGroupChatRouter(serviceA, { workbenchRoot: tmpDir, homeDir: tmpDir, syncService: storeA.syncService }));
      mountErrorHandler(app);
      const httpServer = await startHttpServer(app);
      const userJwt = generateToken({ id: 1, username: 'boss' });
      const authHeaders = {
        Authorization: `Bearer ${userJwt}`,
        'Content-Type': 'application/json',
      };

      try {
        // Set project group defaultResponder to `mentions_only`.
        const setRes = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(projCh.id)}/settings`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ defaultResponder: 'mentions_only' }),
        });
        assert.equal(setRes.status, 200);
        const setBody = (await setRes.json()) as UpdateGroupChannelSettingsResponse<{ id: string; defaultResponder?: string | null }>;
        assert.equal(setBody.ok, true);
        assert.equal(setBody.channelId, projCh.id);
        assert.equal(setBody.defaultResponder, 'mentions_only');
        assert.equal(setBody.channel.defaultResponder, 'mentions_only');

        // Replicate all ops from Node A -> Node B and verify Node B persisted `defaultResponder`.
        const opsFromA = storeA.syncRepo.getOpsMissingForPeer([], { limit: 100 });
        storeB.syncService.applySyncOps(opsFromA, { isReplay: false });
        assert.equal(storeB.groupRepo.getChannelById(projCh.id)?.defaultResponder, 'mentions_only');

        // Ordinary channel metadata update (avatar) must preserve `defaultResponder`.
        await serviceA.updateProjectChannelAvatar(projCh.id, 'pokemon:25');
        assert.equal(storeA.groupRepo.getChannelById(projCh.id)?.defaultResponder, 'mentions_only');

        // Reset back to `null` and verify cross-node sync clears it on Node B too.
        const resetRes = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(projCh.id)}/settings`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ defaultResponder: null }),
        });
        assert.equal(resetRes.status, 200);
        assert.equal(storeA.groupRepo.getChannelById(projCh.id)?.defaultResponder, null);
        const resetOps = storeA.syncRepo.getOpsMissingForPeer(storeB.syncRepo.getWatermarks(), { limit: 100 });
        storeB.syncService.applySyncOps(resetOps, { isReplay: false });
        assert.equal(storeB.groupRepo.getChannelById(projCh.id)?.defaultResponder, null);

        // Validation rejections: invalid policy, non-member agent, archived agent, DM channel, archived project.
        const badPolicy = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(projCh.id)}/settings`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ defaultResponder: 'nobody' }),
        });
        assert.equal(badPolicy.status, 400);

        const nonMember = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(projCh.id)}/settings`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ defaultResponder: `agent:${peerA}:friday-coord` }),
        });
        assert.equal(nonMember.status, 400);

        const archivedAgentMain = await fetch(`${httpServer.baseUrl}/api/group/channels/group/settings`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ defaultResponder: `agent:${peerA}:retired-1` }),
        });
        assert.equal(archivedAgentMain.status, 400);

        const dmSettings = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(dmRes.channel.id)}/settings`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ defaultResponder: 'pm' }),
        });
        assert.equal(dmSettings.status, 400);

        const archivedProjSettings = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(archivedProjCh.id)}/settings`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ defaultResponder: 'all' }),
        });
        assert.equal(archivedProjSettings.status, 403);
      } finally {
        await httpServer.close();
      }
      assert.ok(serviceB);
    } finally {
      storeA.db.close();
      storeB.db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces deliveryMode="status" silence across MCP, REST, coordinator polling, and cross-node sync while broadcasting normally', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-v362-status-'));
    const peerA = 'node-mac-status-a';
    const peerB = 'node-win-status-b';
    const storeA = createNodeStore(peerA, path.join(tmpDir, 'assets-a'));
    const storeB = createNodeStore(peerB, path.join(tmpDir, 'assets-b'));

    try {
      const wsDirA = path.join(tmpDir, 'agents', 'eng-a');
      const wsDirB = path.join(tmpDir, 'agents', 'eng-b');
      await fs.mkdir(wsDirA, { recursive: true });
      await fs.mkdir(wsDirB, { recursive: true });

      storeA.agentsRepo.createAgent({
        id: 'eng-a',
        nodeId: peerA,
        name: '工程 A',
        provider: 'agy',
        sessionId: 'sess-eng-a',
        workspaceDir: wsDirA,
        status: 'active',
      });
      storeA.agentsRepo.createAgent({
        id: 'pm-a',
        nodeId: peerA,
        name: 'PM A',
        provider: 'agy',
        sessionId: 'sess-pm-a',
        workspaceDir: wsDirA,
        status: 'active',
      });
      storeB.agentsRepo.createAgent({
        id: 'eng-b',
        nodeId: peerB,
        name: '工程 B',
        provider: 'agy',
        sessionId: 'sess-eng-b',
        workspaceDir: wsDirB,
        status: 'active',
      });

      const serviceA = createGroupChatService({
        repository: storeA.groupRepo,
        agentsRepository: storeA.agentsRepo,
        syncService: storeA.syncService,
        workbenchRoot: tmpDir,
        homeDir: tmpDir,
        assetsDir: path.join(tmpDir, 'assets-a'),
        getNodeId: () => peerA,
        getNodeName: () => 'Mac-A',
        isPeerOnline: () => true,
      });
      const serviceB = createGroupChatService({
        repository: storeB.groupRepo,
        agentsRepository: storeB.agentsRepo,
        syncService: storeB.syncService,
        workbenchRoot: tmpDir,
        homeDir: tmpDir,
        assetsDir: path.join(tmpDir, 'assets-b'),
        getNodeId: () => peerB,
        getNodeName: () => 'Win-B',
        isPeerOnline: () => true,
      });

      const dispatchesA: DispatchManagedPtyInput[] = [];
      const dispatchesB: DispatchManagedPtyInput[] = [];

      const coordA = createGroupChatCoordinator({
        workbenchRoot: tmpDir,
        groupChatService: serviceA,
        syncService: storeA.syncService,
        agentsRepository: storeA.agentsRepo,
        tasksService: { readTask: async () => null },
        dispatchPty: (input): DispatchManagedPtyResult => {
          dispatchesA.push(input);
          return { status: 'reused', ptyKey: `pty-${input.taskId}`, provider: input.provider, sessionId: input.sessionId ?? null, cwd: input.cwd, pendingInjection: false };
        },
        listTaskPtySnapshots: () => [],
        listAllPtySnapshots: () => [],
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
        deliveryConfirmDelayMs: 0,
      });
      const coordB = createGroupChatCoordinator({
        workbenchRoot: tmpDir,
        groupChatService: serviceB,
        syncService: storeB.syncService,
        agentsRepository: storeB.agentsRepo,
        tasksService: { readTask: async () => null },
        dispatchPty: (input): DispatchManagedPtyResult => {
          dispatchesB.push(input);
          return { status: 'reused', ptyKey: `pty-${input.taskId}`, provider: input.provider, sessionId: input.sessionId ?? null, cwd: input.cwd, pendingInjection: false };
        },
        listTaskPtySnapshots: () => [],
        listAllPtySnapshots: () => [],
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
        deliveryConfirmDelayMs: 0,
      });
      coordA.start();
      coordB.start();

      try {
        const { channel: projCh } = serviceA.ensureProjectGroupChannel({
          projectId: 'proj-status',
          projectNodeId: peerA,
          projectTitle: '静默同步项目',
          members: [
            { agentNodeId: peerA, agentId: 'pm-a', name: 'PM A', memberRole: 'pm' },
            { agentNodeId: peerA, agentId: 'eng-a', name: '工程 A', memberRole: 'member' },
            { agentNodeId: peerB, agentId: 'eng-b', name: '工程 B', memberRole: 'member' },
          ],
          announceOnCreate: false,
        });

        const wsA = createMockWsClient();
        const wsB = createMockWsClient();
        serviceA.handleWebSocketConnection(wsA.ws);
        serviceB.handleWebSocketConnection(wsB.ws);

        const app = express();
        app.use('/api/group', createGroupChatRouter(serviceA, { workbenchRoot: tmpDir, homeDir: tmpDir, syncService: storeA.syncService }));
        app.use('/mcp/group', createGroupChatMcpRouter(serviceA));
        mountErrorHandler(app);
        const httpServer = await startHttpServer(app);
        const dispatchToken = getOrCreateLocalDispatchToken();
        const pmActorToken = mintMcpActorToken(
          { peerId: peerA, agentId: 'pm-a', isCoordinator: false },
          dispatchToken,
        );
        const userJwt = generateToken({ id: 1, username: 'boss' });

        try {
          // 1. Send `deliveryMode: 'status'` via MCP `send_group_message` with explicit `@eng-a` & `@eng-b` mentions!
          const mcpRes = await fetch(`${httpServer.baseUrl}/mcp/group`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
              'X-Dispatch-Token': dispatchToken,
              'X-Friday-Actor-Token': pmActorToken,
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: {
                name: 'send_group_message',
                arguments: {
                  channelId: projCh.id,
                  content: '阶段进度纯同步：单测已跑过 80%',
                  mentions: [buildCanonicalAgentKey(peerA, 'eng-a'), buildCanonicalAgentKey(peerB, 'eng-b')],
                  deliveryMode: 'status',
                },
              },
            }),
          });
          assert.equal(mcpRes.status, 200);
          const mcpRpc = (await mcpRes.json()) as { result?: { content?: Array<{ text?: string }>; isError?: boolean } };
          assert.notEqual(mcpRpc.result?.isError, true);
          const mcpPayload = JSON.parse(mcpRpc.result?.content?.[0]?.text ?? '{}') as {
            ok: boolean;
            message: { msgUid: string; deliveryMode?: string };
          };
          assert.equal(mcpPayload.ok, true);
          assert.equal(mcpPayload.message.deliveryMode, 'status');

          // Verify broadcast carried `deliveryMode: 'status'` and ZERO local wakeups fired.
          const msgFrameA = wsA.sentFrames.find(
            (f) => f.type === 'group_chat.message' && (f.message as { msgUid?: string })?.msgUid === mcpPayload.message.msgUid,
          );
          assert.equal((msgFrameA?.message as { deliveryMode?: string })?.deliveryMode, 'status');
          assert.equal(dispatchesA.length, 0, 'deliveryMode="status" MUST NEVER wake local agents');

          // Replicate ops live to Node B -> verify `deliveryMode: 'status'` persisted, broadcast, and ZERO wakeups on Node B!
          const liveOps = storeA.syncRepo.getOpsMissingForPeer([], { limit: 100 });
          storeB.syncService.applySyncOps(liveOps, { isReplay: false });
          const syncedMsgB = storeB.groupRepo.getMessageByUid(mcpPayload.message.msgUid);
          assert.equal(syncedMsgB?.deliveryMode, 'status');
          const msgFrameB = wsB.sentFrames.find(
            (f) => f.type === 'group_chat.message' && (f.message as { msgUid?: string })?.msgUid === mcpPayload.message.msgUid,
          );
          assert.equal((msgFrameB?.message as { deliveryMode?: string })?.deliveryMode, 'status');
          assert.equal(dispatchesB.length, 0, 'synced deliveryMode="status" MUST NEVER wake remote agents');

          // 2. REST `POST /api/group/messages` with `deliveryMode: 'status'` on DM & invalid value rejection.
          const dm = await serviceA.ensureDmChannel({ toAgentId: 'eng-a', toNodeId: peerA, callerActorKey: USER_GLOBAL_ID });
          const restStatusRes = await fetch(`${httpServer.baseUrl}/api/group/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${userJwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              channelId: dm.channel.id,
              content: '顺便同步一下背景，不用回复',
              deliveryMode: 'status',
            }),
          });
          assert.equal(restStatusRes.status, 201);
          const restStatusBody = (await restStatusRes.json()) as { message: { deliveryMode?: string } };
          assert.equal(restStatusBody.message.deliveryMode, 'status');

          // Even explicit poll / flush MUST NOT wake eng-a for status-only messages.
          await coordA.pollManagedPtysOnce();
          const flushRes = await coordA.flushTaskWakeup('eng-a', dm.channel.id, 'sess-eng-a', 'eng-a');
          assert.equal(flushRes.status, 'no_unread');
          assert.equal(dispatchesA.length, 0);

          // Pure routing helpers also refuse `status` messages.
          assert.equal(shouldWakeGroupOwner(syncedMsgB!, { selfPeerId: peerB }), false);
          assert.deepEqual(resolveDmWakeTargets(syncedMsgB!, dm.channel, { selfPeerId: peerA }), []);

          // Invalid `deliveryMode` returns 400.
          const badModeRes = await fetch(`${httpServer.baseUrl}/api/group/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${userJwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ channelId: projCh.id, content: 'bad mode', deliveryMode: 'whisper' }),
          });
          assert.equal(badModeRes.status, 400);

          // 3. Contrast: normal `deliveryMode: 'action'` (default) wakes eng-a!
          const actionRes = await fetch(`${httpServer.baseUrl}/api/group/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${userJwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              channelId: projCh.id,
              content: '现在开始修 Bug',
              mentions: [buildCanonicalAgentKey(peerA, 'eng-a')],
            }),
          });
          assert.equal(actionRes.status, 201);
          await new Promise((r) => setTimeout(r, 30));
          assert.equal(dispatchesA.length, 1);
          assert.equal(dispatchesA[0]?.agentId, 'eng-a');
          assert.match(dispatchesA[0]!.prompt, /现在开始修 Bug/);
          assert.doesNotMatch(dispatchesA[0]!.prompt, /阶段进度纯同步/);
        } finally {
          await httpServer.close();
        }
      } finally {
        coordA.stop();
        coordB.stop();
      }
    } finally {
      storeA.db.close();
      storeB.db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports channel-scoped busy pending-queue GET/PATCH/DELETE/steer with ACL, channel isolation, and prompt delivery fidelity', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-v362-queue-'));
    const peerA = 'node-mac-queue';
    const store = createNodeStore(peerA, path.join(tmpDir, 'assets'));

    try {
      for (const agent of [
        { id: 'eng-1', name: '水箭龟', sessionId: 'sess-eng1' },
        { id: 'eng-2', name: '喷火龙', sessionId: 'sess-eng2' },
        { id: 'outsider', name: '路人甲', sessionId: 'sess-out' },
      ]) {
        const wsDir = path.join(tmpDir, 'agents', agent.id);
        await fs.mkdir(wsDir, { recursive: true });
        store.agentsRepo.createAgent({
          id: agent.id,
          nodeId: peerA,
          name: agent.name,
          provider: 'agy',
          sessionId: agent.sessionId,
          workspaceDir: wsDir,
          status: 'active',
        });
      }

      let eng1Busy = true;
      const dispatches: DispatchManagedPtyInput[] = [];
      const buildEng1Snapshot = (): ManagedPtyStatusSnapshot => ({
        ptyKey: 'pty-eng-1',
        taskId: 'eng-1',
        provider: 'agy',
        sessionId: 'sess-eng1',
        cwd: path.join(tmpDir, 'agents', 'eng-1'),
        alive: true,
        attachedClients: 0,
        busy: eng1Busy,
        state: eng1Busy ? 'running' : 'idle',
        turnCompleted: !eng1Busy,
        recentOutput: '',
        lastOutputAt: null,
        lastDispatchedAt: null,
        userTypingActive: false,
        externalLockDetected: false,
        agySummary: null,
      });

      const service = createGroupChatService({
        repository: store.groupRepo,
        agentsRepository: store.agentsRepo,
        syncService: store.syncService,
        workbenchRoot: tmpDir,
        homeDir: tmpDir,
        assetsDir: path.join(tmpDir, 'assets'),
        getNodeId: () => peerA,
        getNodeName: () => 'Mac-Queue',
        isPeerOnline: () => true,
      });

      const coordinator = createGroupChatCoordinator({
        workbenchRoot: tmpDir,
        groupChatService: service,
        syncService: store.syncService,
        agentsRepository: store.agentsRepo,
        tasksService: { readTask: async () => null },
        listTaskPtySnapshots: (taskId) => (taskId === 'eng-1' ? [buildEng1Snapshot()] : []),
        listAllPtySnapshots: () => [buildEng1Snapshot()],
        dispatchPty: (input): DispatchManagedPtyResult => {
          if (eng1Busy && input.agentId === 'eng-1') {
            return { status: 'busy', ptyKey: 'pty-eng-1', provider: input.provider, sessionId: 'sess-eng1', cwd: input.cwd, pendingInjection: false };
          }
          dispatches.push(input);
          return { status: 'reused', ptyKey: 'pty-eng-1', provider: input.provider, sessionId: 'sess-eng1', cwd: input.cwd, pendingInjection: false };
        },
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
        deliveryConfirmDelayMs: 0,
      });
      coordinator.start();

      const app = express();
      app.use('/api/group', createGroupChatRouter(service, { workbenchRoot: tmpDir, homeDir: tmpDir, syncService: store.syncService }));
      mountErrorHandler(app);
      const httpServer = await startHttpServer(app);
      const userJwt = generateToken({ id: 1, username: 'boss' });
      const userHeaders = { Authorization: `Bearer ${userJwt}`, 'Content-Type': 'application/json' };
      const dispatchToken = getOrCreateLocalDispatchToken();
      const outsiderToken = mintMcpActorToken({ peerId: peerA, agentId: 'outsider', isCoordinator: false }, dispatchToken);

      try {
        const { channel: chA } = service.ensureProjectGroupChannel({
          projectId: 'proj-q-a',
          projectNodeId: peerA,
          projectTitle: '队列项目 A',
          members: [{ agentNodeId: peerA, agentId: 'eng-1', name: '水箭龟', memberRole: 'pm' }],
          announceOnCreate: false,
        });
        const { channel: chB } = service.ensureProjectGroupChannel({
          projectId: 'proj-q-b',
          projectNodeId: peerA,
          projectTitle: '队列项目 B',
          members: [{ agentNodeId: peerA, agentId: 'eng-1', name: '水箭龟', memberRole: 'pm' }],
          announceOnCreate: false,
        });
        const { channel: archivedCh } = service.ensureProjectGroupChannel({
          projectId: 'proj-q-arch',
          projectNodeId: peerA,
          projectTitle: '归档项目',
          projectStatus: 'archived',
          members: [{ agentNodeId: peerA, agentId: 'eng-1', name: '水箭龟', memberRole: 'pm' }],
          announceOnCreate: false,
        });
        const agentToAgentDm = await service.ensureDmChannel({
          toAgentId: 'eng-2',
          toNodeId: peerA,
          callerActorKey: buildCanonicalAgentKey(peerA, 'eng-1'),
        });

        // Enqueue 3 messages in chA and 1 in chB while eng-1 PTY is busy.
        await service.sendMessage({ channelId: chA.id, senderType: 'user', callerActorKey: USER_GLOBAL_ID, content: '任务一：原始文案' });
        await service.sendMessage({ channelId: chA.id, senderType: 'user', callerActorKey: USER_GLOBAL_ID, content: '任务二：准备取消' });
        await service.sendMessage({ channelId: chA.id, senderType: 'user', callerActorKey: USER_GLOBAL_ID, content: '任务三：紧急插队' });
        await service.sendMessage({ channelId: chB.id, senderType: 'user', callerActorKey: USER_GLOBAL_ID, content: 'B 频道独立任务' });
        await new Promise((r) => setTimeout(r, 30));

        assert.equal(dispatches.length, 0, 'busy PTY must hold messages in pending queue');

        // 1. GET pending queue for chA & chB -> strict per-channel scoping.
        const listARes = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(chA.id)}/pending-queue`, { headers: userHeaders });
        assert.equal(listARes.status, 200);
        const listA = (await listARes.json()) as GroupPendingQueueListResponse;
        assert.equal(listA.ok, true);
        assert.equal(listA.channelId, chA.id);
        assert.equal(listA.items.length, 3);
        assert.deepEqual(listA.items.map((i) => i.position), [1, 2, 3]);
        assert.equal(listA.items[0]!.agentId, 'eng-1');
        assert.equal(listA.items[0]!.agentName, '水箭龟');
        assert.equal(listA.items[0]!.canSteer, true);

        const listBRes = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(chB.id)}/pending-queue`, { headers: userHeaders });
        const listB = (await listBRes.json()) as GroupPendingQueueListResponse;
        assert.equal(listB.items.length, 1);
        const queueIdB = listB.items[0]!.queueId;

        const [q1, q2, q3] = listA.items;

        // 2. Security & cross-channel isolation guards.
        const noActorRes = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(chA.id)}/pending-queue`, {
          headers: { 'X-Dispatch-Token': dispatchToken },
        });
        assert.equal(noActorRes.status, 403);

        const outsiderReadRes = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(chA.id)}/pending-queue`, {
          headers: { 'X-Dispatch-Token': dispatchToken, 'X-Friday-Actor-Token': outsiderToken },
        });
        assert.equal(outsiderReadRes.status, 403);

        const crossPatch = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(chA.id)}/pending-queue/${encodeURIComponent(queueIdB)}`, {
          method: 'PATCH',
          headers: userHeaders,
          body: JSON.stringify({ content: '越权篡改' }),
        });
        assert.equal(crossPatch.status, 404);

        const crossSteer = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(chA.id)}/pending-queue/${encodeURIComponent(queueIdB)}/steer`, {
          method: 'POST',
          headers: userHeaders,
        });
        assert.equal(crossSteer.status, 404);

        const crossDelete = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(chA.id)}/pending-queue/${encodeURIComponent(queueIdB)}`, {
          method: 'DELETE',
          headers: userHeaders,
        });
        assert.equal(crossDelete.status, 200);
        const crossDeleteBody = (await crossDelete.json()) as DeleteGroupPendingQueueItemResponse;
        assert.equal(crossDeleteBody.removed, false);
        // Channel B's item MUST remain untouched!
        assert.equal(coordinator.listPendingQueue(chB.id).length, 1);

        // Oversight DM & archived project mutations MUST be blocked with 403.
        const oversightMutate = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(agentToAgentDm.channel.id)}/pending-queue/fake-q`, {
          method: 'DELETE',
          headers: userHeaders,
        });
        assert.equal(oversightMutate.status, 403);

        const archivedMutate = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(archivedCh.id)}/pending-queue/fake-q`, {
          method: 'DELETE',
          headers: userHeaders,
        });
        assert.equal(archivedMutate.status, 403);

        // 3. PATCH edit Q1 (and verify empty content rejected with 400).
        const badEdit = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(chA.id)}/pending-queue/${encodeURIComponent(q1!.queueId)}`, {
          method: 'PATCH',
          headers: userHeaders,
          body: JSON.stringify({ content: '   ' }),
        });
        assert.equal(badEdit.status, 400);

        const editRes = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(chA.id)}/pending-queue/${encodeURIComponent(q1!.queueId)}`, {
          method: 'PATCH',
          headers: userHeaders,
          body: JSON.stringify({ content: '任务一：改写后的精确指令' }),
        });
        assert.equal(editRes.status, 200);
        const editBody = (await editRes.json()) as UpdateGroupPendingQueueItemResponse;
        assert.equal(editBody.ok, true);
        assert.equal(editBody.item.content, '任务一：改写后的精确指令');
        assert.equal(editBody.item.preview, '任务一：改写后的精确指令');

        // 4. DELETE cancel Q2 (idempotent on second call).
        const delRes = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(chA.id)}/pending-queue/${encodeURIComponent(q2!.queueId)}`, {
          method: 'DELETE',
          headers: userHeaders,
        });
        assert.equal(delRes.status, 200);
        const delBody = (await delRes.json()) as DeleteGroupPendingQueueItemResponse;
        assert.equal(delBody.removed, true);
        assert.equal(delBody.queueId, q2!.queueId);

        const delAgain = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(chA.id)}/pending-queue/${encodeURIComponent(q2!.queueId)}`, {
          method: 'DELETE',
          headers: userHeaders,
        });
        assert.equal(((await delAgain.json()) as DeleteGroupPendingQueueItemResponse).removed, false);

        // 5. STEER Q3 to position 1 while PTY is still busy.
        const steerRes = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(chA.id)}/pending-queue/${encodeURIComponent(q3!.queueId)}/steer`, {
          method: 'POST',
          headers: userHeaders,
        });
        assert.equal(steerRes.status, 200);
        const steerBody = (await steerRes.json()) as SteerGroupPendingQueueItemResponse;
        assert.equal(steerBody.ok, true);
        assert.equal(steerBody.steered, true);
        assert.equal(steerBody.items.length, 2);
        assert.equal(steerBody.items[0]!.queueId, q3!.queueId);
        assert.equal(steerBody.items[0]!.position, 1);
        assert.equal(steerBody.items[1]!.queueId, q1!.queueId);
        assert.equal(steerBody.items[1]!.position, 2);

        // 6. PTY becomes idle -> flush chA -> verify Q3 delivered FIRST, Q1 uses EDITED content, Q2 NEVER delivered!
        eng1Busy = false;
        const flushA = await coordinator.flushTaskWakeup('eng-1', chA.id, 'sess-eng1', 'eng-1');
        assert.equal(flushA.status, 'dispatched');
        assert.equal(dispatches.length, 1);
        const promptA = dispatches[0]!.prompt;
        const idxQ3 = promptA.indexOf('任务三：紧急插队');
        const idxQ1Edited = promptA.indexOf('任务一：改写后的精确指令');
        assert.ok(idxQ3 >= 0, 'steered item Q3 must be present in prompt');
        assert.ok(idxQ1Edited >= 0, 'edited content for Q1 must be present in prompt');
        assert.ok(idxQ3 < idxQ1Edited, 'steered item Q3 must appear BEFORE Q1 in injected prompt');
        assert.equal(promptA.includes('任务一：原始文案'), false, 'stale original Q1 text must be replaced');
        assert.equal(promptA.includes('任务二：准备取消'), false, 'cancelled Q2 must NEVER be injected');

        // Queue for chA is now completely drained, while chB's isolated queue is still ready and dispatches cleanly!
        const afterListARes = await fetch(`${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(chA.id)}/pending-queue`, { headers: userHeaders });
        assert.deepEqual(((await afterListARes.json()) as GroupPendingQueueListResponse).items, []);

        const flushB = await coordinator.flushTaskWakeup('eng-1', chB.id, 'sess-eng1', 'eng-1');
        assert.equal(flushB.status, 'dispatched');
        assert.equal(flushB.channelId, chB.id);
        assert.match(dispatches[1]!.prompt, /B 频道独立任务/);
        assert.deepEqual(coordinator.listPendingQueue(chB.id), []);

        // 7. Single-item DM cancellation: cancel while busy -> becomes idle -> NEVER dispatches!
        eng1Busy = true;
        const bossDm = await service.ensureDmChannel({ toAgentId: 'eng-1', toNodeId: peerA, callerActorKey: USER_GLOBAL_ID });
        await service.sendMessage({
          channelId: bossDm.channel.id,
          senderType: 'user',
          callerActorKey: USER_GLOBAL_ID,
          content: '单聊待取消消息',
        });
        await new Promise((r) => setTimeout(r, 30));
        const dmQueue = coordinator.listPendingQueue(bossDm.channel.id);
        assert.equal(dmQueue.length, 1);
        const delDm = await fetch(
          `${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(bossDm.channel.id)}/pending-queue/${encodeURIComponent(dmQueue[0]!.queueId)}`,
          { method: 'DELETE', headers: userHeaders },
        );
        assert.equal(((await delDm.json()) as DeleteGroupPendingQueueItemResponse).removed, true);

        eng1Busy = false;
        const countBeforeDmFlush = dispatches.length;
        const dmFlush = await coordinator.flushTaskWakeup('eng-1', bossDm.channel.id, 'sess-eng1', 'eng-1');
        assert.equal(dmFlush.status, 'no_unread');
        assert.equal(dispatches.length, countBeforeDmFlush, 'cancelled DM message must never dispatch after PTY goes idle');

        // 8. R2 P1-1 regression: sessionless wakeKey (effectiveRawPinnedSession=undefined vs authoritative 'sess-eng1')
        // preserves edited content, steer priority ordering, and drains queue with ZERO ghost items.
        eng1Busy = true;
        const { channel: chSessionless } = service.ensureProjectGroupChannel({
          projectId: 'proj-q-sessionless',
          projectNodeId: peerA,
          projectTitle: '无 session 唤醒队列回归',
          members: [{ agentNodeId: peerA, agentId: 'eng-1', name: '水箭龟', memberRole: 'pm' }],
          announceOnCreate: false,
        });
        // Seed 2 unread messages while coordinator auto-enqueue is bypassed, then flush via sessionless wakeKey.
        coordinator.stop();
        const slMsg1 = await service.sendMessage({
          channelId: chSessionless.id,
          senderType: 'user',
          callerActorKey: USER_GLOBAL_ID,
          content: '无 session 任务一：原文',
        });
        const slMsg2 = await service.sendMessage({
          channelId: chSessionless.id,
          senderType: 'user',
          callerActorKey: USER_GLOBAL_ID,
          content: '无 session 任务二：插队目标',
        });
        const slFlushBusy = await coordinator.flushTaskWakeup('eng-1', chSessionless.id, undefined, 'eng-1');
        assert.equal(slFlushBusy.status, 'queued_busy');
        const slItems = coordinator.listPendingQueue(chSessionless.id);
        assert.equal(slItems.length, 2);
        assert.equal(slItems[0]!.targetKey, 'eng-1::agent:eng-1');
        assert.ok(slMsg1.message.msgUid && slMsg2.message.msgUid);

        const slEditRes = await fetch(
          `${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(chSessionless.id)}/pending-queue/${encodeURIComponent(slItems[0]!.queueId)}`,
          {
            method: 'PATCH',
            headers: userHeaders,
            body: JSON.stringify({ content: '无 session 任务一：编辑后内容' }),
          },
        );
        assert.equal(slEditRes.status, 200);

        // PTY turns idle, then steer triggers immediate flushTaskWakeup using entry.target.
        eng1Busy = false;
        const dispatchesBeforeSlSteer = dispatches.length;
        const slSteerRes = await fetch(
          `${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(chSessionless.id)}/pending-queue/${encodeURIComponent(slItems[1]!.queueId)}/steer`,
          { method: 'POST', headers: userHeaders },
        );
        assert.equal(slSteerRes.status, 200);
        const slSteerBody = (await slSteerRes.json()) as SteerGroupPendingQueueItemResponse;
        assert.equal(slSteerBody.steered, true);
        assert.deepEqual(slSteerBody.items, [], 'immediate steer flush must leave zero ghost queue entries');
        assert.equal(dispatches.length, dispatchesBeforeSlSteer + 1);
        const slPrompt = dispatches[dispatches.length - 1]!.prompt;
        const slIdx2 = slPrompt.indexOf('无 session 任务二：插队目标');
        const slIdx1Edited = slPrompt.indexOf('无 session 任务一：编辑后内容');
        assert.ok(slIdx2 >= 0 && slIdx1Edited >= 0 && slIdx2 < slIdx1Edited, 'steered item must precede edited item');
        assert.equal(slPrompt.includes('无 session 任务一：原文'), false, 'edited override must apply on sessionless wakeKey');
        assert.deepEqual(coordinator.listPendingQueue(chSessionless.id), []);

        // 9. R2 P1-2 regression: out-of-order DM cancellation (delete sk2 first, then sk1) with sessionless target
        // advances authoritative session cursor to max(sk1, sk2) = sk2 so sk2 can NEVER resurrect after restart.
        eng1Busy = true;
        const dmMsg1 = await service.sendMessage({
          channelId: bossDm.channel.id,
          senderType: 'user',
          callerActorKey: USER_GLOBAL_ID,
          content: 'DM 乱序取消 1',
        });
        const dmMsg2 = await service.sendMessage({
          channelId: bossDm.channel.id,
          senderType: 'user',
          callerActorKey: USER_GLOBAL_ID,
          content: 'DM 乱序取消 2',
        });
        assert.ok(dmMsg2.message.sortKey > dmMsg1.message.sortKey);
        const dmBusyRes = await coordinator.flushTaskWakeup('eng-1', bossDm.channel.id, undefined, 'eng-1');
        assert.equal(dmBusyRes.status, 'queued_busy');
        const dmQueue2 = coordinator.listPendingQueue(bossDm.channel.id);
        assert.equal(dmQueue2.length, 2);

        // Delete newer message (sk2) FIRST, then older message (sk1) SECOND.
        const delNewerRes = await fetch(
          `${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(bossDm.channel.id)}/pending-queue/${encodeURIComponent(dmQueue2[1]!.queueId)}`,
          { method: 'DELETE', headers: userHeaders },
        );
        assert.equal(((await delNewerRes.json()) as DeleteGroupPendingQueueItemResponse).removed, true);
        const delOlderRes = await fetch(
          `${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(bossDm.channel.id)}/pending-queue/${encodeURIComponent(dmQueue2[0]!.queueId)}`,
          { method: 'DELETE', headers: userHeaders },
        );
        assert.equal(((await delOlderRes.json()) as DeleteGroupPendingQueueItemResponse).removed, true);

        const authoritativeReaderId = `session:${peerA}:eng-1:sess-eng1`;
        const cursorAfterCancel = store.groupRepo.getCursor(authoritativeReaderId, bossDm.channel.id);
        assert.equal(
          cursorAfterCancel?.lastReadSortKey,
          dmMsg2.message.sortKey,
          'out-of-order DM cancellation must advance authoritative session cursor to max sortKey (sk2)',
        );
        assert.deepEqual(
          store.groupRepo.listUnreadForReader(authoritativeReaderId, { channelId: bossDm.channel.id }),
          [],
          'authoritative session reader must have zero unread messages in SQLite after out-of-order cancellation',
        );

        // 10. R2 P2-1 regression: non-member agent cannot probe DM or nonexistent project existence via PATCH /settings.
        const outsiderDmSettings = await fetch(
          `${httpServer.baseUrl}/api/group/channels/${encodeURIComponent(agentToAgentDm.channel.id)}/settings`,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'X-Dispatch-Token': dispatchToken,
              'X-Friday-Actor-Token': outsiderToken,
            },
            body: JSON.stringify({ defaultResponder: 'all' }),
          },
        );
        assert.equal(outsiderDmSettings.status, 403);

        const outsiderMissingSettings = await fetch(
          `${httpServer.baseUrl}/api/group/channels/${encodeURIComponent('project:nonexistent-probe')}/settings`,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'X-Dispatch-Token': dispatchToken,
              'X-Friday-Actor-Token': outsiderToken,
            },
            body: JSON.stringify({ defaultResponder: 'all' }),
          },
        );
        assert.equal(outsiderMissingSettings.status, 403);
      } finally {
        await httpServer.close();
        coordinator.stop();
      }
    } finally {
      store.db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
