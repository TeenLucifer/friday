import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import {
  ACTOR_API_ROUTES,
  FRIDAY_ACTOR_TOKEN_HEADER,
  FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV,
  isLegacyMcpRegistrationEnabled,
} from '@shared/friday-cli-contract.js';
import { USER_GLOBAL_ID } from '@shared/sync-contract.js';
import { createAgentsRouter, createAgentsService } from '@/modules/agents/index.js';
import {
  authenticateToken,
  authenticateTokenOrLocalDispatch,
  generateToken,
  getOrCreateLocalDispatchToken,
  mintMcpActorToken,
} from '@/modules/auth/index.js';
import { createActorApiRouter } from '@/modules/cli/actor-api.routes.js';
import {
  APP_CONFIG_TABLE_SCHEMA_SQL,
  createGroupChatRepository,
  createWorkbenchAgentsRepository,
  createWorkbenchTasksRepository,
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  SYNC_V3_TABLES_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import {
  createGroupChatRouter,
  createGroupChatService,
} from '@/modules/group-chat/index.js';
import { createTasksService } from '@/modules/tasks/index.js';

type HttpRequestOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  rawBody?: string;
};

async function rawLoopbackRequest(
  port: number,
  reqPath: string,
  options: HttpRequestOptions = {},
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const method = options.method ?? 'GET';
  const payload =
    options.rawBody !== undefined
      ? options.rawBody
      : options.body !== undefined
        ? JSON.stringify(options.body)
        : undefined;
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
    ...(options.headers ?? {}),
  };

  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: Record<string, unknown> = {};
          try {
            parsed = JSON.parse(text) as Record<string, unknown>;
          } catch {
            parsed = {};
          }
          resolve({ status: res.statusCode ?? 0, json: parsed, text });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

async function createTestFixture() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-v370-actor-api-'));
  const workbenchRoot = path.join(tmpDir, 'workbench');
  await fs.mkdir(path.join(workbenchRoot, 'tasks'), { recursive: true });
  await fs.mkdir(path.join(workbenchRoot, 'agents'), { recursive: true });
  await fs.mkdir(path.join(tmpDir, 'assets'), { recursive: true });

  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
  db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
  db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
  db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
  db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
  db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
  db.exec(SYNC_V3_TABLES_SCHEMA_SQL);

  const peerId = 'node-v370-actor-test';
  const nodeName = 'Mac-V370';

  const tasksRepo = createWorkbenchTasksRepository(() => db);
  const agentsRepo = createWorkbenchAgentsRepository(() => db);
  const groupRepo = createGroupChatRepository(() => db);

  let groupChatService!: ReturnType<typeof createGroupChatService>;

  const tasksService = createTasksService({
    workbenchRoot,
    repository: tasksRepo,
    agentsRepository: agentsRepo,
    nodeId: peerId,
    nodeName,
    broadcast: () => undefined,
    ensureWorkbenchProject: () => 'proj-v370',
    resolveRepoProjectId: () => null,
    listAllPtySnapshots: () => [],
    getEnsureProjectGroupChannel: () => (input) => groupChatService.ensureProjectGroupChannel(input),
    getSyncProjectGroupChannel: () => (input) => groupChatService.syncProjectGroupChannel(input),
  });

  const agentsService = createAgentsService({
    workbenchRoot,
    agentsRepository: agentsRepo,
    tasksRepository: tasksRepo,
    nodeId: peerId,
    broadcast: () => undefined,
    listAllPtySnapshots: () => [],
  });

  groupChatService = createGroupChatService({
    repository: groupRepo,
    agentsRepository: agentsRepo,
    tasksService,
    workbenchRoot,
    homeDir: tmpDir,
    assetsDir: path.join(tmpDir, 'assets'),
    getNodeId: () => peerId,
    getNodeName: () => nodeName,
    getUserDisplayName: () => '黄皮耗子',
    isPeerOnline: () => true,
  });

  // Seed coordinator, PM worker, ordinary worker, outsider worker, and archived agent.
  agentsRepo.createAgent({
    id: 'coord-1',
    nodeId: peerId,
    name: '星期五总控',
    isCoordinator: true,
    provider: 'agy',
    sessionId: 'sess-coord-1',
    avatarPokemonId: 493,
    status: 'active',
  });
  agentsRepo.createAgent({
    id: 'pm-1',
    nodeId: peerId,
    name: '项目 PM',
    isCoordinator: false,
    provider: 'agy',
    sessionId: 'sess-pm-1',
    avatarPokemonId: 386,
    status: 'active',
  });
  agentsRepo.createAgent({
    id: 'worker-1',
    nodeId: peerId,
    name: '工程 1 号',
    isCoordinator: false,
    provider: 'agy',
    sessionId: 'sess-worker-1',
    avatarPokemonId: 9,
    status: 'active',
  });
  agentsRepo.createAgent({
    id: 'outsider-1',
    nodeId: peerId,
    name: '局外人',
    isCoordinator: false,
    provider: 'claude',
    sessionId: 'sess-outsider-1',
    avatarPokemonId: 25,
    status: 'active',
  });
  agentsRepo.createAgent({
    id: 'archived-1',
    nodeId: peerId,
    name: '归档成员',
    isCoordinator: false,
    provider: 'codex',
    sessionId: 'sess-archived-1',
    avatarPokemonId: 6,
    status: 'archived',
  });

  const app = express();
  app.use(
    '/actor',
    createActorApiRouter({
      groupChatService,
      tasksService,
      agentsService,
    }),
  );
  // Mount representative `/api/*` routes to verify strict `403 ACTOR_TOKEN_SCOPE_FORBIDDEN` isolation.
  app.use('/api/group', createGroupChatRouter(groupChatService, { workbenchRoot, homeDir: tmpDir }));
  app.use('/api/tasks', authenticateToken, (_req, res) => {
    res.json({ ok: true });
  });
  app.use('/api/agents', authenticateTokenOrLocalDispatch, express.json(), createAgentsRouter(agentsService));
  // Non-actor prefix trap: `/actor-evil/*` must NEVER be treated as actor-scoped.
  app.use('/actor-evil', authenticateTokenOrLocalDispatch, (_req, res) => {
    res.json({ ok: true });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };

  const dispatchSecret = getOrCreateLocalDispatchToken();
  const coordToken = mintMcpActorToken({ peerId, agentId: 'coord-1', isCoordinator: true }, dispatchSecret);
  const pmToken = mintMcpActorToken({ peerId, agentId: 'pm-1', isCoordinator: false }, dispatchSecret);
  const workerToken = mintMcpActorToken({ peerId, agentId: 'worker-1', isCoordinator: false }, dispatchSecret);
  const outsiderToken = mintMcpActorToken({ peerId, agentId: 'outsider-1', isCoordinator: false }, dispatchSecret);
  const archivedToken = mintMcpActorToken({ peerId, agentId: 'archived-1', isCoordinator: false }, dispatchSecret);
  const userJwt = generateToken({ id: 1, username: 'boss' });

  return {
    tmpDir,
    workbenchRoot,
    db,
    peerId,
    port,
    dispatchSecret,
    coordToken,
    pmToken,
    workerToken,
    outsiderToken,
    archivedToken,
    userJwt,
    tasksRepo,
    agentsRepo,
    groupRepo,
    tasksService,
    agentsService,
    groupChatService,
    cleanup: async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
      db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('FRIDAY v3.7.0 Phase 1: /actor/* loopback HTTP API & security boundaries', () => {
  it('enforces strict loopback Host/Origin/X-Forwarded-For, mandatory Actor Token, /api/* scope isolation (403), zero deletion routes, and legacy MCP opt-in flag', async () => {
    // 1. Legacy MCP registration flag defaults strictly OFF unless === '1'.
    assert.equal(isLegacyMcpRegistrationEnabled({}), false);
    assert.equal(isLegacyMcpRegistrationEnabled({ [FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV]: '0' }), false);
    assert.equal(isLegacyMcpRegistrationEnabled({ [FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV]: 'true' }), false);
    assert.equal(isLegacyMcpRegistrationEnabled({ [FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV]: '1' }), true);

    // Verify server/index.ts gates registerLocalMcpClients behind isLegacyMcpRegistrationEnabled.
    const serverIndexPath = path.resolve(import.meta.dirname, '../../../index.ts');
    const serverIndexSource = await fs.readFile(serverIndexPath, 'utf8');
    assert.match(serverIndexSource, /isLegacyMcpRegistrationEnabled\(process\.env\)/);
    assert.match(serverIndexSource, /app\.use\('\/actor',\s*actorApiRouter\)/);

    const fx = await createTestFixture();
    try {
      // 2. Missing actor token (unauthenticated, bare dispatch token, bare JWT) -> 401 MISSING_ACTOR_IDENTITY.
      const unauthRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.tasks);
      assert.equal(unauthRes.status, 401);
      assert.equal(unauthRes.json.ok, false);

      const dispatchOnlyRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.tasks, {
        headers: { 'X-Dispatch-Token': fx.dispatchSecret },
      });
      assert.equal(dispatchOnlyRes.status, 401);
      assert.equal(dispatchOnlyRes.json.ok, false);
      assert.equal(dispatchOnlyRes.json.code, 'MISSING_ACTOR_IDENTITY');

      const jwtOnlyRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.tasks, {
        headers: { Authorization: `Bearer ${fx.userJwt}` },
      });
      assert.equal(jwtOnlyRes.status, 401);
      assert.equal(jwtOnlyRes.json.ok, false);
      assert.equal(jwtOnlyRes.json.code, 'MISSING_ACTOR_IDENTITY');

      // 3. Tampered actor token -> 401 INVALID_ACTOR_TOKEN.
      const tamperedToken = `${fx.workerToken.slice(0, -4)}AAAA`;
      const tamperedRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.tasks, {
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: tamperedToken },
      });
      assert.equal(tamperedRes.status, 401);
      assert.equal(tamperedRes.json.ok, false);
      assert.equal(tamperedRes.json.code, 'INVALID_ACTOR_TOKEN');

      // 4. DNS rebinding / non-loopback Host -> 403 HOST_FORBIDDEN.
      const badHostRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.tasks, {
        headers: {
          Host: 'evil.example.com:3001',
          [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken,
        },
      });
      assert.equal(badHostRes.status, 403);
      assert.equal(badHostRes.json.ok, false);
      assert.equal(badHostRes.json.code, 'HOST_FORBIDDEN');

      // 5. Cross-site Origin -> 403 ORIGIN_FORBIDDEN.
      const badOriginRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.tasks, {
        headers: {
          Origin: 'https://evil.example.com',
          [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken,
        },
      });
      assert.equal(badOriginRes.status, 403);
      assert.equal(badOriginRes.json.ok, false);
      assert.equal(badOriginRes.json.code, 'ORIGIN_FORBIDDEN');

      // 6. X-Forwarded-For -> 401 ACTOR_TOKEN_FORBIDDEN.
      const forwardedRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.tasks, {
        headers: {
          'X-Forwarded-For': '10.0.0.42',
          [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken,
        },
      });
      assert.equal(forwardedRes.status, 401);
      assert.equal(forwardedRes.json.ok, false);
      assert.equal(forwardedRes.json.code, 'ACTOR_TOKEN_FORBIDDEN');

      // 7. Strict domain scope isolation: FRIDAY_ACTOR_TOKEN MUST still be rejected on `/api/*` & `/actor-evil/*` with 403 ACTOR_TOKEN_SCOPE_FORBIDDEN.
      for (const apiPath of ['/api/tasks', '/api/agents', '/api/group/channels', '/actor-evil/probe']) {
        const headerBlocked = await rawLoopbackRequest(fx.port, apiPath, {
          headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.coordToken },
        });
        assert.equal(headerBlocked.status, 403, `Expected 403 on ${apiPath} via X-Friday-Actor-Token`);
        assert.equal(headerBlocked.json.code, 'ACTOR_TOKEN_SCOPE_FORBIDDEN');

        const bearerBlocked = await rawLoopbackRequest(fx.port, apiPath, {
          headers: { Authorization: `Bearer ${fx.coordToken}` },
        });
        assert.equal(bearerBlocked.status, 403, `Expected 403 on ${apiPath} via Bearer fmat1`);
        assert.equal(bearerBlocked.json.code, 'ACTOR_TOKEN_SCOPE_FORBIDDEN');
      }

      // 8. Zero deletion routes exposed under `/actor/*` (task/agent DELETE -> 404 & record stays intact).
      const createdTask = await fx.tasksService.createTask({
        id: 'proj-no-delete',
        title: '禁止删除项目',
      });
      const deleteTaskRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.taskById(createdTask.id), {
        method: 'DELETE',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.coordToken },
      });
      assert.equal(deleteTaskRes.status, 404);
      assert.equal(deleteTaskRes.json.ok, false);
      assert.equal(deleteTaskRes.json.code, 'ACTOR_ENDPOINT_NOT_FOUND');
      assert.ok(await fx.tasksService.readTask(createdTask.id), 'Task must remain intact after DELETE /actor/tasks/:id');

      const deleteAgentRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.agentById('worker-1'), {
        method: 'DELETE',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.coordToken },
      });
      assert.equal(deleteAgentRes.status, 404);
      assert.equal(deleteAgentRes.json.ok, false);
      assert.equal(deleteAgentRes.json.code, 'ACTOR_ENDPOINT_NOT_FOUND');
      assert.ok(await fx.agentsService.getAgent('worker-1'), 'Agent must remain intact after DELETE /actor/agents/:id');

      // 9. Error responses strictly redact any embedded `fmat1.*` tokens.
      const leakProbeRes = await rawLoopbackRequest(fx.port, `/actor/unknown/${fx.workerToken}`, {
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
      });
      assert.equal(leakProbeRes.status, 404);
      assert.equal(leakProbeRes.text.includes(fx.workerToken), false);
      assert.ok(leakProbeRes.text.includes('fmat1.[REDACTED]'));
    } finally {
      await fx.cleanup();
    }
  });

  it('supports all 4 /actor/chat/* endpoints with ACL, anti-spoofing, deliveryMode, pagination, and channel-scoped member filtering', async () => {
    const fx = await createTestFixture();
    try {
      const { channel: projCh } = fx.groupChatService.ensureProjectGroupChannel({
        projectId: 'proj-chat-1',
        projectNodeId: fx.peerId,
        projectTitle: 'CLI 联调项目群',
        members: [
          { agentNodeId: fx.peerId, agentId: 'coord-1', name: '星期五总控', memberRole: 'member' },
          { agentNodeId: fx.peerId, agentId: 'pm-1', name: '项目 PM', memberRole: 'pm' },
          { agentNodeId: fx.peerId, agentId: 'worker-1', name: '工程 1 号', memberRole: 'member' },
        ],
        announceOnCreate: false,
      });
      const { channel: archivedCh } = fx.groupChatService.ensureProjectGroupChannel({
        projectId: 'proj-chat-archived',
        projectNodeId: fx.peerId,
        projectTitle: '已归档群',
        projectStatus: 'archived',
        members: [
          { agentNodeId: fx.peerId, agentId: 'worker-1', name: '工程 1 号', memberRole: 'member' },
        ],
        announceOnCreate: false,
      });

      // 1. POST /actor/chat/send: worker sends action message & status message; spoofing & non-member writes rejected.
      const spoofRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.chatSend, {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
        body: {
          channelId: projCh.id,
          agentId: 'coord-1',
          content: '试图伪造总控身份',
        },
      });
      assert.equal(spoofRes.status, 403);
      assert.equal(spoofRes.json.code, 'ACTOR_IDENTITY_MISMATCH');

      const outsiderSendRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.chatSend, {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.outsiderToken },
        body: {
          channelId: projCh.id,
          content: '非成员越权发消息',
        },
      });
      assert.equal(outsiderSendRes.status, 403);
      assert.equal(outsiderSendRes.json.code, 'CHANNEL_ACCESS_DENIED');

      const sendActionRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.chatSend, {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
        body: {
          channelId: projCh.id,
          content: '第一条 CLI 联调消息',
          mentions: [`agent:${fx.peerId}:pm-1`],
          clientMsgId: 'cli-msg-dedup-001',
          sessionId: 'sess-worker-1',
        },
      });
      assert.equal(sendActionRes.status, 200);
      assert.equal(sendActionRes.json.ok, true);
      assert.equal(sendActionRes.json.channelId, projCh.id);
      assert.equal(sendActionRes.json.deduplicated, false);

      // Idempotent retry with same clientMsgId -> deduplicated: true.
      const dedupRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.chatSend, {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
        body: {
          channelId: projCh.id,
          content: '第一条 CLI 联调消息',
          mentions: [`agent:${fx.peerId}:pm-1`],
          clientMsgId: 'cli-msg-dedup-001',
        },
      });
      assert.equal(dedupRes.status, 200);
      assert.equal(dedupRes.json.deduplicated, true);

      // deliveryMode="status" preserved.
      const sendStatusRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.chatSend, {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.pmToken },
        body: {
          channelId: projCh.id,
          content: '仅同步状态播报',
          deliveryMode: 'status',
        },
      });
      assert.equal(sendStatusRes.status, 200);
      assert.equal((sendStatusRes.json.message as { deliveryMode?: string }).deliveryMode, 'status');

      // 2. GET /actor/chat/messages: read without markRead keeps unread, read with markRead advances ONLY caller cursor (never user:global).
      const outsiderReadRes = await rawLoopbackRequest(
        fx.port,
        `${ACTOR_API_ROUTES.chatMessages}?channelId=${encodeURIComponent(projCh.id)}`,
        { headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.outsiderToken } },
      );
      assert.equal(outsiderReadRes.status, 403);
      assert.equal(outsiderReadRes.json.code, 'CHANNEL_ACCESS_DENIED');

      // Send one more message from worker-1 so pm-1 has a newer unread message to test markRead=0 vs markRead=1.
      const sendFollowupRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.chatSend, {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
        body: {
          channelId: projCh.id,
          content: '第三条未读追问消息',
        },
      });
      assert.equal(sendFollowupRes.status, 200);
      const followupSortKey = (sendFollowupRes.json.message as { sortKey: string }).sortKey;
      const pmCursorBeforePeek = fx.groupRepo.getCursor(`agent:${fx.peerId}:pm-1`, projCh.id).lastReadSortKey;
      assert.notEqual(pmCursorBeforePeek, followupSortKey);

      const peekRes = await rawLoopbackRequest(
        fx.port,
        `${ACTOR_API_ROUTES.chatMessages}?channelId=${encodeURIComponent(projCh.id)}&limit=1&markRead=0`,
        { headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.pmToken } },
      );
      assert.equal(peekRes.status, 200);
      assert.equal(peekRes.json.ok, true);
      assert.equal((peekRes.json.messages as unknown[]).length, 1);
      assert.equal(peekRes.json.hasMoreBefore, true);
      assert.ok(typeof peekRes.json.nextAfterCursor === 'string' && peekRes.json.nextAfterCursor.length > 0);
      const pmCursorAfterPeek = fx.groupRepo.getCursor(`agent:${fx.peerId}:pm-1`, projCh.id).lastReadSortKey;
      assert.equal(pmCursorAfterPeek, pmCursorBeforePeek, 'markRead=0 must NOT advance caller cursor');

      const readAllRes = await rawLoopbackRequest(
        fx.port,
        `${ACTOR_API_ROUTES.chatMessages}?channelId=${encodeURIComponent(projCh.id)}&limit=10`,
        { headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.pmToken } },
      );
      assert.equal(readAllRes.status, 200);
      assert.equal((readAllRes.json.messages as unknown[]).length, 3);
      const pmCursorAfter = fx.groupRepo.getCursor(`agent:${fx.peerId}:pm-1`, projCh.id);
      assert.equal(pmCursorAfter.lastReadSortKey, followupSortKey);
      // Boss cursor MUST remain untouched!
      assert.equal(fx.groupRepo.getCursor(USER_GLOBAL_ID, projCh.id).lastReadSortKey, '');

      // 3. GET /actor/chat/channels: scoped to actor + includeArchived / includeHidden filters.
      fx.groupChatService.setChannelHidden(projCh.id, true);
      const hiddenFilteredRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.chatChannels, {
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
      });
      assert.equal(hiddenFilteredRes.status, 200);
      assert.equal(hiddenFilteredRes.json.ok, true);
      const defaultIds = (hiddenFilteredRes.json.channels as Array<{ id: string }>).map((c) => c.id);
      assert.equal(defaultIds.includes(projCh.id), false);
      assert.equal(defaultIds.includes(archivedCh.id), false);

      const allChannelsRes = await rawLoopbackRequest(
        fx.port,
        `${ACTOR_API_ROUTES.chatChannels}?includeArchived=1&includeHidden=1`,
        { headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken } },
      );
      assert.equal(allChannelsRes.status, 200);
      const allIds = (allChannelsRes.json.channels as Array<{ id: string }>).map((c) => c.id);
      assert.equal(allIds.includes(projCh.id), true);
      assert.equal(allIds.includes(archivedCh.id), true);
      assert.equal(allChannelsRes.json.total, allIds.length);
      fx.groupChatService.setChannelHidden(projCh.id, false);

      // 4. GET /actor/chat/members: channel filter + ACL + includeArchived.
      const outsiderMembersRes = await rawLoopbackRequest(
        fx.port,
        `${ACTOR_API_ROUTES.chatMembers}?channelId=${encodeURIComponent(projCh.id)}`,
        { headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.outsiderToken } },
      );
      assert.equal(outsiderMembersRes.status, 403);
      assert.equal(outsiderMembersRes.json.code, 'CHANNEL_ACCESS_DENIED');

      const projMembersRes = await rawLoopbackRequest(
        fx.port,
        `${ACTOR_API_ROUTES.chatMembers}?channelId=${encodeURIComponent(projCh.id)}`,
        { headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken } },
      );
      assert.equal(projMembersRes.status, 200);
      assert.equal(projMembersRes.json.ok, true);
      const projMemberIds = (projMembersRes.json.members as Array<{ agentId: string }>).map((m) => m.agentId);
      assert.equal(projMemberIds.includes('pm-1'), true);
      assert.equal(projMemberIds.includes('worker-1'), true);
      assert.equal(projMemberIds.includes('outsider-1'), false);

      const globalMembersNoArch = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.chatMembers, {
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
      });
      const noArchIds = (globalMembersNoArch.json.members as Array<{ agentId: string }>).map((m) => m.agentId);
      assert.equal(noArchIds.includes('archived-1'), false);

      const globalMembersWithArch = await rawLoopbackRequest(
        fx.port,
        `${ACTOR_API_ROUTES.chatMembers}?includeArchived=1`,
        { headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken } },
      );
      const withArchIds = (globalMembersWithArch.json.members as Array<{ agentId: string }>).map((m) => m.agentId);
      assert.equal(withArchIds.includes('archived-1'), true);
    } finally {
      await fx.cleanup();
    }
  });

  it('supports all 7 /actor/tasks/* endpoints and all 4 /actor/agents/* endpoints with full privilege guardrails', async () => {
    const fx = await createTestFixture();
    try {
      // 1. POST /actor/tasks: worker cannot create top-level task, cannot spoof callerTaskId; coordinator can.
      const workerTopLevelRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.tasks, {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
        body: { title: '非法顶层项目' },
      });
      assert.equal(workerTopLevelRes.status, 403);
      assert.equal(workerTopLevelRes.json.code, 'PARENT_TASK_REQUIRED');

      const workerSpoofTaskRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.tasks, {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
        body: { title: '伪造总控任务', callerTaskId: '_friday' },
      });
      assert.equal(workerSpoofTaskRes.status, 403);
      assert.equal(workerSpoofTaskRes.json.code, 'ACTOR_IDENTITY_MISMATCH');

      const coordCreateProjectRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.tasks, {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.coordToken },
        body: {
          id: 'proj-cli-demo',
          title: 'CLI 看板项目',
          priority: 'high',
          description: '验证全部 /actor/tasks/* 接口',
          members: [{ agentId: 'pm-1', memberRole: 'pm' }],
        },
      });
      assert.equal(coordCreateProjectRes.status, 201);
      assert.equal(coordCreateProjectRes.json.ok, true);
      assert.equal((coordCreateProjectRes.json.task as { id: string }).id, 'proj-cli-demo');

      // Worker CAN create a 1-level subtask with parentId.
      const workerSubtaskRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.tasks, {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
        body: {
          id: 'sub-cli-1',
          title: '子任务 1',
          parentId: 'proj-cli-demo',
          status: 'in_progress',
          assigneeAgentId: 'worker-1',
        },
      });
      assert.equal(workerSubtaskRes.status, 201);
      assert.equal((workerSubtaskRes.json.task as { parentId: string }).parentId, 'proj-cli-demo');

      // 2. GET /actor/tasks & GET /actor/tasks/:taskId.
      const listTopRes = await rawLoopbackRequest(fx.port, `${ACTOR_API_ROUTES.tasks}?parentId=null`, {
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
      });
      assert.equal(listTopRes.status, 200);
      assert.equal(listTopRes.json.ok, true);
      assert.equal((listTopRes.json.tasks as Array<{ id: string }>).some((t) => t.id === 'proj-cli-demo'), true);
      assert.equal((listTopRes.json.tasks as Array<{ id: string }>).some((t) => t.id === 'sub-cli-1'), false);

      const getTaskRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.taskById('proj-cli-demo'), {
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
      });
      assert.equal(getTaskRes.status, 200);
      assert.equal((getTaskRes.json.subtasks as Array<{ id: string }>).length, 1);

      const missingTaskRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.taskById('nonexistent-task'), {
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
      });
      assert.equal(missingTaskRes.status, 404);
      assert.equal(missingTaskRes.json.code, 'TASK_NOT_FOUND');

      // 3. PATCH /actor/tasks/:taskId & POST /actor/tasks/:taskId/artifacts.
      const patchTaskRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.taskById('sub-cli-1'), {
        method: 'PATCH',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
        body: { status: 'in_review', assigneeAgentId: null },
      });
      assert.equal(patchTaskRes.status, 200);
      const patchedTask = patchTaskRes.json.task as { status: string; assigneeAgentId: string | null };
      assert.equal(patchedTask.status, 'in_review');
      assert.equal(patchedTask.assigneeAgentId, null);

      const attachRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.taskArtifacts('sub-cli-1'), {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
        body: { path: 'reports/v370/PHASE1_CLI_SPEC.md', label: 'Phase 1 契约' },
      });
      assert.equal(attachRes.status, 200);
      assert.equal(attachRes.json.ok, true);
      assert.ok(attachRes.json.artifact);

      // 4. POST /actor/tasks/:taskId/members & DELETE /actor/tasks/:taskId/members/:agentId.
      // Ordinary non-PM worker is denied; PM and Coordinator are allowed; archived actor denied; spoofed callerSessionId denied.
      const workerBindRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.taskMembers('proj-cli-demo'), {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
        body: { agentId: 'outsider-1', memberRole: 'member' },
      });
      assert.equal(workerBindRes.status, 403);
      assert.equal(workerBindRes.json.code, 'FORBIDDEN_PROJECT_ADMIN_ONLY');

      const pmSpoofSessionRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.taskMembers('proj-cli-demo'), {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.pmToken },
        body: { agentId: 'worker-1', memberRole: 'dev', callerSessionId: 'sess-coord-1' },
      });
      assert.equal(pmSpoofSessionRes.status, 403);
      assert.equal(pmSpoofSessionRes.json.code, 'ACTOR_IDENTITY_MISMATCH');

      const pmBindRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.taskMembers('proj-cli-demo'), {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.pmToken },
        body: { agentId: 'worker-1', memberRole: 'dev' },
      });
      assert.equal(pmBindRes.status, 200);
      assert.equal(pmBindRes.json.ok, true);

      const workerUnbindRes = await rawLoopbackRequest(
        fx.port,
        ACTOR_API_ROUTES.taskMemberById('proj-cli-demo', 'worker-1'),
        {
          method: 'DELETE',
          headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
        },
      );
      assert.equal(workerUnbindRes.status, 403);
      assert.equal(workerUnbindRes.json.code, 'FORBIDDEN_PROJECT_ADMIN_ONLY');

      const pmUnbindRes = await rawLoopbackRequest(
        fx.port,
        ACTOR_API_ROUTES.taskMemberById('proj-cli-demo', 'worker-1'),
        {
          method: 'DELETE',
          headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.pmToken },
        },
      );
      assert.equal(pmUnbindRes.status, 200);
      assert.equal(pmUnbindRes.json.removed, true);

      // Archived actor cannot bind members even if bound as PM before archiving.
      await fx.tasksService.bindTaskMember('proj-cli-demo', { agentId: 'archived-1', memberRole: 'pm' });
      const archivedBindRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.taskMembers('proj-cli-demo'), {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.archivedToken },
        body: { agentId: 'outsider-1', memberRole: 'member' },
      });
      assert.equal(archivedBindRes.status, 403);
      assert.equal(archivedBindRes.json.code, 'FORBIDDEN_PROJECT_ADMIN_ONLY');

      // 5. GET /actor/agents & GET /actor/agents/:agentId.
      const listAgentsRes = await rawLoopbackRequest(fx.port, `${ACTOR_API_ROUTES.agents}?scope=local`, {
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
      });
      assert.equal(listAgentsRes.status, 200);
      assert.equal(listAgentsRes.json.ok, true);
      const activeIds = (listAgentsRes.json.agents as Array<{ id: string }>).map((a) => a.id);
      assert.equal(activeIds.includes('worker-1'), true);
      assert.equal(activeIds.includes('archived-1'), false);

      const listArchivedAgentsRes = await rawLoopbackRequest(
        fx.port,
        `${ACTOR_API_ROUTES.agents}?status=archived`,
        { headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken } },
      );
      assert.equal(listArchivedAgentsRes.status, 200);
      const archivedIds = (listArchivedAgentsRes.json.agents as Array<{ id: string }>).map((a) => a.id);
      assert.deepEqual(archivedIds, ['archived-1']);

      const getAgentRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.agentById('worker-1'), {
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
      });
      assert.equal(getAgentRes.status, 200);
      assert.equal((getAgentRes.json.agent as { id: string }).id, 'worker-1');

      const missingAgentRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.agentById('no-such-agent'), {
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
      });
      assert.equal(missingAgentRes.status, 404);
      assert.equal(missingAgentRes.json.code, 'AGENT_NOT_FOUND');

      // 6. POST /actor/agents: strictly coordinator-only.
      const workerCreateAgentRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.agents, {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
        body: { name: '非法自建员工', provider: 'agy' },
      });
      assert.equal(workerCreateAgentRes.status, 403);
      assert.equal(workerCreateAgentRes.json.code, 'FORBIDDEN_COORDINATOR_ONLY');

      const coordSpoofSessionRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.agents, {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.coordToken },
        body: { name: '会话伪造员工', callerSessionId: 'sess-worker-1' },
      });
      assert.equal(coordSpoofSessionRes.status, 403);
      assert.equal(coordSpoofSessionRes.json.code, 'ACTOR_IDENTITY_MISMATCH');

      const coordCreateAgentRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.agents, {
        method: 'POST',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.coordToken },
        body: {
          id: 'new-cli-eng',
          name: 'CLI 新员工',
          provider: 'claude',
          avatarPokemonId: 133,
          persona: '擅长 CLI 协议与鉴权边界测试',
        },
      });
      assert.equal(coordCreateAgentRes.status, 201);
      assert.equal(coordCreateAgentRes.json.ok, true);
      const createdAgent = coordCreateAgentRes.json.agent as { id: string; workspaceDir: string };
      assert.equal(createdAgent.id, 'new-cli-eng');
      const agentsMd = await fs.readFile(path.join(createdAgent.workspaceDir, 'AGENTS.md'), 'utf8');
      assert.match(agentsMd, /擅长 CLI 协议与鉴权边界测试/);

      // 7. PATCH /actor/agents/:agentId: worker can update own non-privileged name/everstone only; coordinator can update any field.
      const selfRenameRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.agentById('worker-1'), {
        method: 'PATCH',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
        body: { name: '水箭龟 1 号', everstone: true },
      });
      assert.equal(selfRenameRes.status, 200);
      assert.equal((selfRenameRes.json.agent as { name: string }).name, '水箭龟 1 号');

      const otherAgentPatchRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.agentById('pm-1'), {
        method: 'PATCH',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
        body: { name: '越权改名' },
      });
      assert.equal(otherAgentPatchRes.status, 403);
      assert.equal(otherAgentPatchRes.json.code, 'FORBIDDEN_COORDINATOR_ONLY');

      const selfPrivilegedPatchRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.agentById('worker-1'), {
        method: 'PATCH',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.workerToken },
        body: { status: 'archived' },
      });
      assert.equal(selfPrivilegedPatchRes.status, 403);
      assert.equal(selfPrivilegedPatchRes.json.code, 'FORBIDDEN_COORDINATOR_ONLY');

      const coordPatchRes = await rawLoopbackRequest(fx.port, ACTOR_API_ROUTES.agentById('new-cli-eng'), {
        method: 'PATCH',
        headers: { [FRIDAY_ACTOR_TOKEN_HEADER]: fx.coordToken },
        body: { name: 'CLI 归档员工', status: 'archived' },
      });
      assert.equal(coordPatchRes.status, 200);
      assert.equal((coordPatchRes.json.agent as { status: string }).status, 'archived');
    } finally {
      await fx.cleanup();
    }
  });
});
