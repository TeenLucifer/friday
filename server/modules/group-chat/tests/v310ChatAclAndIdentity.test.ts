import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import Database from 'better-sqlite3';
import express from 'express';

import {
  buildCanonicalAgentKey,
  buildCanonicalDmChannelId,
  USER_GLOBAL_ID,
} from '@shared/sync-contract.js';
import {
  authenticateTokenOrLocalDispatch,
  extractMcpActorTokenFromHeaders,
  getOrCreateLocalDispatchToken,
  mintMcpActorToken,
  redactMcpActorTokens,
  verifyMcpActorToken,
} from '@/modules/auth/index.js';
import { createAgentsMcpRouter, createAgentsService } from '@/modules/agents/index.js';
import {
  APP_CONFIG_TABLE_SCHEMA_SQL,
  createGroupChatRepository,
  createImBridgeRepository,
  createWorkbenchAgentsRepository,
  createWorkbenchTasksRepository,
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  IM_BRIDGE_TABLES_SCHEMA_SQL,
  SYNC_V3_TABLES_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import {
  createGroupChatMcpRouter,
  createGroupChatRouter,
  createGroupChatService,
  MAIN_GROUP_CHANNEL_ID,
} from '@/modules/group-chat/index.js';
import {
  forwardJsonRpcLine,
  isBridgeMainEntrypoint,
  normalizeSingleLineJsonFrame,
} from '@/modules/group-chat/mcp-stdio-bridge.js';
import { createImBridgeService } from '@/modules/im-bridge/index.js';
import { createSyncBlobStore, createSyncRepository, createSyncService } from '@/modules/sync/index.js';
import { createTasksMcpRouter, createTasksService } from '@/modules/tasks/index.js';
import { AppError } from '@/shared/utils.js';

async function startHttpApp(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function createTestFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v310-acl-'));
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
  db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
  db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
  db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
  db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
  db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
  db.exec(SYNC_V3_TABLES_SCHEMA_SQL);

  const peerId = 'node-mac-v310';
  const remotePeerId = 'node-win-v310';
  const tasksRepo = createWorkbenchTasksRepository(() => db);
  const agentsRepo = createWorkbenchAgentsRepository(() => db);
  const groupRepo = createGroupChatRepository(() => db);

  let groupService: ReturnType<typeof createGroupChatService> | null = null;
  const tasksService = createTasksService({
    workbenchRoot: tmpDir,
    repository: tasksRepo,
    agentsRepository: agentsRepo,
    nodeId: peerId,
    nodeName: 'Mac-v310',
    broadcast: () => undefined,
    ensureWorkbenchProject: () => 'proj-wb',
    resolveRepoProjectId: () => null,
    listAllPtySnapshots: () => [],
    getEnsureProjectGroupChannel: () => (input) => groupService!.ensureProjectGroupChannel(input),
    getSyncProjectGroupChannel: () => (input) => groupService!.syncProjectGroupChannel(input),
  });

  const agentsService = createAgentsService({
    workbenchRoot: tmpDir,
    agentsRepository: agentsRepo,
    tasksRepository: tasksRepo,
    nodeId: peerId,
    broadcast: () => undefined,
    listAllPtySnapshots: () => [],
  });

  groupService = createGroupChatService({
    repository: groupRepo,
    agentsRepository: agentsRepo,
    tasksService,
    getNodeId: () => peerId,
    getNodeName: () => 'Mac-v310',
    getUserDisplayName: () => '老板',
    isPeerOnline: (pid) => pid === peerId || pid === remotePeerId,
    workbenchRoot: tmpDir,
    assetsDir: path.join(tmpDir, 'assets'),
  });

  // Seed active local agents: coordinator, alice, bob, charlie, plus archived local & archived remote agents.
  agentsRepo.createAgent({
    id: 'friday-high',
    nodeId: peerId,
    name: '阿尔宙斯',
    role: '总控',
    provider: 'agy',
    sessionId: 'sess-friday-high',
    status: 'active',
  });
  agentsRepo.createAgent({
    id: 'alice',
    nodeId: peerId,
    name: '工程 1 号',
    role: '工程全栈',
    provider: 'agy',
    sessionId: 'sess-alice',
    status: 'active',
  });
  agentsRepo.createAgent({
    id: 'bob',
    nodeId: peerId,
    name: '工程 2 号',
    role: '工程全栈',
    provider: 'codex',
    sessionId: 'sess-bob',
    status: 'active',
  });
  agentsRepo.createAgent({
    id: 'charlie',
    nodeId: peerId,
    name: '工程 3 号',
    role: '工程全栈',
    provider: 'claude',
    sessionId: 'sess-charlie',
    status: 'active',
  });
  agentsRepo.createAgent({
    id: 'retired-local',
    nodeId: peerId,
    name: '已归档本地员工',
    role: '工程全栈',
    provider: 'agy',
    sessionId: 'sess-retired-local',
    status: 'archived',
  });
  agentsRepo.createAgent({
    id: 'retired-remote',
    nodeId: remotePeerId,
    name: '已归档远端员工',
    role: '验收测试',
    provider: 'codex',
    sessionId: 'sess-retired-remote',
    status: 'archived',
  });

  const dispatchToken = getOrCreateLocalDispatchToken();
  const mintToken = (agentId: string, role = '工程全栈', tokenPeerId = peerId) =>
    mintMcpActorToken({ peerId: tokenPeerId, agentId, role }, dispatchToken);

  return {
    tmpDir,
    db,
    peerId,
    remotePeerId,
    tasksRepo,
    agentsRepo,
    groupRepo,
    tasksService,
    agentsService,
    groupService,
    dispatchToken,
    mintToken,
    cleanup: () => {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('FRIDAY v3.1.0 Track 1 — Identity Badge, ACL Matrix, Independent Unread & Zero Persisted sessionId', () => {
  it('Red Line 1 & 2: actor token signing, redaction, scope isolation (/api/* 403), mandatory /mcp/* 401, spoofing 403, PTY badge injection, and AGY stdio bridge forwarding', async () => {
    const fx = createTestFixture();
    try {
      // 1. Token sign / verify / tamper / extract / redact
      const aliceToken = fx.mintToken('alice', '工程全栈');
      const verified = verifyMcpActorToken(aliceToken, fx.dispatchToken);
      assert.ok(verified);
      assert.equal(verified.peerId, fx.peerId);
      assert.equal(verified.agentId, 'alice');
      assert.equal(verified.role, '工程全栈');
      assert.equal(verified.actorKey, buildCanonicalAgentKey(fx.peerId, 'alice'));

      assert.equal(verifyMcpActorToken(`${aliceToken}tampered`, fx.dispatchToken), null);
      assert.equal(verifyMcpActorToken(aliceToken, 'wrong-secret'), null);
      assert.equal(extractMcpActorTokenFromHeaders({ 'x-friday-actor-token': aliceToken }), aliceToken);
      assert.equal(extractMcpActorTokenFromHeaders({ authorization: `Bearer ${aliceToken}` }), aliceToken);
      assert.equal(extractMcpActorTokenFromHeaders({ authorization: 'Bearer ordinary-jwt' }), null);
      assert.equal(
        redactMcpActorTokens(`header=${aliceToken} ok`),
        'header=fmat1.[REDACTED] ok',
      );

      // 2. HTTP server with /api/* + /mcp/group + /mcp/tasks + /mcp/agents
      const app = express();
      app.use(express.json());
      app.get('/api/nodes', authenticateTokenOrLocalDispatch, (_req, res) => {
        res.json({ ok: true });
      });
      app.use('/api/group', createGroupChatRouter(fx.groupService, { workbenchRoot: fx.tmpDir, homeDir: fx.tmpDir }));
      app.use('/mcp/group', createGroupChatMcpRouter(fx.groupService));
      app.use('/mcp/tasks', createTasksMcpRouter(fx.tasksService));
      app.use('/mcp/agents', createAgentsMcpRouter({ agentsService: fx.agentsService, tasksService: fx.tasksService }));
      app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        if (err instanceof AppError) {
          res.status(err.statusCode).json({ error: { code: err.code, message: err.message } });
          return;
        }
        res.status(500).json({ error: String(err) });
      });
      const server = await startHttpApp(app);

      try {
        // Scope Isolation: carrying X-Friday-Actor-Token OR Bearer fmat1.* on /api/* MUST return 403 ACTOR_TOKEN_SCOPE_FORBIDDEN.
        for (const [endpoint, extraHeaders] of [
          ['/api/nodes', { 'X-Dispatch-Token': fx.dispatchToken, 'X-Friday-Actor-Token': aliceToken }],
          ['/api/nodes', { Authorization: `Bearer ${aliceToken}` }],
          ['/api/group/channels', { 'X-Dispatch-Token': fx.dispatchToken, 'X-Friday-Actor-Token': aliceToken }],
        ] as const) {
          const res = await fetch(`${server.baseUrl}${endpoint}`, { headers: extraHeaders });
          assert.equal(res.status, 403, `Expected 403 on ${endpoint}`);
          const body = (await res.json()) as { error?: string; code?: string };
          assert.equal(body.code || body.error, 'ACTOR_TOKEN_SCOPE_FORBIDDEN');
        }

        // Red Line 2: Calling /mcp/group, /mcp/tasks, /mcp/agents WITHOUT actor token returns 401 MISSING_ACTOR_IDENTITY.
        for (const mcpPath of ['/mcp/group', '/mcp/tasks', '/mcp/agents']) {
          const res = await fetch(`${server.baseUrl}${mcpPath}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
              'X-Dispatch-Token': fx.dispatchToken,
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
          });
          assert.equal(res.status, 401, `Expected 401 MISSING_ACTOR_IDENTITY on ${mcpPath}`);
          const body = (await res.json()) as { code?: string; error?: { code?: string } | string };
          const code = body.code ?? (typeof body.error === 'object' ? body.error?.code : undefined);
          assert.equal(code, 'MISSING_ACTOR_IDENTITY');
        }

        // Tampered actor token on /mcp/group returns 401 INVALID_ACTOR_TOKEN.
        const tamperedRes = await fetch(`${server.baseUrl}/mcp/group`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'X-Dispatch-Token': fx.dispatchToken,
            'X-Friday-Actor-Token': `${aliceToken}x`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        assert.equal(tamperedRes.status, 401);
        const tamperedBody = (await tamperedRes.json()) as { code?: string; error?: { code?: string } | string };
        assert.equal(
          tamperedBody.code ?? (typeof tamperedBody.error === 'object' ? tamperedBody.error?.code : undefined),
          'INVALID_ACTOR_TOKEN',
        );

        // AGY stdio bridge (`forwardJsonRpcLine`) forwards FRIDAY_ACTOR_TOKEN cleanly to /mcp/group.
        const bridgedFrames = await forwardJsonRpcLine(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 99,
            method: 'tools/call',
            params: {
              name: 'send_group_message',
              arguments: {
                channelId: MAIN_GROUP_CHANNEL_ID,
                content: '通过 AGY stdio bridge 发送，无需传 agentId',
              },
            },
          }),
          {
            endpointUrl: `${server.baseUrl}/mcp/group`,
            dispatchToken: fx.dispatchToken,
            actorToken: aliceToken,
          },
        );
        assert.equal(bridgedFrames.length, 1);
        const bridgedResp = JSON.parse(bridgedFrames[0]);
        assert.equal(bridgedResp.result?.isError, undefined);
        const bridgedPayload = JSON.parse(bridgedResp.result.content[0].text);
        assert.equal(bridgedPayload.ok, true);
        assert.equal(bridgedPayload.message.agentId, 'alice');
        assert.equal(bridgedPayload.message.senderName, '工程 1 号');

        // Spoofing another agent's `agentId` or `taskId` on /mcp/group returns ACTOR_IDENTITY_MISMATCH.
        const spoofGroupRes = await fetch(`${server.baseUrl}/mcp/group`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'X-Dispatch-Token': fx.dispatchToken,
            'X-Friday-Actor-Token': aliceToken,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'send_group_message',
              arguments: {
                channelId: MAIN_GROUP_CHANNEL_ID,
                agentId: 'bob',
                content: '假冒 bob 发言',
              },
            },
          }),
        });
        const spoofGroupJson = (await spoofGroupRes.json()) as any;
        assert.equal(spoofGroupJson.result.isError, true);
        assert.equal(JSON.parse(spoofGroupJson.result.content[0].text).code, 'ACTOR_IDENTITY_MISMATCH');

        // Spoofing `callerTaskId: '_friday'` from alice on /mcp/tasks returns ACTOR_IDENTITY_MISMATCH.
        const spoofTasksRes = await fetch(`${server.baseUrl}/mcp/tasks`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'X-Dispatch-Token': fx.dispatchToken,
            'X-Friday-Actor-Token': aliceToken,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: {
              name: 'create_task',
              arguments: {
                id: 'spoof-proj',
                title: '冒充总控建顶层项目',
                callerTaskId: '_friday',
              },
            },
          }),
        });
        const spoofTasksJson = (await spoofTasksRes.json()) as any;
        assert.equal(spoofTasksJson.result.isError, true);
        assert.ok(String(spoofTasksJson.result.content[0].text).includes('ACTOR_IDENTITY_MISMATCH'));

        // Spoofing coordinator `callerSessionId` from alice on /mcp/agents returns ACTOR_IDENTITY_MISMATCH.
        const spoofAgentsRes = await fetch(`${server.baseUrl}/mcp/agents`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'X-Dispatch-Token': fx.dispatchToken,
            'X-Friday-Actor-Token': aliceToken,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: {
              name: 'create_agent',
              arguments: {
                callerSessionId: 'sess-friday-high',
                id: 'spoofed-agent',
                name: '冒充创建',
                role: '工程全栈',
              },
            },
          }),
        });
        const spoofAgentsJson = (await spoofAgentsRes.json()) as any;
        assert.equal(spoofAgentsJson.result.isError, true);
        assert.equal(JSON.parse(spoofAgentsJson.result.content[0].text).code, 'ACTOR_IDENTITY_MISMATCH');
      } finally {
        await server.close();
      }
    } finally {
      fx.cleanup();
    }
  });

  it('Red Lines 3, 4, 5, 6 & 8: 4x3 ACL matrix, true agent-to-agent DM, boss oversight read-only, project isolation, list_my_channels, archived agent block, and independent unread cursors', async () => {
    const fx = createTestFixture();
    try {
      const aliceKey = buildCanonicalAgentKey(fx.peerId, 'alice');
      const bobKey = buildCanonicalAgentKey(fx.peerId, 'bob');
      const charlieKey = buildCanonicalAgentKey(fx.peerId, 'charlie');
      const coordKey = buildCanonicalAgentKey(fx.peerId, 'friday-high');
      const retiredLocalKey = buildCanonicalAgentKey(fx.peerId, 'retired-local');
      const retiredRemoteKey = buildCanonicalAgentKey(fx.remotePeerId, 'retired-remote');

      // Seed a project where ONLY alice is bound (neither bob nor coordinator friday-high is bound).
      await fx.tasksService.createTask({
        id: 'proj-secret',
        title: '机密专项',
        status: 'in_progress',
      });
      await fx.tasksService.bindTaskMember('proj-secret', { agentId: 'alice', memberRole: 'dev' });
      const projChannel = fx.groupRepo.findProjectChannel(fx.peerId, 'proj-secret');
      assert.ok(projChannel, 'project group channel must exist after binding alice');

      // Create boss <-> alice DM and boss <-> bob DM.
      const bossAliceDm = await fx.groupService.ensureDmChannel({ toAgentId: 'alice', toNodeId: fx.peerId });
      assert.equal(bossAliceDm.channel.id, buildCanonicalDmChannelId(aliceKey, USER_GLOBAL_ID));
      await fx.groupService.sendMessage({
        channelId: bossAliceDm.channel.id,
        senderType: 'user',
        content: '老板给 alice 的私密消息',
      });

      const bossBobDm = await fx.groupService.ensureDmChannel({ toAgentId: 'bob', toNodeId: fx.peerId });
      await fx.groupService.sendMessage({
        channelId: bossBobDm.channel.id,
        senderType: 'user',
        content: '老板给 bob 的私密消息',
      });

      const app = express();
      app.use(express.json());
      app.use('/mcp/group', createGroupChatMcpRouter(fx.groupService));
      const server = await startHttpApp(app);

      const callGroupMcp = async (actorAgentId: string, role: string, toolName: string, args: Record<string, unknown>) => {
        const res = await fetch(`${server.baseUrl}/mcp/group`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'X-Dispatch-Token': fx.dispatchToken,
            'X-Friday-Actor-Token': fx.mintToken(actorAgentId, role),
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: toolName, arguments: args },
          }),
        });
        assert.equal(res.status, 200);
        const json = (await res.json()) as any;
        return {
          isError: Boolean(json.result?.isError),
          payload: JSON.parse(json.result.content[0].text),
        };
      };

      try {
        // --- Red Line 3: Boss 1v1 DM exclusivity (third-party worker AND non-party coordinator blocked) ---
        for (const [outsiderId, outsiderRole] of [
          ['bob', '工程全栈'],
          ['friday-high', '总控'],
        ] as const) {
          const readAttempt = await callGroupMcp(outsiderId, outsiderRole, 'read_group_messages', {
            channelId: bossAliceDm.channel.id,
          });
          assert.equal(readAttempt.isError, true);
          assert.equal(readAttempt.payload.code, 'CHANNEL_ACCESS_DENIED');

          const writeAttempt = await callGroupMcp(outsiderId, outsiderRole, 'send_group_message', {
            channelId: bossAliceDm.channel.id,
            content: '越权偷发',
          });
          assert.equal(writeAttempt.isError, true);
          assert.equal(writeAttempt.payload.code, 'CHANNEL_ACCESS_DENIED');
        }

        // Party alice CAN read & reply in boss <-> alice DM.
        const aliceReadsBossDm = await callGroupMcp('alice', '工程全栈', 'read_group_messages', {
          channelId: bossAliceDm.channel.id,
        });
        assert.equal(aliceReadsBossDm.isError, false);
        assert.equal(aliceReadsBossDm.payload.messages.length, 1);

        // Agent alice opening DM to user:global reuses dm:agent:peer:alice__user:global.
        const aliceDmsBoss = await callGroupMcp('alice', '工程全栈', 'send_group_message', {
          toMemberId: USER_GLOBAL_ID,
          content: '收到老板！',
        });
        assert.equal(aliceDmsBoss.isError, false);
        assert.equal(aliceDmsBoss.payload.channelId, bossAliceDm.channel.id);

        // --- Red Line 4: True Agent-to-Agent DM (alice <-> bob) ---
        const aliceToBob = await callGroupMcp('alice', '工程全栈', 'send_group_message', {
          toMemberId: bobKey,
          content: 'bob 帮我看下接口契约',
        });
        assert.equal(aliceToBob.isError, false);
        const expectedAgentDmId = buildCanonicalDmChannelId(aliceKey, bobKey);
        assert.equal(aliceToBob.payload.channelId, expectedAgentDmId);
        assert.equal(aliceToBob.payload.channelId.includes(USER_GLOBAL_ID), false);

        // Bob can read and reply to alice <-> bob DM.
        const bobReads = await callGroupMcp('bob', '工程全栈', 'read_group_messages', {
          channelId: expectedAgentDmId,
        });
        assert.equal(bobReads.isError, false);
        assert.equal(bobReads.payload.messages.length, 1);

        const bobReplies = await callGroupMcp('bob', '工程全栈', 'send_group_message', {
          channelId: expectedAgentDmId,
          content: '看好了，契约一致',
        });
        assert.equal(bobReplies.isError, false);

        // Self-DM returns 400 SELF_DM_NOT_ALLOWED.
        const selfDm = await callGroupMcp('alice', '工程全栈', 'send_group_message', {
          toMemberId: aliceKey,
          content: '自言自语',
        });
        assert.equal(selfDm.isError, true);
        assert.equal(selfDm.payload.code, 'SELF_DM_NOT_ALLOWED');

        // Third-party charlie AND non-party coordinator friday-high are denied on alice <-> bob DM.
        for (const [outsiderId, outsiderRole] of [
          ['charlie', '工程全栈'],
          ['friday-high', '总控'],
        ] as const) {
          const r = await callGroupMcp(outsiderId, outsiderRole, 'read_group_messages', {
            channelId: expectedAgentDmId,
          });
          assert.equal(r.isError, true);
          assert.equal(r.payload.code, 'CHANNEL_ACCESS_DENIED');

          const w = await callGroupMcp(outsiderId, outsiderRole, 'send_group_message', {
            channelId: expectedAgentDmId,
            content: '插话',
          });
          assert.equal(w.isError, true);
          assert.equal(w.payload.code, 'CHANNEL_ACCESS_DENIED');
        }

        // Boss CAN read alice <-> bob DM (oversight), MUST get 403 CHANNEL_READ_ONLY_OVERSIGHT on write.
        const bossOversightRead = fx.groupService.readMessages({
          channelId: expectedAgentDmId,
          readerId: USER_GLOBAL_ID,
        });
        assert.equal(bossOversightRead.messages.length, 2);

        await assert.rejects(
          () =>
            fx.groupService.sendMessage({
              channelId: expectedAgentDmId,
              senderType: 'user',
              content: '老板试图插话',
            }),
          (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === 'CHANNEL_READ_ONLY_OVERSIGHT',
        );

        // --- Red Line 8 (Backend): Boss unread excludes agent<->agent oversight DMs & boss markRead is a no-op ---
        const bossListBefore = fx.groupService.listChannels();
        const oversightSummary = bossListBefore.channels.find((ch) => ch.id === expectedAgentDmId);
        assert.ok(oversightSummary);
        assert.equal(oversightSummary.unreadCount, 0);

        // Independent actor unread: alice hasn't read bob's reply yet -> alice has unreadCount=1 on expectedAgentDmId!
        const aliceChannelsBefore = await callGroupMcp('alice', '工程全栈', 'list_my_channels', {});
        assert.equal(aliceChannelsBefore.isError, false);
        const aliceAgentDmItem = aliceChannelsBefore.payload.channels.find((c: any) => c.id === expectedAgentDmId);
        assert.ok(aliceAgentDmItem);
        assert.equal(aliceAgentDmItem.unreadCount, 1);

        // Boss markRead on oversight DM MUST NOT touch alice's unread cursor!
        fx.groupService.markRead({ channelId: expectedAgentDmId, readerId: USER_GLOBAL_ID });
        const aliceChannelsAfterBossMark = await callGroupMcp('alice', '工程全栈', 'list_my_channels', {});
        const aliceAgentDmStillUnread = aliceChannelsAfterBossMark.payload.channels.find(
          (c: any) => c.id === expectedAgentDmId,
        );
        assert.equal(aliceAgentDmStillUnread.unreadCount, 1);

        // When alice reads the channel, ONLY alice's cursor advances (bob & boss unaffected).
        await callGroupMcp('alice', '工程全栈', 'read_group_messages', { channelId: expectedAgentDmId });
        const aliceChannelsAfterRead = await callGroupMcp('alice', '工程全栈', 'list_my_channels', {});
        assert.equal(
          aliceChannelsAfterRead.payload.channels.find((c: any) => c.id === expectedAgentDmId).unreadCount,
          0,
        );

        // --- Red Line 5: Project group isolation & list_my_channels ---
        const aliceProjSend = await callGroupMcp('alice', '工程全栈', 'send_group_message', {
          channelId: projChannel.id,
          content: '专项进展汇报',
        });
        assert.equal(aliceProjSend.isError, false);

        for (const [outsiderId, outsiderRole] of [
          ['bob', '工程全栈'],
          ['friday-high', '总控'],
        ] as const) {
          const r = await callGroupMcp(outsiderId, outsiderRole, 'read_group_messages', {
            channelId: projChannel.id,
          });
          assert.equal(r.isError, true);
          assert.equal(r.payload.code, 'CHANNEL_ACCESS_DENIED');

          const w = await callGroupMcp(outsiderId, outsiderRole, 'send_group_message', {
            channelId: projChannel.id,
            content: '未绑定成员越权发言',
          });
          assert.equal(w.isError, true);
          assert.equal(w.payload.code, 'CHANNEL_ACCESS_DENIED');
        }

        // Verify list_my_channels returns exact scoped set per actor (zero leakage!).
        const aliceChannelIds = new Set(
          (await callGroupMcp('alice', '工程全栈', 'list_my_channels', {})).payload.channels.map((c: any) => c.id),
        );
        assert.equal(aliceChannelIds.has(MAIN_GROUP_CHANNEL_ID), true);
        assert.equal(aliceChannelIds.has(projChannel.id), true);
        assert.equal(aliceChannelIds.has(bossAliceDm.channel.id), true);
        assert.equal(aliceChannelIds.has(expectedAgentDmId), true);
        assert.equal(aliceChannelIds.has(bossBobDm.channel.id), false);

        const bobChannelIds = new Set(
          (await callGroupMcp('bob', '工程全栈', 'list_my_channels', {})).payload.channels.map((c: any) => c.id),
        );
        assert.equal(bobChannelIds.has(MAIN_GROUP_CHANNEL_ID), true);
        assert.equal(bobChannelIds.has(bossBobDm.channel.id), true);
        assert.equal(bobChannelIds.has(expectedAgentDmId), true);
        assert.equal(bobChannelIds.has(projChannel.id), false);
        assert.equal(bobChannelIds.has(bossAliceDm.channel.id), false);

        const coordChannelIds = new Set(
          (await callGroupMcp('friday-high', '总控', 'list_my_channels', {})).payload.channels.map((c: any) => c.id),
        );
        assert.equal(coordChannelIds.has(MAIN_GROUP_CHANNEL_ID), true);
        assert.equal(coordChannelIds.has(projChannel.id), false);
        assert.equal(coordChannelIds.has(bossAliceDm.channel.id), false);
        assert.equal(coordChannelIds.has(expectedAgentDmId), false);
        assert.equal(coordKey.endsWith(':friday-high'), true);

        // --- Red Line 6: Archived Agent Hard Block (local + remote) & list_group_members ---
        // 1. Opening DM to local archived agent or remote archived agent fails with 403 AGENT_ARCHIVED.
        for (const [targetId, targetNode] of [
          ['retired-local', fx.peerId],
          ['retired-remote', fx.remotePeerId],
        ] as const) {
          await assert.rejects(
            () => fx.groupService.ensureDmChannel({ toAgentId: targetId, toNodeId: targetNode }),
            (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === 'AGENT_ARCHIVED',
          );
        }

        for (const archivedKey of [retiredLocalKey, retiredRemoteKey]) {
          const mcpArchivedDm = await callGroupMcp('alice', '工程全栈', 'send_group_message', {
            toMemberId: archivedKey,
            content: '发给已归档员工',
          });
          assert.equal(mcpArchivedDm.isError, true);
          assert.equal(mcpArchivedDm.payload.code, 'AGENT_ARCHIVED');
        }

        // 2. Sending to an EXISTING DM after target agent gets archived is also blocked with 403 AGENT_ARCHIVED,
        //    while historical messages remain readable!
        fx.agentsRepo.updateAgent('charlie', { status: 'active' });
        const bossCharlieDm = await fx.groupService.ensureDmChannel({ toAgentId: 'charlie', toNodeId: fx.peerId });
        await fx.groupService.sendMessage({
          channelId: bossCharlieDm.channel.id,
          senderType: 'user',
          content: '归档前历史消息',
        });
        fx.agentsRepo.updateAgent('charlie', { status: 'archived' });

        await assert.rejects(
          () =>
            fx.groupService.sendMessage({
              channelId: bossCharlieDm.channel.id,
              senderType: 'user',
              content: '归档后尝试继续发',
            }),
          (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === 'AGENT_ARCHIVED',
        );
        const archivedHistory = fx.groupService.readMessages({
          channelId: bossCharlieDm.channel.id,
          readerId: USER_GLOBAL_ID,
        });
        assert.equal(archivedHistory.messages.length, 1);

        // 3. list_group_members returns online/archived flags, boss entry, archivedMembers, and relative dmChannelId.
        const membersResp = await callGroupMcp('alice', '工程全栈', 'list_group_members', {});
        assert.equal(membersResp.isError, false);
        assert.equal(membersResp.payload.boss.mentionId, USER_GLOBAL_ID);
        assert.equal(membersResp.payload.boss.dmChannelId, buildCanonicalDmChannelId(aliceKey, USER_GLOBAL_ID));
        const bobMember = membersResp.payload.members.find((m: any) => m.agentId === 'bob');
        assert.ok(bobMember);
        assert.equal(bobMember.online, true);
        assert.equal(bobMember.archived, false);
        assert.equal(bobMember.dmChannelId, expectedAgentDmId);
        assert.ok(
          membersResp.payload.archivedMembers.some(
            (m: any) => m.agentId === 'charlie' && m.archived === true && m.mentionId === charlieKey,
          ),
        );
      } finally {
        await server.close();
      }
    } finally {
      fx.cleanup();
    }
  });

  it('Red Line 9: zero persisted sessionId in group_channels.participants_json, idempotent one-time migration, and auto_wake_paused_at persistence', async () => {
    const db = new Database(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON;');
      db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
      db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
      db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
      db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
      db.exec(SYNC_V3_TABLES_SCHEMA_SQL);

      // Pre-seed a legacy group_channels row containing `sessionId` inside participants_json
      // AND a group_messages row containing `session_id` (which MUST NOT be touched!).
      const legacyChannelId = 'dm:agent:node-legacy:eng-1__user:global';
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO group_channels
           (id, kind, title, participants_json, created_at, updated_at)
         VALUES (?, 'dm', 'Legacy DM', ?, ?, ?)`,
      ).run(
        legacyChannelId,
        JSON.stringify([
          { key: 'user:global', kind: 'user', nodeId: 'node-legacy', label: '老板' },
          { key: 'agent:node-legacy:eng-1', kind: 'session', nodeId: 'node-legacy', agentId: 'eng-1', sessionId: 'legacy-sid-123', label: '工程 1 号' },
        ]),
        now,
        now,
      );
      db.prepare(
        `INSERT INTO group_messages
           (msg_uid, channel_id, sender_type, sender_name, node_id, agent_id, session_id, kind, content, created_at, sort_key)
         VALUES ('msg-legacy-1', ?, 'member', '工程 1 号', 'node-legacy', 'eng-1', 'legacy-sid-123', 'chat', '历史消息', ?, '0000000000001_0000_node-legacy:1')`,
      ).run(legacyChannelId, now);

      // Opening the repository runs the one-time idempotent migration automatically!
      const repo = createGroupChatRepository(() => db);
      const migratedChannel = repo.getChannelById(legacyChannelId);
      assert.ok(migratedChannel);
      const migratedEng1 = migratedChannel.participants.find((p) => p.key === 'agent:node-legacy:eng-1');
      assert.ok(migratedEng1);
      assert.equal(migratedEng1.agentId, 'eng-1');
      assert.equal(migratedEng1.sessionId, undefined);

      const rawJson = (
        db.prepare('SELECT participants_json FROM group_channels WHERE id = ?').get(legacyChannelId) as {
          participants_json: string;
        }
      ).participants_json;
      assert.equal(rawJson.includes('sessionId'), false);
      assert.equal(rawJson.includes('legacy-sid-123'), false);

      // Historical group_messages.session_id is untouched!
      const rawMsg = db.prepare('SELECT session_id FROM group_messages WHERE msg_uid = ?').get('msg-legacy-1') as {
        session_id: string | null;
      };
      assert.equal(rawMsg.session_id, 'legacy-sid-123');

      // Re-running stripSessionIdsFromChannelParticipants is strictly idempotent.
      assert.deepEqual(repo.stripSessionIdsFromChannelParticipants(), { cleanedChannels: 0 });

      // Upserting a channel with sessionId in input strips it before writing to SQLite.
      repo.upsertChannel({
        id: 'dm:agent:node-legacy:eng-2__user:global',
        kind: 'dm',
        title: 'Fresh DM',
        participants: [
          { key: 'user:global', kind: 'user', nodeId: 'node-legacy', label: '老板' },
          {
            key: 'agent:node-legacy:eng-2',
            kind: 'session',
            nodeId: 'node-legacy',
            agentId: 'eng-2',
            sessionId: 'should-be-stripped',
            label: '工程 2 号',
          },
        ],
      });
      const freshRaw = (
        db
          .prepare('SELECT participants_json FROM group_channels WHERE id = ?')
          .get('dm:agent:node-legacy:eng-2__user:global') as { participants_json: string }
      ).participants_json;
      assert.equal(freshRaw.includes('sessionId'), false);
      assert.equal(freshRaw.includes('should-be-stripped'), false);

      // auto_wake_paused_at & auto_wake_pause_reason persistence and clear!
      const pauseTs = '2026-12-12T12:00:00.000Z';
      const paused = repo.setChannelAutoWakePause(legacyChannelId, pauseTs, 'auto_wake_circuit_breaker');
      assert.ok(paused);
      assert.equal(paused.autoWakePausedAt, pauseTs);
      assert.equal(paused.autoWakePauseReason, 'auto_wake_circuit_breaker');
      assert.equal(repo.getChannelById(legacyChannelId)?.autoWakePausedAt, pauseTs);

      const resumed = repo.setChannelAutoWakePause(legacyChannelId, null, null);
      assert.ok(resumed);
      assert.equal(resumed.autoWakePausedAt, null);
      assert.equal(resumed.autoWakePauseReason, null);
    } finally {
      db.close();
    }
  });

  it('Gate 1 Track A regressions: P0-1 boss->agent unread, P0-3 MCP bind/update privilege guards, P0-4/P0-5 service guards, P1-1/2/3/7, and P2 IM/hidden/leakage guards', async () => {
    const fx = createTestFixture();
    try {
      fx.db.exec(IM_BRIDGE_TABLES_SCHEMA_SQL);
      const syncRepo = createSyncRepository(() => fx.db);
      const syncBlobs = createSyncBlobStore({ repository: syncRepo, blobsDir: path.join(fx.tmpDir, 'blobs') });
      const syncService = createSyncService({
        repository: syncRepo,
        blobStore: syncBlobs,
        getSelfPeerId: () => fx.peerId,
      });
      const offlinePeerId = 'node-offline-v310';
      fx.agentsRepo.createAgent({
        id: 'offline-peer-agent',
        nodeId: offlinePeerId,
        name: '离线节点员工',
        role: '工程全栈',
        provider: 'codex',
        sessionId: 'sess-offline',
        status: 'active',
      });

      const syncedGroupService = createGroupChatService({
        repository: fx.groupRepo,
        agentsRepository: fx.agentsRepo,
        tasksService: fx.tasksService,
        syncService,
        getNodeId: () => fx.peerId,
        getNodeName: () => 'Mac-v310',
        getUserDisplayName: () => '老板',
        listRemoteNodes: () => [
          {
            id: offlinePeerId,
            peerId: offlinePeerId,
            name: '离线节点',
            url: 'http://127.0.0.1:39998',
            token: 'tok',
            insecureTls: false,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        isPeerOnline: (pid) => pid === fx.peerId || pid === fx.remotePeerId,
        workbenchRoot: fx.tmpDir,
        assetsDir: path.join(fx.tmpDir, 'assets'),
      });

      const aliceKey = buildCanonicalAgentKey(fx.peerId, 'alice');
      const bobKey = buildCanonicalAgentKey(fx.peerId, 'bob');
      const offlineAgentKey = buildCanonicalAgentKey(offlinePeerId, 'offline-peer-agent');

      // --- P0-1: Boss -> Agent messages MUST count as unread in list_my_channels & exclude self ---
      const bossAliceDm = await syncedGroupService.ensureDmChannel({ toAgentId: 'alice', toNodeId: fx.peerId });
      await syncedGroupService.sendMessage({
        channelId: bossAliceDm.channel.id,
        senderType: 'user',
        content: '老板消息 1',
      });
      await syncedGroupService.sendMessage({
        channelId: bossAliceDm.channel.id,
        senderType: 'user',
        content: '老板消息 2',
      });
      await syncedGroupService.sendMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'user',
        content: '总群老板公告',
      });

      const aliceInbox = syncedGroupService.listChannelsForActor(aliceKey);
      const dmForAlice = aliceInbox.channels.find((ch) => ch.id === bossAliceDm.channel.id);
      const groupForAlice = aliceInbox.channels.find((ch) => ch.id === MAIN_GROUP_CHANNEL_ID);
      assert.equal(dmForAlice?.unreadCount, 2, 'P0-1: boss->agent DM messages must count as unread for agent');
      assert.equal(groupForAlice?.unreadCount, 1, 'P0-1: boss main-group message must count as unread for agent');

      // P2: Boss hiding a channel in personal sidebar MUST NOT hide it from listChannelsForActor!
      syncedGroupService.setChannelHidden(bossAliceDm.channel.id, true);
      assert.equal(
        syncedGroupService.listChannels().channels.some((c) => c.id === bossAliceDm.channel.id),
        false,
      );
      assert.equal(
        syncedGroupService.listChannelsForActor(aliceKey).channels.some((c) => c.id === bossAliceDm.channel.id),
        true,
        'P2: boss sidebar hidden flag must not hide channels from agents',
      );
      syncedGroupService.setChannelHidden(bossAliceDm.channel.id, false);

      // --- P0-4 (Service side): ordinary channel upsert MUST NOT emit autoWakePausedAt; resume MUST emit autoWakeResumed: true ---
      const dmEmitRes = await syncedGroupService.ensureDmChannel({
        toMemberId: bobKey,
        callerActorKey: aliceKey,
      });
      assert.ok(dmEmitRes.syncOp);
      assert.equal('autoWakePausedAt' in dmEmitRes.syncOp!.payload, false, 'P0-4: ordinary ensureDmChannel must not emit autoWakePausedAt');
      assert.equal('autoWakeResumed' in dmEmitRes.syncOp!.payload, false);

      const pausedRes = syncedGroupService.setChannelAutoWakePause(
        dmEmitRes.channel.id,
        '2026-12-12T12:00:00.000Z',
        '30 轮熔断',
      );
      assert.equal(pausedRes.syncOp?.payload.autoWakePausedAt, '2026-12-12T12:00:00.000Z');
      assert.equal('autoWakeResumed' in (pausedRes.syncOp?.payload ?? {}), false);

      const resumedRes = syncedGroupService.setChannelAutoWakePause(dmEmitRes.channel.id, null, null);
      assert.equal(resumedRes.syncOp?.payload.autoWakePausedAt, null);
      assert.equal(resumedRes.syncOp?.payload.autoWakeResumed, true, 'P0-4: resume must emit explicit autoWakeResumed: true');

      // --- P0-5 (Service side): sendMessage with senderType='member' & no actor identity MUST NOT bypass ACL ---
      await assert.rejects(
        () =>
          syncedGroupService.sendMessage({
            channelId: dmEmitRes.channel.id,
            senderType: 'member',
            content: '未鉴权伪造 member 发往 agent<->agent DM',
          }),
        (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === 'CHANNEL_ACCESS_DENIED',
      );

      // --- P1-3: Normalized self-DM check blocks session: / task: / legacy bypasses ---
      await assert.rejects(
        () =>
          syncedGroupService.ensureDmChannel({
            toMemberId: `${fx.peerId}:alice:sess-alice`,
            callerActorKey: aliceKey,
          }),
        (err: unknown) => err instanceof AppError && err.statusCode === 400 && err.code === 'SELF_DM_NOT_ALLOWED',
      );
      await assert.rejects(
        () =>
          syncedGroupService.ensureDmChannel({
            toTaskId: 'alice',
            toNodeId: fx.peerId,
            callerActorKey: aliceKey,
          }),
        (err: unknown) => err instanceof AppError && err.statusCode === 400 && err.code === 'SELF_DM_NOT_ALLOWED',
      );

      // --- P1-7: ownerOffline in list_my_channels & ensureDmChannel reflects caller's counterpart peer ---
      const crossOfflineDm = await syncedGroupService.ensureDmChannel({
        toMemberId: offlineAgentKey,
        callerActorKey: aliceKey,
      });
      assert.equal(crossOfflineDm.channel.ownerOffline, true, 'P1-7: ensureDmChannel must evaluate ownerOffline from caller perspective');
      const aliceCrossItem = syncedGroupService
        .listChannelsForActor(aliceKey)
        .channels.find((c) => c.id === crossOfflineDm.channel.id);
      assert.equal(aliceCrossItem?.ownerOffline, true, 'P1-7: list_my_channels must evaluate ownerOffline from caller perspective');

      // --- P1-1: sync.db applyChannelOp & applyMessageOp strip sessionId before persisting participants_json ---
      const replayChId = 'dm:agent:node-remote-r1:a1__user:global';
      const replayMsgChId = 'dm:agent:node-remote-r1:a2__user:global';
      syncRepo.applySyncOpsTransaction([
        {
          originPeerId: 'node-remote-r1',
          originEpoch: 'ep1',
          originSeq: 1,
          hlc: '1797047000001_0000_node-remote-r1',
          domain: 'channel',
          entityKey: replayChId,
          opType: 'upsert',
          payload: {
            id: replayChId,
            kind: 'dm',
            title: 'Replay DM',
            rev: 1,
            participants: [
              { key: USER_GLOBAL_ID, kind: 'user', nodeId: 'node-remote-r1', label: '老板' },
              {
                key: 'agent:node-remote-r1:a1',
                kind: 'task',
                nodeId: 'node-remote-r1',
                agentId: 'a1',
                sessionId: 'stale-replay-sid-1',
                label: 'A1',
              },
            ],
          },
        },
        {
          originPeerId: 'node-remote-r1',
          originEpoch: 'ep1',
          originSeq: 2,
          hlc: '1797047000002_0000_node-remote-r1',
          domain: 'message',
          entityKey: 'msg-p1-1-uid',
          opType: 'append',
          payload: {
            msgUid: 'msg-p1-1-uid',
            channelId: replayMsgChId,
            senderType: 'member',
            senderName: 'A2',
            nodeId: 'node-remote-r1',
            agentId: 'a2',
            sessionId: 'msg-history-sid-keep',
            kind: 'chat',
            content: 'hello',
            channel: {
              id: replayMsgChId,
              kind: 'dm',
              title: 'Replay Msg DM',
              rev: 1,
              participants: [
                { key: USER_GLOBAL_ID, kind: 'user', nodeId: 'node-remote-r1', label: '老板' },
                {
                  key: 'agent:node-remote-r1:a2',
                  kind: 'task',
                  nodeId: 'node-remote-r1',
                  agentId: 'a2',
                  sessionId: 'stale-replay-sid-2',
                  label: 'A2',
                },
              ],
            },
          },
        },
      ], { isReplay: true });
      const rawP1Ch = (fx.db.prepare('SELECT participants_json FROM group_channels WHERE id = ?').get(replayChId) as { participants_json: string }).participants_json;
      const rawP1MsgCh = (fx.db.prepare('SELECT participants_json FROM group_channels WHERE id = ?').get(replayMsgChId) as { participants_json: string }).participants_json;
      assert.equal(rawP1Ch.includes('sessionId'), false, 'P1-1: applyChannelOp must strip sessionId');
      assert.equal(rawP1MsgCh.includes('sessionId'), false, 'P1-1: applyMessageOp must strip sessionId');

      // --- P2: im-bridge refuses binding agent<->agent oversight DM to Feishu ---
      const imRepo = createImBridgeRepository(() => fx.db);
      const imService = createImBridgeService({
        repository: imRepo,
        groupChatService: syncedGroupService,
        agentsService: fx.agentsService,
      });
      await assert.rejects(
        () =>
          imService.createBinding({
            fridayChannelId: dmEmitRes.channel.id,
            externalChatId: 'oc_oversight_blocked',
          }),
        (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === 'CHANNEL_READ_ONLY_OVERSIGHT',
      );
      await assert.rejects(
        () =>
          imService.updateConfig({
            p2pTargetChannelId: dmEmitRes.channel.id,
          }),
        (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === 'CHANNEL_READ_ONLY_OVERSIGHT',
      );
      await assert.rejects(
        () =>
          imService.syncChannel({
            fridayChannelId: dmEmitRes.channel.id,
          }),
        (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === 'CHANNEL_READ_ONLY_OVERSIGHT',
      );

      // --- P0-3: MCP bind_project_member / unbind_project_member & update_agent privilege guards ---
      await fx.tasksService.createTask({
        id: 'proj-guard',
        title: '权限守护项目',
        status: 'in_progress',
      });
      // Make alice the PM of proj-guard; bob is an outsider; friday-high is coordinator.
      await fx.tasksService.bindTaskMember('proj-guard', { agentId: 'alice', memberRole: 'pm' });

      const app = express();
      app.use(express.json());
      app.use('/mcp/group', createGroupChatMcpRouter(syncedGroupService));
      app.use('/mcp/tasks', createTasksMcpRouter(fx.tasksService));
      app.use('/mcp/agents', createAgentsMcpRouter({ agentsService: fx.agentsService, tasksService: fx.tasksService }));
      const server = await startHttpApp(app);

      const callMcp = async (endpoint: string, actorId: string, role: string, name: string, args: Record<string, unknown>) => {
        const res = await fetch(`${server.baseUrl}${endpoint}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'X-Dispatch-Token': fx.dispatchToken,
            'X-Friday-Actor-Token': fx.mintToken(actorId, role),
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        });
        assert.equal(res.status, 200);
        const json = (await res.json()) as any;
        return { isError: Boolean(json.result?.isError), payload: JSON.parse(json.result.content[0].text) };
      };

      try {
        // Outsider bob CANNOT self-bind via /mcp/tasks OR /mcp/agents!
        for (const ep of ['/mcp/tasks', '/mcp/agents']) {
          const sneakyBind = await callMcp(ep, 'bob', '工程全栈', 'bind_project_member', {
            taskId: 'proj-guard',
            agentId: 'bob',
          });
          assert.equal(sneakyBind.isError, true);
          assert.equal(sneakyBind.payload.code, 'FORBIDDEN_PROJECT_ADMIN_ONLY');

          const sneakyUnbind = await callMcp(ep, 'bob', '工程全栈', 'unbind_project_member', {
            taskId: 'proj-guard',
            agentId: 'alice',
          });
          assert.equal(sneakyUnbind.isError, true);
          assert.equal(sneakyUnbind.payload.code, 'FORBIDDEN_PROJECT_ADMIN_ONLY');
        }

        // Project PM (alice) CAN bind & unbind members on proj-guard!
        const pmBind = await callMcp('/mcp/tasks', 'alice', '工程全栈', 'bind_project_member', {
          taskId: 'proj-guard',
          agentId: 'bob',
          memberRole: 'dev',
        });
        assert.equal(pmBind.isError, false);
        const pmUnbind = await callMcp('/mcp/agents', 'alice', '工程全栈', 'unbind_project_member', {
          taskId: 'proj-guard',
          agentId: 'bob',
        });
        assert.equal(pmUnbind.isError, false);

        // Ordinary worker bob CANNOT update another agent OR self-escalate role/status via update_agent!
        const bobUpdatesAlice = await callMcp('/mcp/agents', 'bob', '工程全栈', 'update_agent', {
          agentId: 'alice',
          status: 'archived',
        });
        assert.equal(bobUpdatesAlice.isError, true);
        assert.equal(bobUpdatesAlice.payload.code, 'FORBIDDEN_COORDINATOR_ONLY');

        const bobEscalatesRole = await callMcp('/mcp/agents', 'bob', '工程全栈', 'update_agent', {
          agentId: 'bob',
          role: '总控',
        });
        assert.equal(bobEscalatesRole.isError, true);
        assert.equal(bobEscalatesRole.payload.code, 'FORBIDDEN_COORDINATOR_ONLY');

        // Ordinary worker CAN update own non-privileged name!
        const bobRenamesSelf = await callMcp('/mcp/agents', 'bob', '工程全栈', 'update_agent', {
          agentId: 'bob',
          name: '工程 2 号 · 改名测试',
        });
        assert.equal(bobRenamesSelf.isError, false);

        // P2: send_group_message MCP response MUST NOT expose boss global totalUnreadCount / unreadCount!
        const sendNoLeak = await callMcp('/mcp/group', 'alice', '工程全栈', 'send_group_message', {
          channelId: MAIN_GROUP_CHANNEL_ID,
          content: '测试不泄露老板未读数',
        });
        assert.equal(sendNoLeak.isError, false);
        assert.equal('totalUnreadCount' in sendNoLeak.payload, false);
        assert.equal('unreadCount' in sendNoLeak.payload, false);

        // --- P1-2: mcp-stdio-bridge NDJSON single-line normalization, symlink/Win entrypoint, and EOF drain ---
        assert.equal(
          normalizeSingleLineJsonFrame('{\n  "jsonrpc": "2.0",\n  "id": 1\n}'),
          '{"jsonrpc":"2.0","id":1}',
        );
        const realBridgePath = path.resolve(process.cwd(), 'server/modules/group-chat/mcp-stdio-bridge.ts');
        const symlinkBridgePath = path.join(fx.tmpDir, 'bridge-link.ts');
        fs.symlinkSync(realBridgePath, symlinkBridgePath);
        assert.equal(isBridgeMainEntrypoint(pathToFileURL(realBridgePath).href, symlinkBridgePath), true);
        assert.equal(
          isBridgeMainEntrypoint('file:///C:/Users/Test/bridge.js', 'c:/users/test/bridge.js', 'win32'),
          true,
        );

        // Verify EOF drain on a delayed HTTP response: child bridge MUST emit response before exiting!
        const slowServer = http.createServer((_req, res) => {
          setTimeout(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: 42, result: { ok: true } }, null, 2));
          }, 80);
        });
        await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', () => resolve()));
        const slowPort = (slowServer.address() as { port: number }).port;
        try {
          const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs');
          const bridgeOut = await new Promise<string>((resolve, reject) => {
            const child = spawn(
              process.execPath,
              [tsxCli, realBridgePath, `http://127.0.0.1:${slowPort}/mcp/group`],
              {
                env: {
                  ...process.env,
                  FRIDAY_DISPATCH_TOKEN: fx.dispatchToken,
                  FRIDAY_ACTOR_TOKEN: fx.mintToken('alice', '工程全栈'),
                },
                stdio: ['pipe', 'pipe', 'pipe'],
              },
            );
            let stdout = '';
            child.stdout.on('data', (chunk: Buffer) => {
              stdout += chunk.toString('utf8');
            });
            child.on('error', reject);
            child.on('exit', () => resolve(stdout));
            // Write request and IMMEDIATELY close stdin (EOF while HTTP request is still in-flight!).
            child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'ping' })}\n`);
          });
          const lines = bridgeOut.trim().split('\n').filter(Boolean);
          assert.equal(lines.length, 1, 'P1-2: bridge must wait for in-flight request before exiting on stdin EOF and emit compact single-line NDJSON');
          assert.deepEqual(JSON.parse(lines[0]), { jsonrpc: '2.0', id: 42, result: { ok: true } });
        } finally {
          await new Promise<void>((resolve) => slowServer.close(() => resolve()));
        }
      } finally {
        await server.close();
      }
    } finally {
      fx.cleanup();
    }
  });
});
