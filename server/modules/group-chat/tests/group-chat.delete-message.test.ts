import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import {
  getOrCreateLocalDispatchToken,
  getOrCreateNodeToken,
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
import { createGroupChatRouter } from '@/modules/group-chat/group-chat.routes.js';
import { createGroupChatService, type GroupWebSocketLike } from '@/modules/group-chat/group-chat.service.js';
import { createSyncRepository, createSyncService } from '@/modules/sync/index.js';

function createNodeFixture(
  peerId: string,
  remotePeerIds: string[] = [],
  options?: { offlinePeerIds?: readonly string[] },
) {
  const db = new Database(':memory:');
  db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
  db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
  db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
  db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
  db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
  db.exec(SYNC_V3_TABLES_SCHEMA_SQL);

  // Add v3.0.0 columns to group_channels & group_messages (mirroring production migrations).
  const chCols = (db.prepare('PRAGMA table_info(group_channels)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!chCols.includes('rev')) db.exec('ALTER TABLE group_channels ADD COLUMN rev INTEGER NOT NULL DEFAULT 1');
  if (!chCols.includes('deleted_at')) db.exec('ALTER TABLE group_channels ADD COLUMN deleted_at TEXT');
  if (!chCols.includes('updated_hlc')) db.exec("ALTER TABLE group_channels ADD COLUMN updated_hlc TEXT NOT NULL DEFAULT ''");
  if (!chCols.includes('hidden')) db.exec('ALTER TABLE group_channels ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0');

  const syncRepo = createSyncRepository(() => db);
  const syncService = createSyncService({
    getSelfPeerId: () => peerId,
    repository: syncRepo,
  });
  const repository = createGroupChatRepository(() => db);
  const agentsRepository = createWorkbenchAgentsRepository(() => db);
  const offlineSet = new Set(options?.offlinePeerIds ?? []);
  const service = createGroupChatService({
    repository,
    agentsRepository,
    syncService,
    getNodeId: () => peerId,
    getNodeName: () => peerId,
    isPeerOnline: (rid) => !offlineSet.has(rid),
    listRemoteNodes: () =>
      remotePeerIds.map((rid) => ({
        id: rid,
        peerId: rid,
        name: rid,
        url: `https://10.0.0.1:3443`,
        token: 'tok',
        insecureTls: false,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      })),
  });

  return { db, syncRepo, syncService, repository, service };
}

function createFakeWs() {
  const sent: Array<Record<string, unknown>> = [];
  const ws: GroupWebSocketLike = {
    readyState: 1,
    send(data: string) {
      sent.push(JSON.parse(data) as Record<string, unknown>);
    },
    on() {
      return ws;
    },
  };
  return { ws, sent };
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

describe('v3.4.2 Single-Message Soft-Delete, Summary Recomputation & Tombstone Sync', () => {
  it('DELETE /api/group/messages/:msgUid soft-deletes, recomputes channel preview/unread, hides from read/search/around, broadcasts WS, and enforces ACL', async () => {
    const fixture = createNodeFixture('node-mac');
    const app = express();
    app.use(express.json());
    app.use('/api/group', createGroupChatRouter(fixture.service));
    const server = await startServer(app);
    const fakeWs = createFakeWs();
    fixture.service.handleWebSocketConnection(fakeWs.ws);

    try {
      const dispatchToken = getOrCreateLocalDispatchToken();
      const nodeToken = getOrCreateNodeToken();

      const first = await fixture.service.sendMessage({
        channelId: 'group',
        senderType: 'member',
        senderName: '工程 1 号',
        nodeId: 'node-mac',
        content: '第一条历史消息 alpha-keep',
        msgUid: 'msg-keep-1',
        callerActorKey: 'agent:node-mac:eng-1',
      });
      const second = await fixture.service.sendMessage({
        channelId: 'group',
        senderType: 'member',
        senderName: '工程 2 号',
        nodeId: 'node-mac',
        content: '第二条最新消息 beta-delete',
        msgUid: 'msg-del-2',
        callerActorKey: 'agent:node-mac:eng-2',
      });

      assert.equal(first.message.msgUid, 'msg-keep-1');
      assert.equal(second.message.msgUid, 'msg-del-2');
      assert.equal(fixture.service.listChannels().channels[0]?.lastMessagePreview, '第二条最新消息 beta-delete');

      // 1. Local-dispatch without X-Friday-Actor-Token MUST be rejected with 403.
      const forbiddenRes = await fetch(`${server.baseUrl}/api/group/messages/msg-del-2`, {
        method: 'DELETE',
        headers: { 'X-Dispatch-Token': dispatchToken },
      });
      assert.equal(forbiddenRes.status, 403);

      // 2. Authenticated user deletes the latest message (`msg-del-2`).
      fakeWs.sent.length = 0;
      const deleteRes = await fetch(`${server.baseUrl}/api/group/messages/msg-del-2`, {
        method: 'DELETE',
        headers: {
          'x-node-token': nodeToken,
        },
      });
      assert.equal(deleteRes.status, 200);
      const body = (await deleteRes.json()) as {
        ok: boolean;
        msgUid: string;
        channelId: string;
        deletedAt: string;
        channel: { lastMessagePreview: string | null; lastSenderName: string | null; lastMessageSortKey: string | null };
      };
      assert.equal(body.ok, true);
      assert.equal(body.msgUid, 'msg-del-2');
      assert.equal(body.channelId, 'group');
      assert.ok(body.deletedAt);
      // Channel preview & sender automatically roll back to the previous live message!
      assert.equal(body.channel.lastMessagePreview, '第一条历史消息 alpha-keep');
      assert.equal(body.channel.lastSenderName, '工程 1 号');
      assert.equal(body.channel.lastMessageSortKey, first.message.sortKey);

      // WS broadcast delivered `group_chat.message_deleted`.
      const deletedFrame = fakeWs.sent.find((frame) => frame.type === 'group_chat.message_deleted');
      assert.ok(deletedFrame);
      assert.equal(deletedFrame?.msgUid, 'msg-del-2');
      assert.equal(deletedFrame?.channelId, 'group');

      // 3. Deleted message is excluded from readMessages, searchMessages, and aroundMsgUid.
      const listed = fixture.service.readMessages({ channelId: 'group' });
      assert.deepEqual(
        listed.messages.map((m) => m.msgUid),
        ['msg-keep-1'],
      );
      const searchRes = fixture.service.searchMessages({ q: 'beta-delete', callerActorKey: 'user:global' });
      assert.equal(searchRes.total, 0);
      assert.throws(
        () => fixture.service.readMessages({ channelId: 'group', aroundMsgUid: 'msg-del-2' }),
        /not found/i,
      );

      // 4. Deleting an already-deleted or unknown msgUid returns 404.
      const secondDeleteRes = await fetch(`${server.baseUrl}/api/group/messages/msg-del-2`, {
        method: 'DELETE',
        headers: {
          'x-node-token': nodeToken,
        },
      });
      assert.equal(secondDeleteRes.status, 404);

      // 5. Deleting the last remaining message resets channel preview/at/sortKey to null.
      const finalDelRes = await fetch(`${server.baseUrl}/api/group/messages/msg-keep-1`, {
        method: 'DELETE',
        headers: {
          'x-node-token': nodeToken,
        },
      });
      assert.equal(finalDelRes.status, 200);
      const finalBody = (await finalDelRes.json()) as {
        channel: { lastMessagePreview: string | null; lastMessageAt: string | null; lastMessageSortKey: string | null };
      };
      assert.equal(finalBody.channel.lastMessagePreview, null);
      assert.equal(finalBody.channel.lastMessageAt, null);
      assert.equal(finalBody.channel.lastMessageSortKey, null);
    } finally {
      await server.close();
      fixture.db.close();
    }
  });

  it('prevents cross-node sync resurrection for both normal-order and delete-before-append replay with zero PTY wakeups', async () => {
    const nodeA = createNodeFixture('node-mac', ['node-win']);
    const nodeB = createNodeFixture('node-win', ['node-mac']);
    const fakeWsB = createFakeWs();
    nodeB.service.handleWebSocketConnection(fakeWsB.ws);

    let nodeBWakeupCount = 0;
    nodeB.service.onMessageCreated(() => {
      nodeBWakeupCount += 1;
    });

    try {
      // Case 1: Normal order — A appends msg-1 & msg-2, replicates to B, then A deletes msg-2, replicates to B.
      const m1 = await nodeA.service.sendMessage({
        channelId: 'group',
        senderType: 'user',
        content: '保留消息',
        msgUid: 'sync-msg-1',
      });
      const m2 = await nodeA.service.sendMessage({
        channelId: 'group',
        senderType: 'user',
        content: '稍后删除的消息',
        msgUid: 'sync-msg-2',
      });
      assert.ok(m1.syncOp && m2.syncOp);

      nodeB.syncService.applySyncOps([m1.syncOp, m2.syncOp], { isReplay: true });
      assert.deepEqual(
        nodeB.service.readMessages({ channelId: 'group' }).messages.map((m) => m.msgUid),
        ['sync-msg-1', 'sync-msg-2'],
      );

      fakeWsB.sent.length = 0;
      nodeBWakeupCount = 0;
      const del2 = nodeA.service.deleteMessage({ msgUid: 'sync-msg-2' });
      assert.ok(del2.syncOp);
      nodeB.syncService.applySyncOps([del2.syncOp], { isReplay: false });

      assert.deepEqual(
        nodeB.service.readMessages({ channelId: 'group' }).messages.map((m) => m.msgUid),
        ['sync-msg-1'],
      );
      assert.equal(nodeBWakeupCount, 0, 'Message deletion MUST never wake remote PTYs');
      assert.ok(
        fakeWsB.sent.some((frame) => frame.type === 'group_chat.message_deleted' && frame.msgUid === 'sync-msg-2'),
      );

      // Replaying a forged/re-emitted append with an even smaller sort_key for `sync-msg-2` MUST NOT resurrect it!
      nodeB.syncService.applySyncOps(
        [
          {
            ...m2.syncOp,
            originSeq: 999,
            payload: {
              ...m2.syncOp.payload,
              sortKey: '0000000000001_0000_node-mac:epoch:0000000001',
            },
          },
        ],
        { isReplay: true },
      );
      assert.deepEqual(
        nodeB.service.readMessages({ channelId: 'group' }).messages.map((m) => m.msgUid),
        ['sync-msg-1'],
      );

      // Case 2: Out-of-order — delete op for `sync-msg-3` arrives at B BEFORE its original append op.
      const m3 = await nodeA.service.sendMessage({
        channelId: 'group',
        senderType: 'user',
        content: '乱序到达测试消息',
        msgUid: 'sync-msg-3',
      });
      const del3 = nodeA.service.deleteMessage({ msgUid: 'sync-msg-3' });
      assert.ok(m3.syncOp && del3.syncOp);

      // Deliver delete FIRST, then deliver original append SECOND.
      nodeB.syncService.applySyncOps([del3.syncOp], { isReplay: true });
      nodeB.syncService.applySyncOps([m3.syncOp], { isReplay: true });

      assert.deepEqual(
        nodeB.service.readMessages({ channelId: 'group' }).messages.map((m) => m.msgUid),
        ['sync-msg-1'],
      );
      assert.equal(nodeB.service.searchMessages({ q: '乱序到达测试消息', callerActorKey: 'user:global' }).total, 0);
    } finally {
      nodeA.db.close();
      nodeB.db.close();
    }
  });

  it('rejects deleteMessage in archived project groups, boss oversight agent-to-agent DMs, and offline remote channels with zero DB/unread/sync_ops mutation', async () => {
    const fixture = createNodeFixture('node-mac', ['node-win'], { offlinePeerIds: ['node-win'] });
    const app = express();
    app.use(express.json());
    app.use('/api/group', createGroupChatRouter(fixture.service));
    const server = await startServer(app);
    const fakeWs = createFakeWs();
    fixture.service.handleWebSocketConnection(fakeWs.ws);

    const countSyncOps = () =>
      (fixture.db.prepare('SELECT COUNT(*) AS cnt FROM sync_ops').get() as { cnt: number }).cnt;

    try {
      const nodeToken = getOrCreateNodeToken();

      // 1. Archived project channel with an existing message.
      const archivedChannelId = 'project:00000000-0000-4000-8000-000000000901';
      fixture.repository.upsertChannel({
        id: archivedChannelId,
        kind: 'group',
        title: '归档测试 · 项目群',
        projectNodeId: 'node-mac',
        projectId: 'proj-archived-901',
        projectStatus: 'in_progress',
        participants: [
          { key: 'user:global', kind: 'user', nodeId: 'node-mac', label: '老板' },
          { key: 'agent:node-mac:eng-1', kind: 'task', nodeId: 'node-mac', taskId: 'proj-archived-901', agentId: 'eng-1', label: '工程 1 号' },
        ],
      });
      await fixture.service.sendMessage({
        channelId: archivedChannelId,
        senderType: 'member',
        senderName: '工程 1 号',
        nodeId: 'node-mac',
        agentId: 'eng-1',
        content: '归档前的最后记录',
        msgUid: 'msg-archived-1',
        callerActorKey: 'agent:node-mac:eng-1',
      });
      // Archive the project group.
      fixture.repository.upsertChannel({
        id: archivedChannelId,
        kind: 'group',
        title: '归档测试 · 项目群',
        projectNodeId: 'node-mac',
        projectId: 'proj-archived-901',
        projectStatus: 'archived',
        participants: [
          { key: 'user:global', kind: 'user', nodeId: 'node-mac', label: '老板' },
          { key: 'agent:node-mac:eng-1', kind: 'task', nodeId: 'node-mac', taskId: 'proj-archived-901', agentId: 'eng-1', label: '工程 1 号' },
        ],
      });

      // 2. Agent-to-agent oversight DM channel (boss read-only oversight).
      const oversightDmId = 'dm:agent:node-mac:eng-1__agent:node-mac:eng-2';
      fixture.repository.upsertChannel({
        id: oversightDmId,
        kind: 'dm',
        title: '工程 1 号 ↔ 工程 2 号',
        participants: [
          { key: 'agent:node-mac:eng-1', kind: 'task', nodeId: 'node-mac', taskId: 'proj-1', agentId: 'eng-1', label: '工程 1 号' },
          { key: 'agent:node-mac:eng-2', kind: 'task', nodeId: 'node-mac', taskId: 'proj-1', agentId: 'eng-2', label: '工程 2 号' },
        ],
      });
      await fixture.service.sendMessage({
        channelId: oversightDmId,
        senderType: 'member',
        senderName: '工程 1 号',
        nodeId: 'node-mac',
        agentId: 'eng-1',
        content: '两名员工内部讨论',
        msgUid: 'msg-oversight-1',
        callerActorKey: 'agent:node-mac:eng-1',
      });

      // 3. Offline remote owner project channel (`node-win` has no online checker => offline).
      const offlineChannelId = 'project:00000000-0000-4000-8000-000000000902';
      fixture.repository.upsertChannel({
        id: offlineChannelId,
        kind: 'group',
        title: '离线远端 · 项目群',
        projectNodeId: 'node-win',
        projectId: 'proj-win-902',
        projectStatus: 'in_progress',
        participants: [{ key: 'user:global', kind: 'user', nodeId: 'node-mac', label: '老板' }],
      });
      fixture.repository.insertMessage({
        msgUid: 'msg-offline-1',
        channelId: offlineChannelId,
        senderType: 'member',
        senderName: 'Win 工程',
        nodeId: 'node-win',
        kind: 'chat',
        content: '远端离线节点历史消息',
      });

      const opsBefore = countSyncOps();
      const unreadBefore = fixture.service.getUserUnreadCount();
      fakeWs.sent.length = 0;

      // A. Archived project delete -> 403 CHANNEL_ARCHIVED_READONLY
      assert.throws(
        () => fixture.service.deleteMessage({ msgUid: 'msg-archived-1', callerActorKey: 'user:global' }),
        (err: unknown) => (err as { code?: string; statusCode?: number })?.code === 'CHANNEL_ARCHIVED_READONLY' && (err as { statusCode?: number })?.statusCode === 403,
      );
      const archivedHttp = await fetch(`${server.baseUrl}/api/group/messages/msg-archived-1`, {
        method: 'DELETE',
        headers: { 'x-node-token': nodeToken },
      });
      assert.equal(archivedHttp.status, 403);

      // B. Boss oversight agent-to-agent DM delete -> 403 CHANNEL_READ_ONLY_OVERSIGHT
      assert.throws(
        () => fixture.service.deleteMessage({ msgUid: 'msg-oversight-1', callerActorKey: 'user:global' }),
        (err: unknown) => (err as { code?: string; statusCode?: number })?.code === 'CHANNEL_READ_ONLY_OVERSIGHT' && (err as { statusCode?: number })?.statusCode === 403,
      );
      const oversightHttp = await fetch(`${server.baseUrl}/api/group/messages/msg-oversight-1`, {
        method: 'DELETE',
        headers: { 'x-node-token': nodeToken },
      });
      assert.equal(oversightHttp.status, 403);

      // C. Offline owner node project delete -> 403 OWNER_NODE_OFFLINE
      assert.throws(
        () => fixture.service.deleteMessage({ msgUid: 'msg-offline-1', callerActorKey: 'user:global' }),
        (err: unknown) => (err as { code?: string; statusCode?: number })?.code === 'OWNER_NODE_OFFLINE' && (err as { statusCode?: number })?.statusCode === 403,
      );

      // Zero side effects across messages, unread count, sync_ops, and WS broadcasts!
      assert.equal(fixture.repository.getMessageByUid('msg-archived-1')?.msgUid, 'msg-archived-1');
      assert.equal(fixture.repository.getMessageByUid('msg-oversight-1')?.msgUid, 'msg-oversight-1');
      assert.equal(fixture.repository.getMessageByUid('msg-offline-1')?.msgUid, 'msg-offline-1');
      assert.equal(fixture.service.getUserUnreadCount(), unreadBefore);
      assert.equal(countSyncOps(), opsBefore);
      assert.equal(fakeWs.sent.filter((f) => f.type === 'group_chat.message_deleted').length, 0);
    } finally {
      await server.close();
      fixture.db.close();
    }
  });
});
