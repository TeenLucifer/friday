import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import {
  buildCanonicalAgentKey,
  buildCanonicalDmChannelId,
  OWNER_NODE_OFFLINE_CODE,
  USER_GLOBAL_ID,
} from '@shared/sync-contract.js';
import { getOrCreateLocalDispatchToken, mintMcpActorToken } from '@/modules/auth/index.js';
import {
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
  buildDmChannelId,
  buildDmWakeupPrompt,
  buildMainGroupUserMentionPrompt,
  buildOwnerWakeupPrompt,
  buildProjectGroupWakeupPrompt,
  buildProjectOnboardingPrompt,
  createGroupChatCoordinator,
  createGroupChatMcpRouter,
  createGroupChatRouter,
  createGroupChatService,
  formatWakeupMessageTime,
  isProjectGroupChannelId,
  MAIN_GROUP_CHANNEL_ID,
  MAX_WAKEUP_BATCH_BODY_CHARS,
  MAX_WAKEUP_MESSAGE_BODY_CHARS,
  OWNER_READER_ID,
  OWNER_TASK_ID,
  resolveDmWakeTargets,
  resolveMainGroupOwnerMentionTargets,
  resolveMainGroupUserMentionTargets,
  resolveProjectGroupWakeTargets,
  shouldWakeGroupOwner,
  USER_READER_ID,
} from '@/modules/group-chat/index.js';
import { createSyncBlobStore, createSyncRepository, createSyncService } from '@/modules/sync/index.js';
import { createTasksService, type WorkbenchTaskRecord } from '@/modules/tasks/index.js';
import {
  WS_OPEN_STATE,
  type DispatchManagedPtyInput,
  type HotPtyProtectionCheck,
  type ManagedPtyLifecycleEvent,
  type ManagedPtyStatusSnapshot,
} from '@/modules/websocket/index.js';
import type { GroupMessageRecord } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

function createTestEnv(peerId = 'node-mac-test') {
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-gc-v3-'));
  const blobsDir = path.join(tmpDir, 'blobs');
  const assetsDir = path.join(tmpDir, 'assets');
  const groupRepo = createGroupChatRepository(() => db);
  const agentsRepo = createWorkbenchAgentsRepository(() => db);
  const tasksRepo = createWorkbenchTasksRepository(() => db);
  const syncRepo = createSyncRepository(() => db);
  const blobStore = createSyncBlobStore({ repository: syncRepo, blobsDir });
  const syncService = createSyncService({
    getSelfPeerId: () => peerId,
    repository: syncRepo,
    blobStore,
  });

  return {
    db,
    peerId,
    tmpDir,
    blobsDir,
    assetsDir,
    groupRepo,
    agentsRepo,
    tasksRepo,
    syncRepo,
    syncService,
    cleanup() {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function createFakeWs() {
  const sent: Array<Record<string, unknown>> = [];
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  return {
    readyState: WS_OPEN_STATE,
    sent,
    send(payload: string) {
      sent.push(JSON.parse(payload) as Record<string, unknown>);
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    emit(event: string, ...args: unknown[]) {
      for (const fn of listeners.get(event) ?? []) {
        fn(...args);
      }
    },
    close() {
      this.emit('close');
    },
  };
}

function makeTaskRecord(
  id: string,
  title: string,
  sessions: WorkbenchTaskRecord['sessions'] = [],
  workbenchRoot = os.tmpdir(),
): WorkbenchTaskRecord {
  const taskDir = path.join(workbenchRoot, 'tasks', id);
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
    taskDir,
    readmePath: path.join(taskDir, 'README.md'),
    files: [],
  };
}

function makePtySnapshot(overrides: Partial<ManagedPtyStatusSnapshot> = {}): ManagedPtyStatusSnapshot {
  return {
    taskId: '_friday',
    agentId: '_friday',
    provider: 'agy',
    sessionId: 'sess-friday-1',
    ptyKey: 'pty-friday-1',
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
    ...overrides,
  };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.ok(predicate(), `Timed out after ${timeoutMs}ms`);
}

async function startExpressApp(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind test HTTP server');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe('group-chat SQLite repository (v3.0.0 canonical addressing, sortKey pagination & Max-CRDT cursors)', () => {
  it('persists messages across group/DM/project channels, deduplicates by msg_uid, paginates by sortKey, and enforces Max-CRDT cursors', () => {
    const env = createTestEnv('node-mac-repo');
    try {
      const dmChannelId = buildDmChannelId(USER_GLOBAL_ID, buildCanonicalAgentKey(env.peerId, 'eng-1'));
      assert.equal(dmChannelId, buildCanonicalDmChannelId(USER_GLOBAL_ID, buildCanonicalAgentKey(env.peerId, 'eng-1')));

      env.groupRepo.upsertChannel({
        id: dmChannelId,
        kind: 'dm',
        title: '工程 1 号',
        participants: [
          { key: USER_GLOBAL_ID, kind: 'user', nodeId: env.peerId, label: '我' },
          { key: buildCanonicalAgentKey(env.peerId, 'eng-1'), kind: 'task', nodeId: env.peerId, agentId: 'eng-1', label: '工程 1 号' },
        ],
      });

      const r1 = env.groupRepo.insertMessage({
        msgUid: 'msg-1',
        sortKey: '0000000000001_0000_node-mac-repo:ep:1',
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member',
        senderName: '工程 1 号',
        nodeId: env.peerId,
        agentId: 'eng-1',
        kind: 'chat',
        content: '第一条消息',
      });
      assert.equal(r1.deduplicated, false);

      // Idempotent dedup by msg_uid
      const r1Dup = env.groupRepo.insertMessage({
        msgUid: 'msg-1',
        sortKey: '0000000000001_0000_node-mac-repo:ep:1',
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member',
        senderName: '工程 1 号',
        nodeId: env.peerId,
        agentId: 'eng-1',
        kind: 'chat',
        content: '重复写入应被忽略',
      });
      assert.equal(r1Dup.deduplicated, true);
      assert.equal(r1Dup.message.content, '第一条消息');

      const r2 = env.groupRepo.insertMessage({
        msgUid: 'msg-2',
        sortKey: '0000000000002_0000_node-mac-repo:ep:2',
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member',
        senderName: '工程 1 号',
        nodeId: env.peerId,
        agentId: 'eng-1',
        kind: 'chat',
        content: '第二条消息',
      });
      const r3 = env.groupRepo.insertMessage({
        msgUid: 'msg-3',
        sortKey: '0000000000003_0000_node-mac-repo:ep:3',
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member',
        senderName: '工程 1 号',
        nodeId: env.peerId,
        agentId: 'eng-1',
        kind: 'chat',
        content: '第三条消息',
      });
      // System notice does NOT count as user unread
      env.groupRepo.insertMessage({
        msgUid: 'msg-sys',
        sortKey: '0000000000004_0000_node-mac-repo:ep:4',
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'system',
        senderName: '系统',
        nodeId: env.peerId,
        kind: 'system_fallback',
        content: '系统提示',
      });

      // afterCursor & beforeCursor pagination
      const afterFirst = env.groupRepo.listMessages({
        channelId: MAIN_GROUP_CHANNEL_ID,
        afterCursor: r1.message.sortKey,
        limit: 10,
      });
      assert.deepEqual(
        afterFirst.messages.map((m) => m.msgUid),
        ['msg-2', 'msg-3', 'msg-sys'],
      );

      const beforeThird = env.groupRepo.listMessages({
        channelId: MAIN_GROUP_CHANNEL_ID,
        beforeCursor: r3.message.sortKey,
        limit: 1,
      });
      assert.deepEqual(
        beforeThird.messages.map((m) => m.msgUid),
        ['msg-2'],
      );
      assert.equal(beforeThird.hasMore, true);

      // Unread counts exclude ['user', 'system'] for user:global
      assert.equal(
        env.groupRepo.countUnread(USER_READER_ID, {
          channelId: MAIN_GROUP_CHANNEL_ID,
          excludeSenderTypes: ['user', 'system'],
        }),
        3,
      );

      // Monotonic Max-CRDT cursor: advancing to r3 then attempting to regress to r1 keeps r3!
      env.groupRepo.setCursor(USER_READER_ID, r3.message.sortKey, MAIN_GROUP_CHANNEL_ID);
      const regressed = env.groupRepo.setCursor(USER_READER_ID, r1.message.sortKey, MAIN_GROUP_CHANNEL_ID);
      assert.equal(regressed.lastReadSortKey, r3.message.sortKey);
      assert.equal(
        env.groupRepo.countUnread(USER_READER_ID, {
          channelId: MAIN_GROUP_CHANNEL_ID,
          excludeSenderTypes: ['user', 'system'],
        }),
        0,
      );

      // Archived & hidden channels excluded from global countTotalUnread while preserving per-channel unread
      const archivedId = 'project:11111111-1111-4111-8111-111111111111';
      const hiddenId = 'project:22222222-2222-4222-8222-222222222222';
      env.groupRepo.upsertChannel({
        id: archivedId,
        kind: 'group',
        title: '归档项目 · 项目群',
        projectNodeId: env.peerId,
        projectId: 'p-arch',
        projectStatus: 'archived',
        participants: [],
      });
      env.groupRepo.upsertChannel({
        id: hiddenId,
        kind: 'group',
        title: '隐藏项目 · 项目群',
        projectNodeId: env.peerId,
        projectId: 'p-hid',
        projectStatus: 'in_progress',
        participants: [],
      });
      env.groupRepo.insertMessage({
        msgUid: 'arch-msg',
        sortKey: '0000000000005_0000_x',
        channelId: archivedId,
        senderType: 'member',
        senderName: 'Dev',
        nodeId: env.peerId,
        kind: 'chat',
        content: 'archived unread',
      });
      env.groupRepo.insertMessage({
        msgUid: 'hid-msg',
        sortKey: '0000000000006_0000_x',
        channelId: hiddenId,
        senderType: 'member',
        senderName: 'Dev',
        nodeId: env.peerId,
        kind: 'chat',
        content: 'hidden unread',
      });
      env.groupRepo.setChannelHidden(hiddenId, true);

      assert.equal(
        env.groupRepo.countUnread(USER_READER_ID, { channelId: archivedId, excludeSenderTypes: ['user', 'system'] }),
        1,
      );
      assert.equal(
        env.groupRepo.countTotalUnread(USER_READER_ID, {
          excludeSenderTypes: ['user', 'system'],
        }),
        0,
      );
      assert.equal(env.groupRepo.getChannelSummary(MAIN_GROUP_CHANNEL_ID)?.lastMessageSortKey, '0000000000004_0000_node-mac-repo:ep:4');
    } finally {
      env.cleanup();
    }
  });
});

describe('group-chat MCP Streamable HTTP /mcp/group & REST v3.0.0 multi-channel routes', () => {
  it('enforces pure-chat MCP schema, strict canonical mentions (rejecting legacy local/user:local), beforeCursor pagination, hidden & avatar & focus-client routes', async () => {
    const env = createTestEnv('node-mac-http');
    const token = getOrCreateLocalDispatchToken();
    const offlinePeerId = 'node-win-offline';

    env.agentsRepo.createAgent({
      id: 'eng-1',
      nodeId: env.peerId,
      name: '杰尼龟',
      isCoordinator: false,
      provider: 'claude',
      sessionId: 'sess-eng-1',
      avatarPokemonId: 7,
      workspaceDir: env.tmpDir,
      launchCwd: env.tmpDir,
    });
    env.syncService.applySyncOps(
      [
        {
          originPeerId: offlinePeerId,
          originEpoch: 'ep-off',
          originSeq: 1,
          hlc: '0000000000001_0000_node-win-offline',
          domain: 'agent',
          entityKey: `${offlinePeerId}:win-eng`,
          opType: 'upsert',
          payload: {
            ownerPeerId: offlinePeerId,
            agentId: 'win-eng',
            name: '小火龙',
            isCoordinator: false,
            provider: 'codex',
            avatarPokemonId: 4,
            status: 'active',
            rev: 1,
          },
        },
      ],
      { isReplay: true },
    );

    const groupService = createGroupChatService({
      repository: env.groupRepo,
      agentsRepository: env.agentsRepo,
      syncService: env.syncService,
      getNodeId: () => env.peerId,
      getNodeName: () => 'Mac-Test',
      getUserDisplayName: () => '黄皮耗子',
      listRemoteNodes: () => [
        {
          id: offlinePeerId,
          peerId: offlinePeerId,
          name: 'Win离线机',
          url: 'http://127.0.0.1:39999',
          token: 't',
          insecureTls: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
      isPeerOnline: (pid) => pid === env.peerId,
      workbenchRoot: env.tmpDir,
      assetsDir: env.assetsDir,
    });

    const app = express();
    app.use(express.json());
    app.use('/api/group', createGroupChatRouter(groupService, { workbenchRoot: env.tmpDir, homeDir: env.tmpDir }));
    app.use('/mcp/group', createGroupChatMcpRouter(groupService));
    app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      if (err instanceof AppError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: String(err) });
    });

    const server = await startExpressApp(app);
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'X-Dispatch-Token': token,
    };
    const mcpActorToken = mintMcpActorToken(
      { peerId: env.peerId, agentId: 'eng-1', isCoordinator: false },
      token,
    );
    const mcpHeaders = {
      ...headers,
      'X-Friday-Actor-Token': mcpActorToken,
    };

    try {
      // 1. MCP tools/list exposes pure-chat tools only (no post_group_report / background / conclusion).
      const initRes = await fetch(`${server.baseUrl}/mcp/group`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: {},
        }),
      });
      assert.equal(initRes.status, 200);
      const toolsJson = (await initRes.json()) as { result: { tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }> } };
      const toolNames = toolsJson.result.tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, ['list_group_members', 'list_my_channels', 'read_group_messages', 'send_group_message']);
      const sendProps = toolsJson.result.tools.find((t) => t.name === 'send_group_message')?.inputSchema.properties ?? {};
      assert.equal('background' in sendProps, false);
      assert.equal('conclusion' in sendProps, false);

      // 2. Strict structured mention validation rejects bare names AND legacy `'local'` / `'user:local'`.
      for (const badMention of ['杰尼龟', 'user:local', 'agent:local:eng-1']) {
        const badRes = await fetch(`${server.baseUrl}/api/group/messages`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            channelId: MAIN_GROUP_CHANNEL_ID,
            senderType: 'user',
            content: '非法 mention 测试',
            mentions: [badMention],
          }),
        });
        assert.equal(badRes.status, 400, `Expected 400 for bad mention: ${badMention}`);
        const badBody = (await badRes.json()) as { error: { code: string } };
        assert.equal(badBody.error.code, 'INVALID_MENTION_TARGET');
      }

      // 3. Valid canonical mentions in Main Group: offline peer mention goes to `skippedOfflineMentions`!
      const okRes = await fetch(`${server.baseUrl}/api/group/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'user',
          content: '全员对齐一下',
          mentions: [
            buildCanonicalAgentKey(env.peerId, 'eng-1'),
            buildCanonicalAgentKey(offlinePeerId, 'win-eng'),
          ],
        }),
      });
      assert.equal(okRes.status, 201);
      const okBody = (await okRes.json()) as {
        message: GroupMessageRecord;
        skippedOfflineMentions: string[];
      };
      assert.equal(okBody.message.senderName, '黄皮耗子');
      assert.deepEqual(okBody.skippedOfflineMentions, [buildCanonicalAgentKey(offlinePeerId, 'win-eng')]);

      // 4. Offline-owned DM rejects writes with 403 OWNER_NODE_OFFLINE.
      const dmOffline = await groupService.ensureDmChannel({ toAgentId: 'win-eng', toNodeId: offlinePeerId });
      const offRes = await fetch(`${server.baseUrl}/api/group/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          channelId: dmOffline.channel.id,
          senderType: 'user',
          content: '离线单聊禁发',
        }),
      });
      assert.equal(offRes.status, 403);
      const offBody = (await offRes.json()) as { error: { code: string } };
      assert.equal(offBody.error.code, OWNER_NODE_OFFLINE_CODE);

      // 5. beforeCursor backward pagination & hasMoreBefore on GET /api/group/messages
      await groupService.sendMessage({ channelId: MAIN_GROUP_CHANNEL_ID, senderType: 'member', agentId: 'eng-1', content: 'msg-2' });
      const m3 = await groupService.sendMessage({ channelId: MAIN_GROUP_CHANNEL_ID, senderType: 'member', agentId: 'eng-1', content: 'msg-3' });
      const pageRes = await fetch(
        `${server.baseUrl}/api/group/messages?channelId=${MAIN_GROUP_CHANNEL_ID}&beforeCursor=${encodeURIComponent(m3.message.sortKey)}&limit=1`,
        { headers },
      );
      assert.equal(pageRes.status, 200);
      const pageJson = (await pageRes.json()) as { messages: GroupMessageRecord[]; hasMoreBefore: boolean };
      assert.equal(pageJson.messages.length, 1);
      assert.equal(pageJson.messages[0].content, 'msg-2');
      assert.equal(pageJson.hasMoreBefore, true);

      // 6. PATCH /api/group/channels/:channelId/hidden toggles local hidden flag
      const hideRes = await fetch(`${server.baseUrl}/api/group/channels/${encodeURIComponent(dmOffline.channel.id)}/hidden`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ hidden: true }),
      });
      assert.equal(hideRes.status, 200);
      assert.equal(env.groupRepo.getChannelById(dmOffline.channel.id)?.hidden, true);

      // The default list excludes hidden rows, but browser snapshots retain them for search.
      const setMainHidden = (hidden: boolean) => fetch(server.baseUrl + '/api/group/channels/group/hidden', {
        method: 'PATCH', headers, body: JSON.stringify({ hidden }),
      });
      const readChannels = async (suffix = '') => {
        const response = await fetch(server.baseUrl + '/api/group/channels' + suffix, { headers });
        assert.equal(response.status, 200);
        return await response.json() as { channels: { id: string; hidden?: boolean }[]; totalUnreadCount: number };
      };
      assert.equal((await setMainHidden(true)).status, 200);
      const visibleOnly = await readChannels();
      assert.ok(!visibleOnly.channels.some(ch => ch.id === MAIN_GROUP_CHANNEL_ID));
      const browserList = await readChannels('?includeHidden=1');
      assert.equal(browserList.channels.find(ch => ch.id === MAIN_GROUP_CHANNEL_ID)?.hidden, true);
      assert.equal(browserList.totalUnreadCount, visibleOnly.totalUnreadCount);
      const otherClient = createFakeWs();
      groupService.handleWebSocketConnection(otherClient);
      const initial = otherClient.sent[0].channels as typeof browserList.channels;
      assert.equal(initial.find(ch => ch.id === MAIN_GROUP_CHANNEL_ID)?.hidden, true);
      assert.equal((await setMainHidden(false)).status, 200);
      assert.equal((await readChannels()).channels.find(ch => ch.id === MAIN_GROUP_CHANNEL_ID)?.hidden, false);
      otherClient.close();

      // 7. PATCH /api/group/channels/group/avatar updates & resets main group custom avatar
      const avatarRes = await fetch(`${server.baseUrl}/api/group/channels/group/avatar`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ avatar: 'pokemon:25' }),
      });
      assert.equal(avatarRes.status, 200);
      assert.equal(env.groupRepo.getChannelById(MAIN_GROUP_CHANNEL_ID)?.avatar, 'pokemon:25');
      const resetAvatarRes = await fetch(`${server.baseUrl}/api/group/channels/group/avatar`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ avatar: '' }),
      });
      assert.equal(resetAvatarRes.status, 200);
      assert.equal(env.groupRepo.getChannelById(MAIN_GROUP_CHANNEL_ID)?.avatar, null);

      // 8. POST /api/group/focus-client broadcasts focus_channel over /ws/group
      const ws = createFakeWs();
      groupService.handleWebSocketConnection(ws);
      const focusRes = await fetch(`${server.baseUrl}/api/group/focus-client`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ channelId: MAIN_GROUP_CHANNEL_ID }),
      });
      assert.equal(focusRes.status, 200);
      assert.ok(ws.sent.some((f) => f.type === 'group_chat.focus' && f.channelId === MAIN_GROUP_CHANNEL_ID));
      ws.close();
    } finally {
      await server.close();
      env.cleanup();
    }
  });
});

describe('group-chat anti-disturbance notification routing & artifact-image security', () => {
  it('suppresses desktop notifications on ordinary chats and triggers only on @user:global, needsUserAttention, or crash', async () => {
    const env = createTestEnv('node-mac-notif');
    try {
      const service = createGroupChatService({
        repository: env.groupRepo,
        agentsRepository: env.agentsRepo,
        syncService: env.syncService,
        getNodeId: () => env.peerId,
      });

      const silent = await service.sendMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member',
        senderName: 'Worker',
        content: '普通群聊消息',
      });
      assert.equal(silent.notification, null);

      const mentionedUser = await service.sendMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member',
        senderName: 'Worker',
        content: '请老板确认方案',
        mentions: [USER_GLOBAL_ID],
      });
      assert.ok(mentionedUser.notification);
      assert.equal(mentionedUser.notification.reason, 'needs_attention');

      const urgent = await service.sendMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member',
        senderName: 'Worker',
        content: '需要审批',
        needsUserAttention: true,
      });
      assert.ok(urgent.notification);
      assert.equal(urgent.notification.reason, 'needs_attention');
    } finally {
      env.cleanup();
    }
  });

  it('serves whitelisted local images, blocks non-images (400), blocks traversal/symlink escapes (403), and registers SHA-256 blobs', async () => {
    const env = createTestEnv('node-mac-img');
    const token = getOrCreateLocalDispatchToken();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-outside-'));
    try {
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22, 0x33]);
      const expectedSha = crypto.createHash('sha256').update(pngBytes).digest('hex');
      const localImg = path.join(env.tmpDir, 'chart.png');
      const localTxt = path.join(env.tmpDir, 'secret.txt');
      const outsideImg = path.join(outsideDir, 'escape.png');
      const symlinkImg = path.join(env.tmpDir, 'sym-escape.png');

      fs.writeFileSync(localImg, pngBytes);
      fs.writeFileSync(localTxt, 'not an image');
      fs.writeFileSync(outsideImg, pngBytes);
      fs.symlinkSync(outsideImg, symlinkImg);

      const service = createGroupChatService({
        repository: env.groupRepo,
        agentsRepository: env.agentsRepo,
        syncService: env.syncService,
        getNodeId: () => env.peerId,
        workbenchRoot: env.tmpDir,
        assetsDir: env.assetsDir,
      });

      // Sending a message with local image artifact archives it & registers SHA-256 blob in syncService!
      const sent = await service.sendMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member',
        senderName: 'Worker',
        content: '附图汇报',
        artifacts: [localImg],
      });
      const imgAtt = (sent.message.attachments ?? []).find((a) => a.kind === 'image');
      assert.ok(imgAtt && imgAtt.kind === 'image');
      assert.equal(imgAtt.sha256, expectedSha);
      assert.equal(imgAtt.blobUrl, `/api/sync/blobs/${expectedSha}`);
      assert.ok(env.syncService.blobStore.getReadyBlob(expectedSha));

      const app = express();
      app.use('/api/group', createGroupChatRouter(service, { workbenchRoot: env.tmpDir, homeDir: env.tmpDir }));
      const server = await startExpressApp(app);
      const headers = { 'X-Dispatch-Token': token };

      try {
        const okRes = await fetch(`${server.baseUrl}/api/group/artifact-image?path=${encodeURIComponent(localImg)}`, { headers });
        assert.equal(okRes.status, 200);
        assert.equal(okRes.headers.get('content-type'), 'image/png');
        assert.deepEqual(Buffer.from(await okRes.arrayBuffer()), pngBytes);

        const nonImgRes = await fetch(`${server.baseUrl}/api/group/artifact-image?path=${encodeURIComponent(localTxt)}`, { headers });
        assert.equal(nonImgRes.status, 400);

        const escapeRes = await fetch(`${server.baseUrl}/api/group/artifact-image?path=${encodeURIComponent(outsideImg)}`, { headers });
        assert.equal(escapeRes.status, 403);

        const symRes = await fetch(`${server.baseUrl}/api/group/artifact-image?path=${encodeURIComponent(symlinkImg)}`, { headers });
        assert.equal(symRes.status, 403);

        const missingRes = await fetch(`${server.baseUrl}/api/group/artifact-image?path=${encodeURIComponent(path.join(env.tmpDir, 'nope.png'))}`, { headers });
        assert.equal(missingRes.status, 404);
      } finally {
        await server.close();
      }
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
      env.cleanup();
    }
  });
});

describe('group-chat coordinator (wakeup routing, busy queue, onboarding, hot-PTY protection, stale session clear, replay isolation)', () => {
  it('routes main-group / DM / project wakeups accurately, queues busy sessions without swallowing, respects pure structured mentions, and suppresses replay wakeups', async () => {
    const env = createTestEnv('node-mac-coord');
    try {
      env.agentsRepo.createAgent({
        id: '_friday',
        nodeId: env.peerId,
        name: '阿尔宙斯',
        isCoordinator: true,
        provider: 'agy',
        sessionId: 'sess-friday-1',
        avatarPokemonId: 493,
        workspaceDir: env.tmpDir,
        launchCwd: env.tmpDir,
      });
      env.agentsRepo.createAgent({
        id: 'eng-1',
        nodeId: env.peerId,
        name: '工程 1 号',
        isCoordinator: false,
        provider: 'claude',
        sessionId: null, // sessionless -> auto-bootstrap & writeback!
        avatarPokemonId: 7,
        workspaceDir: env.tmpDir,
        launchCwd: env.tmpDir,
      });

      const tasksService = createTasksService({
        workbenchRoot: env.tmpDir,
        repository: env.tasksRepo,
        agentsRepository: env.agentsRepo,
        syncService: env.syncService,
        getSelfPeerId: () => env.peerId,
        broadcast: () => undefined,
      });
      const service = createGroupChatService({
        repository: env.groupRepo,
        agentsRepository: env.agentsRepo,
        tasksService,
        syncService: env.syncService,
        getNodeId: () => env.peerId,
      });

      const lifecycleListeners: Array<(event: ManagedPtyLifecycleEvent) => void> = [];
      let hotProtectionCheck: HotPtyProtectionCheck | null = null;
      let fridayBusy = false;
      const dispatches: DispatchManagedPtyInput[] = [];

      const fridayTask = makeTaskRecord(OWNER_TASK_ID, '阿尔宙斯', [{ provider: 'agy', id: 'sess-friday-1', label: 'high' }], env.tmpDir);

      const coordinator = createGroupChatCoordinator({
        workbenchRoot: env.tmpDir,
        groupChatService: service,
        tasksService: {
          readTask: async (id) => (id === OWNER_TASK_ID ? fridayTask : tasksService.readTask(id)),
          listTaskMembers: (taskId) => tasksService.listTaskMembers(taskId),
        },
        agentsRepository: env.agentsRepo,
        listTaskPtySnapshots: (taskId) =>
          taskId === OWNER_TASK_ID ? [makePtySnapshot({ busy: fridayBusy, state: fridayBusy ? 'running' : 'idle' })] : [],
        listAllPtySnapshots: () => [makePtySnapshot({ busy: fridayBusy, state: fridayBusy ? 'running' : 'idle' })],
        dispatchPty: (input) => {
          dispatches.push(input);
          const sessionId = input.sessionId ?? `bootstrapped-${input.agentId ?? input.taskId}`;
          return {
            status: input.sessionId ? 'reused' : 'created',
            ptyKey: `pty-${sessionId}`,
            sessionId,
            provider: input.provider,
            cwd: input.cwd,
          };
        },
        subscribePtyLifecycle: (listener) => {
          lifecycleListeners.push(listener);
          return () => {
            const idx = lifecycleListeners.indexOf(listener);
            if (idx >= 0) lifecycleListeners.splice(idx, 1);
          };
        },
        registerHotPtyProtection: (check) => {
          hotProtectionCheck = check;
          return () => {
            hotProtectionCheck = null;
          };
        },
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
      });

      coordinator.start();
      assert.ok(hotProtectionCheck, 'hot PTY protection check must be registered on start()');

      try {
        // 1. Plain `@阿尔宙斯` in body text (with empty structured `mentions`) MUST NOT wake coordinator!
        await service.sendMessage({
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'member',
          senderName: '工程 1 号',
          agentId: 'eng-1',
          content: '正文里手打 @阿尔宙斯 不应触发唤醒',
          mentions: [],
        });
        await new Promise((resolve) => setTimeout(resolve, 40));
        assert.equal(dispatches.length, 0);

        // 2. Structured user message mentioning local coordinator while busy -> queued, then flushed on turn_idle!
        fridayBusy = true;
        await service.sendMessage({
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'user',
          content: '老板派单给阿尔宙斯',
          mentions: [buildCanonicalAgentKey(env.peerId, '_friday')],
        });
        await new Promise((resolve) => setTimeout(resolve, 40));
        assert.equal(dispatches.length, 0, 'busy coordinator must queue rather than interrupt');

        fridayBusy = false;
        for (const fn of lifecycleListeners) {
          fn({
            type: 'turn_idle',
            ptyKey: 'pty-friday-1',
            taskId: OWNER_TASK_ID,
            provider: 'agy',
            sessionId: 'sess-friday-1',
            cwd: env.tmpDir,
            lastDispatchedAt: null,
            recentOutput: '',
          });
        }
        await waitForCondition(() => dispatches.length === 1);
        assert.ok(dispatches[0].prompt.includes('老板派单给阿尔宙斯'));

        // 3. Sessionless agent DM auto-launches at workspace & writes back bound sessionId!
        const dmEng = await service.ensureDmChannel({ toAgentId: 'eng-1', toNodeId: env.peerId });
        await service.sendMessage({
          channelId: dmEng.channel.id,
          senderType: 'user',
          content: '启动 sessionless 工程 1 号',
        });
        await waitForCondition(() => dispatches.length === 2);
        assert.equal(dispatches[1].agentId, 'eng-1');
        assert.equal(dispatches[1].provider, 'claude');
        assert.equal(env.agentsRepo.getAgent('eng-1')?.sessionId, 'bootstrapped-eng-1');

        // 4. Non-zero PTY crash posts system_fallback; clean exit stays silent.
        const msgsBeforeExit = service.readMessages({ channelId: MAIN_GROUP_CHANNEL_ID }).messages.length;
        for (const fn of lifecycleListeners) {
          fn({
            type: 'exit',
            exitCode: 0,
            ptyKey: 'pty-bootstrapped-eng-1',
            taskId: 'eng-1',
            provider: 'claude',
            sessionId: 'bootstrapped-eng-1',
            cwd: env.tmpDir,
            lastDispatchedAt: Date.now(),
            recentOutput: '',
          });
        }
        assert.equal(service.readMessages({ channelId: MAIN_GROUP_CHANNEL_ID }).messages.length, msgsBeforeExit);

        // Stale session exit clears `session_id` automatically (and posts crash fallback)!
        for (const fn of lifecycleListeners) {
          fn({
            type: 'exit',
            exitCode: 1,
            ptyKey: 'pty-bootstrapped-eng-1',
            taskId: 'eng-1',
            provider: 'claude',
            sessionId: 'bootstrapped-eng-1',
            cwd: env.tmpDir,
            lastDispatchedAt: Date.now(),
            recentOutput: 'Error: No conversation found with session ID: bootstrapped-eng-1',
          });
        }
        assert.equal(env.agentsRepo.getAgent('eng-1')?.sessionId, null);
        // Wait for the crash fallback wakeup of `_friday` to flush before testing replay isolation!
        await waitForCondition(() => dispatches.length === 3);

        // 5. Historical replay (`isReplay: true`) NEVER triggers coordinator wakeups!
        const dispatchesBeforeReplay = dispatches.length;
        env.syncService.applySyncOps(
          [
            {
              originPeerId: 'node-remote-replay',
              originEpoch: 'ep-r',
              originSeq: 1,
              hlc: '0000000000001_0000_node-remote-replay',
              domain: 'message',
              entityKey: 'replayed-mention-msg',
              opType: 'append',
              payload: {
                msgUid: 'replayed-mention-msg',
                sortKey: '0000000000001_0000_node-remote-replay:ep-r:1',
                channelId: MAIN_GROUP_CHANNEL_ID,
                senderType: 'user',
                senderName: '老板',
                nodeId: 'node-remote-replay',
                nodeName: 'Remote',
                kind: 'chat',
                content: '离线历史消息不应唤醒',
                mentions: [buildCanonicalAgentKey(env.peerId, '_friday')],
                createdAt: '2026-12-01T00:00:00.000Z',
              },
            },
          ],
          { isReplay: true },
        );
        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.equal(dispatches.length, dispatchesBeforeReplay);

        // 6. Project onboarding: skips coordinator (`role === '总控'`), dispatches ordinary agent, deduplicates repeat call.
        const proj = await tasksService.createTask({ id: 'proj-onboard', title: 'Onboarding 测试' });
        const { channel: projCh } = service.ensureProjectGroupChannel({
          projectId: proj.id,
          projectNodeId: env.peerId,
          projectTitle: proj.title,
          members: [{ agentId: 'eng-1', agentNodeId: env.peerId }],
        });
        const skipCoord = await coordinator.wakeAgentForProjectOnboarding({
          projectId: proj.id,
          projectTitle: proj.title,
          projectChannelId: projCh.id,
          agentId: '_friday',
          agentNodeId: env.peerId,
        });
        assert.equal(skipCoord.status, 'skipped');
        const onboarded = await coordinator.wakeAgentForProjectOnboarding({
          projectId: proj.id,
          projectTitle: proj.title,
          projectChannelId: projCh.id,
          agentId: 'eng-1',
          agentNodeId: env.peerId,
        });
        assert.equal(onboarded.status, 'dispatched');
        const deduped = await coordinator.wakeAgentForProjectOnboarding({
          projectId: proj.id,
          projectTitle: proj.title,
          projectChannelId: projCh.id,
          agentId: 'eng-1',
          agentNodeId: env.peerId,
        });
        assert.equal(deduped.status, 'skipped');
        assert.equal(deduped.reason, 'deduplicated');
      } finally {
        coordinator.stop();
        assert.equal(hotProtectionCheck, null, 'hot PTY protection check must unregister on stop()');
      }
    } finally {
      env.cleanup();
    }
  });
});

describe('wakeup-routing & wakeup-prompts (v3.0.0 canonical rules, budget truncation, timestamps)', () => {
  it('enforces pure structured routing rules and prompt formatting budgets', () => {
    const selfPeerId = 'node-mac-1';
    const localAgents = [
      { id: '_friday', name: '阿尔宙斯', isCoordinator: true, sessionId: null, status: 'active' },
      { id: 'eng-1', name: '工程 1 号', isCoordinator: false, sessionId: null, status: 'active' },
    ] as never;

    const baseMsg: GroupMessageRecord = {
      msgUid: 'm-1',
      sortKey: '0000000000001_0000_x',
      channelId: MAIN_GROUP_CHANNEL_ID,
      senderType: 'user',
      senderName: '老板',
      nodeId: selfPeerId,
      nodeName: 'Mac',
      taskId: null,
      taskTitle: null,
      agentId: null,
      sessionId: null,
      provider: null,
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '请处理',
      artifacts: [],
      attachments: [],
      mentions: [buildCanonicalAgentKey(selfPeerId, '_friday')],
      needsUserAttention: false,
      createdAt: '2026-12-11T08:30:00.000Z',
    };

    assert.equal(shouldWakeGroupOwner(baseMsg, { selfPeerId }), true);
    assert.equal(
      shouldWakeGroupOwner({ ...baseMsg, senderType: 'member', mentions: [] }, { selfPeerId }),
      false,
    );

    const ownerTargets = resolveMainGroupOwnerMentionTargets(baseMsg, { selfPeerId, localAgents });
    assert.deepEqual(
      ownerTargets.map((t) => t.agentId),
      ['_friday'],
    );

    const userMentionTargets = resolveMainGroupUserMentionTargets(
      { ...baseMsg, mentions: [buildCanonicalAgentKey(selfPeerId, 'eng-1')] },
      { selfPeerId, localAgents },
    );
    assert.deepEqual(
      userMentionTargets.map((t) => t.agentId),
      ['eng-1'],
    );

    const dmChannelId = buildCanonicalDmChannelId(USER_GLOBAL_ID, buildCanonicalAgentKey(selfPeerId, 'eng-1'));
    const dmTargets = resolveDmWakeTargets(
      { ...baseMsg, channelId: dmChannelId, mentions: [] },
      {
        id: dmChannelId,
        kind: 'dm',
        title: '工程 1 号',
        participants: [
          { key: USER_GLOBAL_ID, kind: 'user', nodeId: selfPeerId, label: '我' },
          { key: buildCanonicalAgentKey(selfPeerId, 'eng-1'), kind: 'task', nodeId: selfPeerId, agentId: 'eng-1', label: '工程 1 号' },
        ],
        createdAt: baseMsg.createdAt,
        updatedAt: baseMsg.createdAt,
      },
      { selfPeerId },
    );
    assert.deepEqual(
      dmTargets.map((t) => t.agentId),
      ['eng-1'],
    );

    // Project group channel routing
    const projChId = 'project:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    assert.equal(isProjectGroupChannelId(projChId), true);
    const projTargets = resolveProjectGroupWakeTargets(
      { ...baseMsg, channelId: projChId, mentions: ['all'] },
      {
        id: projChId,
        kind: 'group',
        title: '测试 · 项目群',
        projectNodeId: selfPeerId,
        projectId: 'p-1',
        projectStatus: 'in_progress',
        participants: [
          { key: USER_GLOBAL_ID, kind: 'user', nodeId: selfPeerId, label: '我' },
          { key: buildCanonicalAgentKey(selfPeerId, 'eng-1'), kind: 'task', nodeId: selfPeerId, agentId: 'eng-1', label: '工程 1 号' },
        ],
        createdAt: baseMsg.createdAt,
        updatedAt: baseMsg.createdAt,
      },
      { selfPeerId, localAgents },
    );
    assert.deepEqual(
      projTargets.map((t) => t.agentId),
      ['eng-1'],
    );

    // Prompt builders: explicit send_group_message & terminal-invisibility reminders + truncation > 3000 chars + timestamp formatting
    const longContent = '长'.repeat(MAX_WAKEUP_MESSAGE_BODY_CHARS + 500);
    const longMsg: GroupMessageRecord = { ...baseMsg, content: longContent };
    const ownerPrompt = buildOwnerWakeupPrompt([longMsg]);
    assert.ok(ownerPrompt.includes('send_group_message'));
    assert.ok(ownerPrompt.includes('原文共'));
    assert.ok(ownerPrompt.length < MAX_WAKEUP_BATCH_BODY_CHARS + 2_000);

    const dmPrompt = buildDmWakeupPrompt({
      channelId: dmChannelId,
      targetTaskId: 'eng-1',
      targetSessionId: 'sess-1',
      messages: [baseMsg],
    });
    assert.ok(dmPrompt.includes('send_group_message'));

    const mainUserPrompt = buildMainGroupUserMentionPrompt({
      targetTaskId: 'eng-1',
      targetSessionId: 'sess-1',
      messages: [baseMsg],
    });
    assert.ok(mainUserPrompt.includes('send_group_message'));

    const projPrompt = buildProjectGroupWakeupPrompt({
      channelId: projChId,
      channelTitle: '测试 · 项目群',
      targetTaskId: 'p-1',
      targetSessionId: 'sess-1',
      messages: [baseMsg],
    });
    assert.ok(projPrompt.includes('send_group_message'));

    const onboardPrompt = buildProjectOnboardingPrompt({
      projectId: 'p-1',
      projectTitle: '测试项目',
      projectChannelId: projChId,
      agentId: 'eng-1',
    });
    assert.ok(onboardPrompt.includes('测试项目'));

    assert.ok(formatWakeupMessageTime('2026-12-11T08:30:00.000Z').length > 0);
    assert.equal(formatWakeupMessageTime('not-a-date'), '');
  });
});

describe('authoritative agent hydration & archived member scrubbing', () => {
  it('hydrates renamed agent name & avatarPokemonId onto messages/participants and scrubs archived agents from active project groups', () => {
    const env = createTestEnv('node-mac-hydrate');
    try {
      env.agentsRepo.createAgent({
        id: 'eng-ren',
        nodeId: env.peerId,
        name: '妙蛙种子',
        isCoordinator: false,
        provider: 'claude',
        sessionId: 'sess-bulba',
        avatarPokemonId: 1,
        workspaceDir: env.tmpDir,
        launchCwd: env.tmpDir,
      });

      const service = createGroupChatService({
        repository: env.groupRepo,
        agentsRepository: env.agentsRepo,
        syncService: env.syncService,
        getNodeId: () => env.peerId,
      });

      const { channel } = service.ensureProjectGroupChannel({
        projectId: 'proj-hyd',
        projectNodeId: env.peerId,
        projectTitle: 'Hydration 测试',
        members: [{ agentId: 'eng-ren', agentNodeId: env.peerId }],
      });

      env.groupRepo.insertMessage({
        msgUid: 'hyd-1',
        sortKey: '0000000000001_0000_x',
        channelId: channel.id,
        senderType: 'member',
        senderName: '旧名字',
        nodeId: env.peerId,
        agentId: 'eng-ren',
        sessionId: 'sess-bulba',
        kind: 'chat',
        content: '历史消息',
      });

      // Rename & evolve agent -> messages & channel participants immediately reflect authoritative name & avatar!
      env.agentsRepo.updateAgent('eng-ren', { name: '妙蛙花', avatarPokemonId: 3 });

      const msgs = service.readMessages({ channelId: channel.id }).messages;
      assert.equal(msgs[0].senderName, '妙蛙花');
      assert.equal(msgs[0].avatarPokemonId, 3);

      const ch = service.listChannels().channels.find((c) => c.id === channel.id);
      assert.equal(ch?.lastSenderName, '妙蛙花');
      const p = ch?.participants.find((item) => item.agentId === 'eng-ren');
      assert.equal(p?.label, '妙蛙花');
      assert.equal(p?.avatarPokemonId, 3);

      // Archive agent -> scrubbed from active project channel participants while historical messages remain intact!
      env.agentsRepo.updateAgent('eng-ren', { status: 'archived' });
      const chAfterArchive = service.listChannels().channels.find((c) => c.id === channel.id);
      assert.equal(chAfterArchive?.participants.some((item) => item.agentId === 'eng-ren'), false);
      assert.equal(service.readMessages({ channelId: channel.id }).messages.length, 1);
    } finally {
      env.cleanup();
    }
  });
});
