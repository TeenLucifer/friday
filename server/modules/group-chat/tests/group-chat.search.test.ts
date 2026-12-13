import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import {
  getOrCreateLocalDispatchToken,
  getOrCreateNodeToken,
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
} from '@/modules/database/index.js';
import { createDeliveryConfirmationManager } from '@/modules/group-chat/delivery-confirmation.js';
import { createGroupChatRouter } from '@/modules/group-chat/group-chat.routes.js';
import { createGroupChatService } from '@/modules/group-chat/group-chat.service.js';

function setupGroupChatSearchFixture() {
  const db = new Database(':memory:');
  db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
  db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
  db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
  db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
  db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
  db.exec(SYNC_V3_TABLES_SCHEMA_SQL);

  const repository = createGroupChatRepository(() => db);
  const agentsRepository = createWorkbenchAgentsRepository(() => db);
  const service = createGroupChatService({
    repository,
    agentsRepository,
    getNodeId: () => 'node-mac',
    getNodeName: () => 'Mac-Test',
    listRemoteNodes: () => [
      {
        id: 'node-win',
        peerId: 'node-win',
        name: 'Win-Offline',
        url: 'https://10.0.0.2:3443',
        token: 'tok',
        insecureTls: false,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
  });

  return { db, repository, service };
}

async function startServer(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((res) => server.close(() => res())),
      });
    });
  });
}

describe('v3.3.0 Group Chat History Search & aroundMsgUid Context Window', () => {
  it('escapes SQL LIKE wildcards (%, _, \\), supports image/file/sender/time filters, enforces ACL & excludes soft-deleted channels', async () => {
    const { db, repository, service } = setupGroupChatSearchFixture();
    try {
      repository.ensureDefaultGroupChannel();

      // Active project channel on offline paired node (MUST be searchable read-only)
      repository.upsertChannel({
        id: 'project:archived-1',
        kind: 'group',
        title: '归档项目群',
        projectNodeId: 'node-win',
        projectId: 'proj-archived',
        projectStatus: 'archived',
        participants: [{ key: 'user:global', kind: 'user', nodeId: 'node-mac', label: '老板' }],
      });

      // Soft-deleted channel (MUST be excluded from search!)
      repository.upsertChannel({
        id: 'project:deleted-1',
        kind: 'group',
        title: '已删项目群',
        projectNodeId: 'node-mac',
        projectId: 'proj-deleted',
        participants: [{ key: 'user:global', kind: 'user', nodeId: 'node-mac', label: '老板' }],
      });
      db.prepare("UPDATE group_channels SET deleted_at = '2026-12-10T00:00:00.000Z' WHERE id = 'project:deleted-1'").run();

      // Unpaired orphan node channel (MUST be excluded!)
      repository.upsertChannel({
        id: 'project:orphan-1',
        kind: 'group',
        title: '未配对节点群',
        projectNodeId: 'node-unpaired-ghost',
        projectId: 'proj-ghost',
        participants: [],
      });

      // Seed messages
      repository.insertMessage({
        msgUid: 'm-percent',
        channelId: 'group',
        senderType: 'member',
        senderName: '工程 3 号',
        agentId: 'eng-3',
        kind: 'chat',
        content: '进度已达 100% 完成，覆盖率 99_percent，路径 C:\\temp\\log',
        createdAt: '2026-12-10T10:00:00.000Z',
      });
      repository.insertMessage({
        msgUid: 'm-plain',
        channelId: 'group',
        senderType: 'member',
        senderName: '工程 1 号',
        agentId: 'eng-1',
        kind: 'chat',
        content: '普通文本 1000 条记录与 99Xpercent 测试',
        createdAt: '2026-12-10T11:00:00.000Z',
      });
      repository.insertMessage({
        msgUid: 'm-img',
        channelId: 'group',
        senderType: 'member',
        senderName: '验收1号',
        agentId: 'qa-1',
        kind: 'chat',
        content: '附上验收截图',
        attachments: [{ kind: 'image', filename: 'gate1.png', name: 'gate1.png', url: '/api/assets/gate1.png' }],
        createdAt: '2026-12-11T10:00:00.000Z',
      });
      repository.insertMessage({
        msgUid: 'm-file',
        channelId: 'group',
        senderType: 'member',
        senderName: '验收1号',
        agentId: 'qa-1',
        kind: 'chat',
        content: '附上审计报告',
        artifacts: ['/tmp/V330_CODE_REVIEW.md'],
        createdAt: '2026-12-11T12:00:00.000Z',
      });
      repository.insertMessage({
        msgUid: 'm-archived-hit',
        channelId: 'project:archived-1',
        senderType: 'owner',
        senderName: '阿尔宙斯',
        agentId: 'friday-high',
        kind: 'chat',
        content: '离线归档群的 100% 里程碑记录',
        createdAt: '2026-12-12T08:00:00.000Z',
      });
      repository.insertMessage({
        msgUid: 'm-deleted-hit',
        channelId: 'project:deleted-1',
        senderType: 'owner',
        senderName: '阿尔宙斯',
        kind: 'chat',
        content: '已删群 100% 秘密记录',
        createdAt: '2026-12-12T09:00:00.000Z',
      });
      repository.insertMessage({
        msgUid: 'm-orphan-hit',
        channelId: 'project:orphan-1',
        senderType: 'owner',
        senderName: '幽灵节点',
        kind: 'chat',
        content: '未配对节点 100% 记录',
        createdAt: '2026-12-12T09:30:00.000Z',
      });

      // 1. SQL LIKE wildcard escaping: `100%` must match literal `100%`, NOT `1000`
      const pctRes = service.searchMessages({ q: '100%' });
      assert.equal(pctRes.ok, true);
      const pctUids = pctRes.items.map((m) => m.msgUid);
      assert.deepEqual(pctUids, ['m-archived-hit', 'm-percent']);
      assert.equal(pctRes.total, 2);
      assert.equal(pctRes.channelSummary.length, 2);
      assert.equal(pctRes.channelSummary[0].channelId, 'project:archived-1');
      assert.equal(pctRes.channelSummary[0].matchCount, 1);
      assert.ok(pctRes.channelSummary[0].latestPreview.includes('100% 里程碑记录'));
      assert.equal(pctRes.channelSummary[0].latestCreatedAt, '2026-12-12T08:00:00.000Z');

      // Underscore `_` must be literal, NOT wildcard matching `99Xpercent`
      const underRes = service.searchMessages({ q: '99_percent' });
      assert.deepEqual(underRes.items.map((m) => m.msgUid), ['m-percent']);

      // Backslash `\` must be literal
      const slashRes = service.searchMessages({ q: 'C:\\temp' });
      assert.deepEqual(slashRes.items.map((m) => m.msgUid), ['m-percent']);

      // 2. Media kind filtering (`image` vs `file`) works even without keyword `q`
      const imgRes = service.searchMessages({ channelId: 'group', kind: 'image' });
      assert.deepEqual(imgRes.items.map((m) => m.msgUid), ['m-img']);

      const fileRes = service.searchMessages({ channelId: 'group', kind: 'file' });
      assert.deepEqual(fileRes.items.map((m) => m.msgUid), ['m-file']);

      // 3. Sender + time range filter
      const senderRes = service.searchMessages({
        channelId: 'group',
        sender: '验收1号',
        from: '2026-12-11T11:00:00.000Z',
      });
      assert.deepEqual(senderRes.items.map((m) => m.msgUid), ['m-file']);

      // 4. Empty query without filter throws 400 INVALID_SEARCH_QUERY
      assert.throws(
        () => service.searchMessages({ q: '   ' }),
        (err: { code?: string; statusCode?: number }) =>
          err.code === 'INVALID_SEARCH_QUERY' && err.statusCode === 400,
      );

      // R2-P1-4: aroundMsgUid MUST reject soft-deleted channels (404) and unpaired peer channels (403)
      assert.throws(
        () => service.readMessages({ channelId: 'project:deleted-1', aroundMsgUid: 'm-deleted-hit', limit: 5 }),
        (err: { code?: string; statusCode?: number }) => err.statusCode === 404 && err.code === 'CHANNEL_NOT_FOUND',
      );
      assert.throws(
        () => service.readMessages({ channelId: 'project:orphan-1', aroundMsgUid: 'm-orphan-hit', limit: 5 }),
        (err: { code?: string; statusCode?: number }) => err.statusCode === 403 && err.code === 'CHANNEL_ACCESS_DENIED',
      );

      // 5. Agent ACL check: non-participant agent cannot search another private DM
      repository.upsertChannel({
        id: 'dm:agent:node-mac:eng-1__user:global',
        kind: 'dm',
        title: '私聊',
        participants: [
          { key: 'agent:node-mac:eng-1', kind: 'task', nodeId: 'node-mac', agentId: 'eng-1', label: '工程 1 号' },
          { key: 'user:global', kind: 'user', nodeId: 'node-mac', label: '老板' },
        ],
      });
      repository.insertMessage({
        msgUid: 'm-private-dm',
        channelId: 'dm:agent:node-mac:eng-1__user:global',
        senderType: 'user',
        senderName: '老板',
        kind: 'chat',
        content: '只有工程1号能看到的 100% 私密消息',
        createdAt: '2026-12-12T10:00:00.000Z',
      });

      const eng3Global = service.searchMessages({
        q: '100%',
        callerActorKey: 'agent:node-mac:eng-3',
      });
      assert.ok(!eng3Global.items.some((m) => m.msgUid === 'm-private-dm'));
    } finally {
      db.close();
    }
  });

  it('loads centered context window via GET /api/group/messages?aroundMsgUid=... and supports /messages/search HTTP route', async () => {
    const { db, repository, service } = setupGroupChatSearchFixture();
    const dispatchToken = getOrCreateLocalDispatchToken();
    const authHeaders = { 'x-dispatch-token': dispatchToken };
    const app = express();
    app.use('/api/group', createGroupChatRouter(service));
    const server = await startServer(app);
    try {
      repository.ensureDefaultGroupChannel();
      for (let i = 1; i <= 15; i += 1) {
        const padded = String(i).padStart(2, '0');
        repository.insertMessage({
          msgUid: `msg-${padded}`,
          channelId: 'group',
          senderType: 'member',
          senderName: '工程 3 号',
          kind: 'chat',
          content: `第 ${padded} 条历史消息`,
          createdAt: `2026-12-12T10:${padded}:00.000Z`,
        });
      }

      // Centered window of size 5 around msg-08 -> expects msg-06, msg-07, msg-08, msg-09, msg-10
      const aroundRes = await fetch(
        `${server.baseUrl}/api/group/messages?channelId=group&aroundMsgUid=msg-08&limit=5`,
        { headers: authHeaders },
      );
      assert.equal(aroundRes.status, 200);
      const aroundBody = (await aroundRes.json()) as {
        anchorMsgUid: string;
        hasMoreBefore: boolean;
        hasMoreAfter: boolean;
        messages: Array<{ msgUid: string }>;
      };
      assert.equal(aroundBody.anchorMsgUid, 'msg-08');
      assert.equal(aroundBody.hasMoreBefore, true);
      assert.equal(aroundBody.hasMoreAfter, true);
      assert.deepEqual(
        aroundBody.messages.map((m) => m.msgUid),
        ['msg-06', 'msg-07', 'msg-08', 'msg-09', 'msg-10'],
      );

      // Missing anchor UID -> 404 MESSAGE_NOT_FOUND
      const missingRes = await fetch(
        `${server.baseUrl}/api/group/messages?channelId=group&aroundMsgUid=nonexistent&limit=5`,
        { headers: authHeaders },
      );
      assert.equal(missingRes.status, 404);

      // R2-P1-5: local-dispatch without human JWT or verified actor MUST be rejected with 403 SEARCH_ACTOR_REQUIRED
      const unauthLocalRes = await fetch(
        `${server.baseUrl}/api/group/messages/search?q=${encodeURIComponent('第 08 条')}&channelId=group`,
        { headers: authHeaders },
      );
      assert.equal(unauthLocalRes.status, 403);
      assert.equal(
        ((await unauthLocalRes.json()) as { error?: { code?: string } }).error?.code,
        'SEARCH_ACTOR_REQUIRED',
      );

      // R2-P1-5: FRIDAY_ACTOR_TOKEN on /api/* is blocked at auth middleware with 403 ACTOR_TOKEN_SCOPE_FORBIDDEN
      const eng3ActorToken = mintMcpActorToken(
        { peerId: 'node-mac', agentId: 'eng-3', isCoordinator: false },
        dispatchToken,
      );
      const actorOnApiRes = await fetch(
        `${server.baseUrl}/api/group/messages/search?q=${encodeURIComponent('第 08 条')}`,
        { headers: { ...authHeaders, 'x-friday-actor-token': eng3ActorToken } },
      );
      assert.equal(actorOnApiRes.status, 403);

      // Authenticated non-local-dispatch request (node-token / human JWT) succeeds and returns matchCount + latestPreview
      const nodeToken = getOrCreateNodeToken();
      const searchRes = await fetch(
        `${server.baseUrl}/api/group/messages/search?q=${encodeURIComponent('第 08 条')}&channelId=group&limit=999`,
        { headers: { 'x-node-token': nodeToken } },
      );
      assert.equal(searchRes.status, 200);
      const searchBody = (await searchRes.json()) as {
        ok: boolean;
        total: number;
        items: Array<{ msgUid: string }>;
        channelSummary: Array<{ channelId: string; matchCount: number; latestPreview: string }>;
      };
      assert.equal(searchBody.ok, true);
      assert.equal(searchBody.total, 1);
      assert.equal(searchBody.items[0].msgUid, 'msg-08');
      assert.equal(searchBody.channelSummary[0].matchCount, 1);
      assert.ok(searchBody.channelSummary[0].latestPreview.includes('第 08 条'));
    } finally {
      await server.close();
      db.close();
    }
  });

  it('G2-P2-2: confirms OpenCode cold-start delivery on sustained post-submit PTY output without spurious Enter nudge', async () => {
    const { db, service } = setupGroupChatSearchFixture();
    let nudgeCalls = 0;
    const dispatchedAt = Date.now() - 2_000;
    const manager = createDeliveryConfirmationManager({
      groupChatService: service,
      dispatchPty: () => ({
        status: 'reused',
        ptyKey: 'pty-oc-1',
        sessionId: null,
        provider: 'opencode',
        cwd: '/tmp',
      }),
      nudgePtyEnter: () => {
        nudgeCalls += 1;
        return { nudged: true };
      },
      getPtySnapshot: () => ({
        ptyKey: 'pty-oc-1',
        provider: 'opencode',
        sessionId: null,
        taskId: 'proj-oc',
        agentId: 'eng-oc',
        cwd: '/tmp',
        alive: true,
        busy: false,
        state: 'idle',
        turnCompleted: false,
        recentOutput: 'Connecting MCP...',
        userTypingActive: false,
        externalLockDetected: false,
        agySummary: null,
        pendingInjection: false,
        createdAt: new Date(dispatchedAt - 1000).toISOString(),
        lastOutputAt: new Date(dispatchedAt + 1_500).toISOString(),
        lastDispatchedAt: new Date(dispatchedAt).toISOString(),
        attachedClients: 0,
      }),
      hasCustomSnapshotProvider: true,
      listAllPtySnapshots: () => [],
      listTaskPtySnapshots: () => [],
      isStopped: () => false,
      now: () => Date.now(),
      deliveryConfirmDelayMs: 25,
      deliveryRetryDelayMs: 25,
      deliveryInjectionPollMs: 10,
      deliveryInjectionMaxWaitMs: 500,
    });

    try {
      manager.schedule({
        wakeKey: 'wake-oc',
        taskId: 'proj-oc',
        channelId: 'group',
        provider: 'opencode',
        sessionId: null,
        ptyKey: 'pty-oc-1',
        cwd: '/tmp',
        prompt: 'hello opencode',
        dispatchStatus: 'reused',
        dispatchedAt,
        baselineSortKey: '',
        baselineAgyLastModifiedMs: null,
        baselineClaudeStatusUpdatedAt: null,
      });

      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(nudgeCalls, 0, 'Sustained OpenCode PTY output must confirm delivery without Enter nudge');
    } finally {
      manager.clearAll();
      db.close();
    }
  });
});
