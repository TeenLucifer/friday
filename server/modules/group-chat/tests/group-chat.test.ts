import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import { getOrCreateLocalDispatchToken } from '@/modules/auth/index.js';
import { createGroupChatRepository, createWorkbenchAgentsRepository } from '@/modules/database/index.js';
import {
  buildDmWakeupPrompt,
  buildMainGroupUserMentionPrompt,
  buildOwnerWakeupPrompt,
  buildProjectGroupWakeupPrompt,
} from '@/modules/group-chat/group-chat.coordinator.js';
import {
  buildDmChannelId,
  buildSessionParticipantKey,
  createGroupChatCoordinator,
  createGroupChatMcpRouter,
  createGroupChatRouter,
  createGroupChatService,
  evaluateUserNotificationReason,
  formatWakeupMessageTime,
  isCoordinatorAgentId,
  isMainGroupNodeOwnedLocally,
  isSameParticipantNode,
  isValidStructuredMention,
  MAIN_GROUP_CHANNEL_ID,
  MAX_WAKEUP_BATCH_BODY_CHARS,
  MAX_WAKEUP_MESSAGE_BODY_CHARS,
  messageMentionsLocalOwner,
  messageMentionsUser,
  OWNER_READER_ID,
  parseParticipantKey,
  parseStructuredMention,
  resolveDmWakeTargets,
  resolveMainGroupOwnerMentionTargets,
  resolveMainGroupUserMentionTargets,
  resolveProjectGroupWakeTargets,
  shouldWakeGroupOwner,
  USER_READER_ID,
  validateAndNormalizeMentions,
  type GroupWebSocketLike,
} from '@/modules/group-chat/index.js';
import type { WorkbenchTaskRecord } from '@/modules/tasks/index.js';
import { WS_OPEN_STATE, type DispatchManagedPtyInput, type ManagedPtyStatusSnapshot } from '@/modules/websocket/index.js';
import type { GroupChannelRecord, GroupMessageRecord, GroupNotificationEvent } from '@/shared/types.js';

const GROUP_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS group_channels (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('group', 'dm')),
    title TEXT NOT NULL,
    avatar TEXT,
    project_node_id TEXT,
    project_id TEXT,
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

function createMemoryRepository() {
  const db = new Database(':memory:');
  db.exec(GROUP_TABLES_SQL);
  // Running schema a second time confirms idempotency.
  db.exec(GROUP_TABLES_SQL);
  return {
    db,
    repository: createGroupChatRepository(() => db),
  };
}

function createFakeWs() {
  const sent: Array<Record<string, unknown>> = [];
  const listeners = new Map<string, Set<(...args: any[]) => void>>();

  const ws: GroupWebSocketLike & {
    emit: (event: string, ...args: any[]) => void;
    sent: Array<Record<string, unknown>>;
  } = {
    readyState: WS_OPEN_STATE,
    sent,
    send(data: string) {
      sent.push(JSON.parse(data) as Record<string, unknown>);
    },
    on(event: string, listener: (...args: any[]) => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    off(event: string, listener: (...args: any[]) => void) {
      listeners.get(event)?.delete(listener);
    },
    emit(event: string, ...args: any[]) {
      for (const listener of [...(listeners.get(event) ?? [])]) {
        listener(...args);
      }
    },
  };

  return ws;
}

function makeTask(id: string, title: string, sessions: WorkbenchTaskRecord['sessions'] = []): WorkbenchTaskRecord {
  const dir = path.join(os.tmpdir(), `friday-test-${id}`);
  return {
    id,
    title,
    status: 'in_progress',
    priority: 'medium',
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

function makeSnapshot(overrides: Partial<ManagedPtyStatusSnapshot> = {}): ManagedPtyStatusSnapshot {
  return {
    taskId: 'task-a',
    provider: 'codex',
    sessionId: 'sess-1',
    ptyKey: '/tmp/repo_codex_sess-1',
    cwd: '/tmp/repo',
    alive: true,
    attachedClients: 0,
    busy: false,
    state: 'idle',
    turnCompleted: true,
    recentOutput: 'All checks passed',
    lastOutputAt: new Date().toISOString(),
    lastDispatchedAt: new Date(Date.now() - 5_000).toISOString(),
    userTypingActive: false,
    externalLockDetected: false,
    agySummary: null,
    ...overrides,
  };
}

async function startEphemeralServer(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind ephemeral server');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe('group-chat SQLite repository (multi-channel + cursors)', () => {
  it('persists messages across group & DM channels, deduplicates by msg_uid, paginates, and advances monotonic per-channel cursors', () => {
    const { db, repository } = createMemoryRepository();
    try {
      const first = repository.insertMessage({
        msgUid: 'uid-1',
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member',
        senderName: 'Task A',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: 'task-a',
        taskTitle: '后端开发',
        sessionId: 'sess-1',
        provider: 'codex',
        kind: 'chat',
        content: '已完成表迁移',
        artifacts: ['server/index.ts', 'server/index.ts'],
        mentions: ['星期五'],
        needsUserAttention: false,
      });

      assert.equal(first.deduplicated, false);
      assert.equal(first.message.id, 1);
      assert.equal(first.message.channelId, 'group');
      assert.deepEqual(first.message.artifacts, ['server/index.ts']);

      const duplicate = repository.insertMessage({
        msgUid: 'uid-1',
        senderType: 'member',
        senderName: 'Task A',
        kind: 'chat',
        content: '重复提交',
      });
      assert.equal(duplicate.deduplicated, true);
      assert.equal(duplicate.message.id, 1);

      repository.insertMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'owner',
        senderName: '星期五',
        kind: 'chat',
        content: '收到，继续下一步',
      });
      repository.insertMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'user',
        senderName: '我',
        kind: 'chat',
        content: '不错',
      });

      // Create a DM channel and insert a message inside it.
      const dmChannelId = buildDmChannelId('task:local:_friday', 'task:local:task-a');
      repository.upsertChannel({
        id: dmChannelId,
        kind: 'dm',
        title: '星期五 ↔ 后端开发',
        participants: [
          { key: 'task:local:_friday', kind: 'owner', nodeId: 'local', taskId: '_friday', label: '星期五' },
          { key: 'task:local:task-a', kind: 'task', nodeId: 'local', taskId: 'task-a', label: '后端开发' },
        ],
      });
      const dmMsg = repository.insertMessage({
        channelId: dmChannelId,
        senderType: 'owner',
        senderName: '星期五',
        taskId: '_friday',
        kind: 'chat',
        content: '单聊确认一下单测情况',
      });

      const groupAll = repository.listMessages({ channelId: 'group', limit: 10 });
      assert.equal(groupAll.messages.length, 3);
      assert.equal(groupAll.hasMore, false);

      const dmAll = repository.listMessages({ channelId: dmChannelId, limit: 10 });
      assert.equal(dmAll.messages.length, 1);
      assert.equal(dmAll.messages[0].id, dmMsg.message.id);

      const sinceOne = repository.listMessages({ channelId: 'group', sinceId: 1, limit: 10 });
      assert.deepEqual(sinceOne.messages.map((m) => m.id), [2, 3]);

      const beforeThree = repository.listMessages({ channelId: 'group', beforeId: 3, limit: 1 });
      assert.deepEqual(beforeThree.messages.map((m) => m.id), [2]);
      assert.equal(beforeThree.hasMore, true);

      // Per-channel unread and global total unread.
      assert.equal(repository.countUnread(USER_READER_ID, { channelId: 'group', excludeSenderTypes: ['user'] }), 2);
      assert.equal(repository.countUnread(USER_READER_ID, { channelId: dmChannelId, excludeSenderTypes: ['user'] }), 1);
      assert.equal(repository.countTotalUnread(USER_READER_ID, { excludeSenderTypes: ['user'] }), 3);

      repository.setCursor(USER_READER_ID, 2, 'group');
      assert.equal(repository.countUnread(USER_READER_ID, { channelId: 'group', excludeSenderTypes: ['user'] }), 0);
      assert.equal(repository.countUnread(USER_READER_ID, { channelId: dmChannelId, excludeSenderTypes: ['user'] }), 1);
      assert.equal(repository.countTotalUnread(USER_READER_ID, { excludeSenderTypes: ['user'] }), 1);

      // Monotonic guard: writing a smaller cursor must not regress.
      const cursor = repository.setCursor(USER_READER_ID, 1, 'group');
      assert.equal(cursor.lastMessageId, 2);

      // Channel list pins `'group'` first and returns unread counts.
      const channels = repository.listChannelsWithSummaries(USER_READER_ID);
      assert.equal(channels.length, 2);
      assert.equal(channels[0].id, 'group');
      assert.equal(channels[0].unreadCount, 0);
      assert.equal(channels[1].id, dmChannelId);
      assert.equal(channels[1].unreadCount, 1);
      assert.equal(channels[1].lastMessageId, dmMsg.message.id);
    } finally {
      db.close();
    }
  });
});

describe('group-chat MCP Streamable HTTP /mcp/group & REST multi-channel routes', () => {
  it('enforces pure-chat schema (no background/conclusion/post_group_report), supports symmetric DMs, and serves /channels & /members', async () => {
    const { db, repository } = createMemoryRepository();
    const activeTask = {
      ...makeTask('task-mcp', 'MCP 联调任务'),
      repos: ['claudecodeui'],
      sessions: [
        { provider: 'agy' as const, id: 'sess-mcp-1', label: '主实现' },
        { provider: 'codex' as const, id: 'sess-mcp-2', label: '并行审查' },
      ],
    };
    const unassignedTask = {
      ...makeTask('task-empty', '待派活任务'),
      repos: ['app-core'],
      sessions: [],
    };
    const doneQuietTask = {
      ...makeTask('task-done-quiet', '已完成静默任务'),
      status: 'done' as const,
      sessions: [{ provider: 'claude' as const, id: 'sess-done-1', label: '归档会话' }],
    };
    const doneAliveTask = {
      ...makeTask('task-done-alive', '已完成但仍在收尾'),
      status: 'done' as const,
      sessions: [{ provider: 'agy' as const, id: 'sess-done-live', label: '收尾会话' }],
    };
    const allTasks = [makeTask('_friday', '星期五'), activeTask, unassignedTask, doneQuietTask, doneAliveTask];

    const service = createGroupChatService({
      agentsRepository: {
        listAgents: () => [
          {
            id: '_friday',
            nodeId: 'local',
            name: '星期五',
            role: '总控',
            provider: 'agy',
            sessionId: null,
            avatarPokemonId: 493,
            workspaceDir: '/workbench/tasks/_friday',
            launchCwd: '/workbench/tasks/_friday',
            status: 'active',
          },
          {
            id: 'task-mcp',
            nodeId: 'local',
            name: '主实现',
            role: '工程全栈',
            provider: 'agy',
            sessionId: 'sess-mcp-1',
            avatarPokemonId: 7,
            workspaceDir: '/workbench/tasks/task-mcp',
            launchCwd: '/workbench/tasks/task-mcp',
            status: 'active',
          },
          {
            id: 'task-done-alive',
            nodeId: 'local',
            name: '收尾会话',
            role: '后端',
            provider: 'agy',
            sessionId: 'sess-done-live',
            avatarPokemonId: 25,
            workspaceDir: '/workbench/tasks/task-done-alive',
            launchCwd: '/workbench/tasks/task-done-alive',
            status: 'archived',
          },
          {
            id: 'task-done-quiet',
            nodeId: 'local',
            name: '归档会话',
            role: '后端',
            provider: 'claude',
            sessionId: 'sess-done-1',
            avatarPokemonId: null,
            workspaceDir: '/workbench/tasks/task-done-quiet',
            launchCwd: '/workbench/tasks/task-done-quiet',
            status: 'archived',
          },
        ] as never,
      },
      repository,
      getNodeId: () => 'local',
      getNodeName: () => 'Mac-Pro',
      tasksService: {
        readTask: async (id) => allTasks.find((task) => task.id === id) ?? null,
        listTasksPayload: async () => ({
          workbenchRoot: '/workbench',
          workbenchProjectId: 'proj-wb',
          tasksRoot: '/workbench/tasks',
          tasks: allTasks,
          availableRepos: [],
        }),
      },
      listTaskPtySnapshots: (taskId) => {
        if (taskId === 'task-mcp') {
          return [
            makeSnapshot({
              ptyKey: 'pty-mcp-1',
              taskId: 'task-mcp',
              provider: 'agy',
              sessionId: 'sess-mcp-1',
              alive: true,
              busy: true,
              state: 'running',
            }),
            makeSnapshot({
              ptyKey: 'pty-mcp-unbound',
              taskId: 'task-mcp',
              provider: 'claude',
              sessionId: null,
              alive: true,
              busy: false,
              state: 'idle',
            }),
            makeSnapshot({
              ptyKey: 'pty-plain',
              taskId: 'task-mcp',
              provider: 'plain-shell',
              sessionId: null,
              alive: true,
              busy: false,
              state: 'idle',
            }),
          ];
        }
        if (taskId === 'task-done-alive') {
          return [
            makeSnapshot({
              ptyKey: 'pty-done-live',
              taskId: 'task-done-alive',
              provider: 'agy',
              sessionId: 'sess-done-live',
              alive: true,
              busy: false,
              state: 'idle',
            }),
          ];
        }
        return [];
      },
      listAllPtySnapshots: () => [
        makeSnapshot({
          ptyKey: 'pty-mcp-unbound',
          taskId: 'task-mcp',
          provider: 'claude',
          sessionId: null,
          alive: true,
          busy: false,
          state: 'idle',
        }),
      ],
    });

    const app = express();
    app.use('/mcp/group', createGroupChatMcpRouter(service));
    app.use('/api/group', createGroupChatRouter(service));

    const { baseUrl, close } = await startEphemeralServer(app);
    try {
      const dispatchToken = getOrCreateLocalDispatchToken();
      const mcpCall = async (body: Record<string, unknown>) => {
        const res = await fetch(`${baseUrl}/mcp/group`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'X-Dispatch-Token': dispatchToken,
          },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 200);
        return (await res.json()) as any;
      };

      const initResp = await mcpCall({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      });
      assert.equal(initResp.result.serverInfo.name, 'friday-group-chat');

      const listResp = await mcpCall({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      });
      const tools = listResp.result.tools as Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }>;
      assert.deepEqual(tools.map((t) => t.name).sort(), ['list_group_members', 'read_group_messages', 'send_group_message']);

      // Confirm report-card fields (`background`, `conclusion`) are completely gone from `send_group_message`.
      const sendTool = tools.find((t) => t.name === 'send_group_message');
      const props = Object.keys(sendTool?.inputSchema?.properties ?? {});
      assert.equal(props.includes('background'), false);
      assert.equal(props.includes('conclusion'), false);
      assert.ok(props.includes('content'));
      assert.ok(props.includes('channelId'));
      assert.ok(props.includes('toTaskId'));
      assert.ok(props.includes('toNodeId'));
      assert.ok(props.includes('toMemberId'));

      // 1. Legacy `post_group_report` alias is completely removed.
      const legacyReportResp = await mcpCall({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'post_group_report',
          arguments: { taskId: 'task-mcp', content: 'legacy call' },
        },
      });
      assert.ok(legacyReportResp.error || legacyReportResp.result?.isError);

      // 2. Pure chat message in main group with artifacts writes `kind: 'chat'`.
      const groupChatResp = await mcpCall({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'send_group_message',
          arguments: {
            taskId: 'task-mcp',
            sessionId: 'sess-mcp-1',
            provider: 'agy',
            content: '已完成多房间后端改造，准备联调。',
            artifacts: ['server/modules/group-chat/group-chat.service.ts'],
            mentions: ['task:local:_friday'],
          },
        },
      });
      const parsedGroupChat = JSON.parse(groupChatResp.result.content[0].text);
      assert.equal(parsedGroupChat.ok, true);
      assert.equal(parsedGroupChat.channelId, 'group');
      assert.equal(parsedGroupChat.message.kind, 'chat');
      assert.equal(parsedGroupChat.message.background, null);
      assert.equal(parsedGroupChat.message.conclusion, null);
      assert.equal(parsedGroupChat.message.taskTitle, 'MCP 联调任务');
      assert.equal(parsedGroupChat.message.nodeName, 'Mac-Pro');
      assert.deepEqual(parsedGroupChat.message.artifacts, ['server/modules/group-chat/group-chat.service.ts']);

      // 3. Symmetric DM via MCP: `_friday` -> `task-mcp` and `task-mcp` -> `_friday` land in the EXACT same channelId.
      const dmFromOwner = await mcpCall({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'send_group_message',
          arguments: {
            taskId: '_friday',
            toTaskId: 'task-mcp',
            content: '请补充一下单测覆盖范围。',
          },
        },
      });
      const parsedDm1 = JSON.parse(dmFromOwner.result.content[0].text);
      assert.equal(parsedDm1.ok, true);
      assert.equal(parsedDm1.message.senderType, 'owner');
      assert.equal(parsedDm1.channelId, buildDmChannelId('agent:local:_friday', 'agent:local:task-mcp'));

      const dmReply = await mcpCall({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'send_group_message',
          arguments: {
            taskId: 'task-mcp',
            sessionId: 'sess-mcp-1',
            toTaskId: '_friday',
            content: '已覆盖全部单测。',
          },
        },
      });
      const parsedDm2 = JSON.parse(dmReply.result.content[0].text);
      assert.equal(parsedDm2.ok, true);
      assert.equal(parsedDm2.channelId, parsedDm1.channelId);

      // 4. `read_group_messages` isolates main group vs DM channel cleanly.
      const readDmResp = await mcpCall({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'read_group_messages',
          arguments: {
            channelId: parsedDm1.channelId,
            limit: 10,
            readerId: USER_READER_ID,
          },
        },
      });
      const parsedReadDm = JSON.parse(readDmResp.result.content[0].text);
      assert.equal(parsedReadDm.channelId, parsedDm1.channelId);
      assert.equal(parsedReadDm.messages.length, 2);

      // 5. REST `/api/group/channels`, `POST /api/group/channels/dm`, `GET/POST /api/group/messages`, `POST /api/group/read`.
      const authHeaders = {
        'Content-Type': 'application/json',
        'X-Dispatch-Token': getOrCreateLocalDispatchToken(),
      };

      const createUserDmRes = await fetch(`${baseUrl}/api/group/channels/dm`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ toTaskId: 'task-mcp' }),
      });
      assert.equal(createUserDmRes.status, 201);
      const createUserDmJson = (await createUserDmRes.json()) as any;
      assert.equal(createUserDmJson.created, true);
      assert.equal(createUserDmJson.channel.kind, 'dm');
      assert.equal(createUserDmJson.channel.id, buildDmChannelId('user:local', 'agent:local:task-mcp'));

      // Re-ensuring the same DM channel returns 200 with created=false.
      const ensureAgainRes = await fetch(`${baseUrl}/api/group/channels/dm`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ toTaskId: 'task-mcp' }),
      });
      assert.equal(ensureAgainRes.status, 200);
      const ensureAgainJson = (await ensureAgainRes.json()) as any;
      assert.equal(ensureAgainJson.created, false);
      assert.equal(ensureAgainJson.channel.id, createUserDmJson.channel.id);

      // Self-DM must be rejected with 400.
      const selfDmRes = await fetch(`${baseUrl}/api/group/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ senderType: 'member', taskId: 'task-mcp', toTaskId: 'task-mcp', content: 'self' }),
      });
      assert.equal(selfDmRes.status, 400);

      const channelsRes = await fetch(`${baseUrl}/api/group/channels`, { headers: authHeaders });
      assert.equal(channelsRes.status, 200);
      const channelsJson = (await channelsRes.json()) as any;
      assert.equal(channelsJson.channels[0].id, 'group');
      assert.ok(channelsJson.channels.some((c: { id: string }) => c.id === parsedDm1.channelId));
      assert.equal(channelsJson.totalUnreadCount, 3);

      // Marking DM channel read reduces totalUnreadCount without touching main group unread.
      const markReadRes = await fetch(`${baseUrl}/api/group/read`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ channelId: parsedDm1.channelId }),
      });
      assert.equal(markReadRes.status, 200);
      const markReadJson = (await markReadRes.json()) as any;
      assert.equal(markReadJson.channelId, parsedDm1.channelId);
      assert.equal(markReadJson.unreadCount, 0);
      assert.equal(markReadJson.totalUnreadCount, 1);

      // 6. `list_group_members` MCP & REST endpoints remain intact.
      const membersResp = await mcpCall({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'list_group_members',
          arguments: { scope: 'local', includeDone: false },
        },
      });
      const parsedMembers = JSON.parse(membersResp.result.content[0].text);
      const memberIds = parsedMembers.members.map((m: { memberId: string }) => m.memberId);
      assert.ok(memberIds.includes('local:task-mcp:sess-mcp-1'));
      // B05/B08: unbound bare-taskId PTYs without agentId and archived agents with residual PTYs
      // must NEVER surface as ghost members in `list_group_members`.
      assert.equal(memberIds.includes('local:task-mcp:pty:pty-mcp-unbound'), false);
      assert.equal(memberIds.includes('local:task-done-alive:sess-done-live'), false);
      assert.equal(memberIds.includes('local:task-done-quiet:sess-done-1'), false);

      const restMembersRes = await fetch(`${baseUrl}/api/group/members?scope=local&includeDone=true`, {
        headers: authHeaders,
      });
      assert.equal(restMembersRes.status, 200);
      const restMembers = (await restMembersRes.json()) as any;
      assert.ok(restMembers.unassignedTasks.some((t: { taskId: string }) => t.taskId === 'task-done-quiet'));
    } finally {
      await close();
      db.close();
    }
  });
});

describe('group-chat anti-disturbance notification routing', () => {
  it('keeps agent-to-agent DMs and ordinary main-group chats silent for user unless @user, needsUserAttention, or crash', async () => {
    const { db, repository } = createMemoryRepository();
    try {
      const service = createGroupChatService({
        agentsRepository: createEmptyAgentsRepo(),
        repository,
        getNodeName: () => 'MacBook',
      });
      const desktopEvents: GroupNotificationEvent[] = [];
      service.subscribeDesktopNotifications((event) => desktopEvents.push(event));

      const ws = createFakeWs();
      service.attachWebSocketClient(ws, 'visible');

      // 1. Ordinary main-group member chat: NEVER notifies user.
      const ordinary = await service.sendMessage({
        taskId: 'task-1',
        content: '完成后端表迁移',
      });
      assert.equal(ordinary.notification, null);
      assert.equal(evaluateUserNotificationReason(ordinary.message), null);
      assert.equal(desktopEvents.length, 0);

      // 2. Agent-to-agent DM without @user / needsUserAttention: NEVER notifies user, still streams over /ws/group.
      const agentDm = await service.sendMessage({
        taskId: 'task-1',
        toTaskId: 'task-2',
        content: '帮忙核对接口类型定义',
      });
      assert.equal(agentDm.notification, null);
      assert.equal(desktopEvents.length, 0);
      assert.equal(ws.sent.filter((frame) => frame.type === 'group_chat.notification').length, 0);
      const dmFrames = ws.sent.filter((frame) => frame.type === 'group_chat.message' && frame.channelId === agentDm.channelId);
      assert.equal(dmFrames.length, 1);

      // 3. Owner mentions `user:local` while browser is visible -> browser Toast only, 0 desktop SSE.
      const ownerAlert = await service.sendMessage({
        taskId: '_friday',
        senderType: 'owner',
        content: '改造已就绪，@用户 请验收',
        mentions: ['user:local'],
      });
      assert.equal(ownerAlert.notification?.target, 'browser');
      assert.equal(ownerAlert.notification?.reason, 'owner_mention');
      assert.equal(desktopEvents.length, 0);
      assert.equal(ws.sent.filter((frame) => frame.type === 'group_chat.notification').length, 1);

      // 4. Browser hidden -> desktop SSE receives crash alert with channelId.
      ws.emit('message', JSON.stringify({ type: 'visibility', visibility: 'hidden' }));
      assert.equal(service.hasVisibleBrowserClient(), false);

      const errorFallback = await service.postSystemFallback({
        taskId: 'task-1',
        sessionId: 'sess-crash',
        provider: 'codex',
        content: '进程异常退出 code=1',
        needsUserAttention: true,
      });
      assert.equal(errorFallback.notification?.target, 'desktop');
      assert.equal(errorFallback.notification?.reason, 'member_error');
      assert.equal(errorFallback.notification?.channelId, 'group');
      assert.equal(desktopEvents.length, 1);
      assert.equal(desktopEvents[0].messageId, errorFallback.message.id);
    } finally {
      db.close();
    }
  });
});

describe('group-chat coordinator: main-group owner-only wakeup, DM multi-target wakeup, auto-launch & anti-loop', () => {
  it('stays silent on normal idle turns and clean exits, and only posts system_fallback on non-zero crash exits', async () => {
    const { db, repository } = createMemoryRepository();
    try {
      const service = createGroupChatService({ agentsRepository: createEmptyAgentsRepo(), repository, getNodeName: () => 'MacBook' });
      let currentSnapshots: ManagedPtyStatusSnapshot[] = [];

      const coordinator = createGroupChatCoordinator({
        agentsRepository: createEmptyAgentsRepo(),
        workbenchRoot: os.tmpdir(),
        groupChatService: service,
        tasksService: {
          readTask: async () => null,
        },
        listAllPtySnapshots: () => currentSnapshots,
        subscribePtyLifecycle: () => () => undefined,
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
      });

      currentSnapshots = [makeSnapshot({ ptyKey: 'pty-1', taskId: 'task-a', sessionId: 'sess-a', busy: true, state: 'running' })];
      await coordinator.pollManagedPtysOnce();
      currentSnapshots = [makeSnapshot({ ptyKey: 'pty-1', taskId: 'task-a', sessionId: 'sess-a', busy: false, state: 'idle' })];
      await coordinator.pollManagedPtysOnce();

      await coordinator.handleLifecycleEvent({
        type: 'turn_idle',
        ptyKey: 'pty-1',
        taskId: 'task-a',
        provider: 'codex',
        sessionId: 'sess-a',
        cwd: os.tmpdir(),
        recentOutput: 'Done',
        lastDispatchedAt: Date.now() - 2_000,
      });
      await coordinator.handleLifecycleEvent({
        type: 'exit',
        ptyKey: 'pty-1',
        taskId: 'task-a',
        provider: 'codex',
        sessionId: 'sess-a',
        cwd: os.tmpdir(),
        exitCode: 0,
        recentOutput: 'Exited cleanly',
        lastDispatchedAt: Date.now() - 2_000,
      });
      await coordinator.handleLifecycleEvent({
        type: 'exit',
        ptyKey: 'pty-plain',
        taskId: 'task-a',
        provider: 'plain-shell',
        sessionId: null,
        cwd: os.tmpdir(),
        exitCode: 1,
        recentOutput: 'bash failed',
        lastDispatchedAt: null,
      });

      assert.equal(service.readMessages({ limit: 10 }).messages.length, 0);

      await coordinator.handleLifecycleEvent({
        type: 'exit',
        ptyKey: 'pty-3',
        taskId: 'task-c',
        provider: 'claude',
        sessionId: 'sess-c',
        cwd: os.tmpdir(),
        exitCode: 137,
        recentOutput: 'OOM killed',
        lastDispatchedAt: Date.now() - 1000,
      });

      const afterCrash = service.readMessages({ limit: 10 }).messages;
      assert.equal(afterCrash.length, 1);
      assert.equal(afterCrash[0].kind, 'system_fallback');
      assert.equal(afterCrash[0].needsUserAttention, true);
    } finally {
      db.close();
    }
  });

  it('main group strictly wakes ONLY _friday (never ordinary worker tasks) and respects typing/busy protection', async () => {
    const { db, repository } = createMemoryRepository();
    try {
      const service = createGroupChatService({ agentsRepository: createEmptyAgentsRepo(), repository, getNodeName: () => 'MacBook' });
      const fridayTask = makeTask('_friday', '星期五', [{ provider: 'agy', id: 'friday-sess-1', label: 'main' }]);
      const workerTask = makeTask('task-worker', '后端子任务', [{ provider: 'codex', id: 'worker-sess-1', label: 'impl' }]);
      let fridayBusy = true;
      let fridayTyping = false;
      const dispatches: DispatchManagedPtyInput[] = [];

      const coordinator = createGroupChatCoordinator({
        agentsRepository: createEmptyAgentsRepo(),
        workbenchRoot: os.tmpdir(),
        groupChatService: service,
        tasksService: {
          readTask: async (taskId) => (taskId === '_friday' ? fridayTask : taskId === 'task-worker' ? workerTask : null),
        },
        listTaskPtySnapshots: (taskId) => {
          if (taskId === '_friday') {
            return [makeSnapshot({
              ptyKey: 'friday-pty',
              taskId: '_friday',
              provider: 'agy',
              sessionId: 'friday-sess-1',
              busy: fridayBusy,
              state: fridayBusy ? 'running' : 'idle',
              userTypingActive: fridayTyping,
            })];
          }
          if (taskId === 'task-worker') {
            return [makeSnapshot({
              ptyKey: 'worker-pty',
              taskId: 'task-worker',
              provider: 'codex',
              sessionId: 'worker-sess-1',
              busy: false,
              state: 'idle',
            })];
          }
          return [];
        },
        listAllPtySnapshots: () => [
          makeSnapshot({
            ptyKey: 'friday-pty',
            taskId: '_friday',
            provider: 'agy',
            sessionId: 'friday-sess-1',
            busy: fridayBusy,
            state: fridayBusy ? 'running' : 'idle',
            userTypingActive: fridayTyping,
          }),
        ],
        dispatchPty: (input) => {
          dispatches.push(input);
          return {
            status: 'reused',
            ptyKey: `${input.taskId}-pty`,
            sessionId: input.sessionId ?? 'new-sess',
            provider: input.provider,
            cwd: input.cwd,
          };
        },
        subscribePtyLifecycle: () => () => undefined,
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
      });

      coordinator.start();

      // Casual user message without @mention wakes neither _friday nor ordinary workers.
      const casualUser = await service.sendMessage({ senderType: 'user', content: '大家辛苦了' });
      assert.equal(shouldWakeGroupOwner(casualUser.message), false);

      // Ordinary member messages without structured owner mention stay silent (peer-equal anti-collision),
      // and even mentioning `task:local:task-worker` NEVER wakes ordinary workers!
      await service.sendMessage({
        taskId: 'task-1',
        sessionId: 'sess-t1',
        content: '@task-worker 进度 C1',
        mentions: ['task:local:task-worker'],
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(coordinator.isOwnerWakeupPending(), false);
      assert.equal(coordinator.isTaskWakeupPending('task-worker'), false);

      // Member message explicitly mentioning `task:local:_friday` queues owner wakeup while busy (never wakes workers).
      const third = await service.sendMessage({
        taskId: 'task-2',
        content: '进度 C2，请总控验收',
        mentions: ['task:local:_friday'],
      });
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.equal(dispatches.length, 0);
      assert.equal(coordinator.isOwnerWakeupPending(), true);
      assert.equal(coordinator.isTaskWakeupPending('task-worker'), false);

      // Typing protection still defers when idle + typing.
      fridayBusy = false;
      fridayTyping = true;
      await coordinator.pollManagedPtysOnce();
      assert.equal(dispatches.length, 0);

      // Once typing finishes, coalesced wakeup delivers to _friday.
      fridayTyping = false;
      await coordinator.pollManagedPtysOnce();

      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0].taskId, '_friday');
      assert.ok(dispatches[0].prompt.includes('member=local:task-1:sess-t1'));
      assert.ok(dispatches[0].prompt.includes('进度 C1'));
      assert.ok(dispatches[0].prompt.includes('进度 C2'));
      assert.equal(repository.getCursor(OWNER_READER_ID).lastMessageId, third.message.id);

      coordinator.stop();
    } finally {
      db.close();
    }
  });

  it('DM auto-wakes target task (reuses idle PTY, queues when busy, launches default agy at trusted workbenchRoot for unassigned task, forbids self-wakeup)', async () => {
    const { db, repository } = createMemoryRepository();
    const fakeWorkbenchRoot = path.resolve(os.tmpdir(), 'friday-dm-wb');
    try {
      const service = createGroupChatService({ agentsRepository: createEmptyAgentsRepo(), repository, getNodeName: () => 'MacBook' });
      const fridayTask = makeTask('_friday', '星期五', [{ provider: 'agy', id: 'friday-sess-1' }]);
      const busyTask = makeTask('task-busy', '忙碌任务', [{ provider: 'codex', id: 'busy-sess-1' }]);
      const unassignedTask = makeTask('task-fresh', '全新未启动任务', []);
      let busyState = true;
      const dispatches: DispatchManagedPtyInput[] = [];

      const agentUpdates: Array<{ id: string; sessionId?: string | null; provider?: string }> = [];
      const mockTaskAgents = new Map<string, any>([
        [
          'task-fresh',
          {
            id: 'task-fresh',
            nodeId: 'local',
            name: '新任务',
            role: '工程全栈',
            provider: 'agy',
            sessionId: null,
            avatarPokemonId: 7,
            workspaceDir: unassignedTask.taskDir,
            launchCwd: unassignedTask.taskDir,
            status: 'active',
            createdAt: '2026-12-09T00:00:00.000Z',
            updatedAt: '2026-12-09T00:00:00.000Z',
          },
        ],
      ]);
      const coordinator = createGroupChatCoordinator({
        agentsRepository: {
          listAgents: () => [...mockTaskAgents.values()],
          getAgent: (id: string) => mockTaskAgents.get(id) ?? null,
          getAgentBySession: () => null,
          updateAgent: (id: string, patch: any) => {
            agentUpdates.push({ id, sessionId: patch.sessionId, provider: patch.provider });
            const prev = mockTaskAgents.get(id);
            if (!prev) return null;
            const next = { ...prev, ...patch };
            mockTaskAgents.set(id, next);
            return next;
          },
        },
        workbenchRoot: fakeWorkbenchRoot,
        groupChatService: service,
        tasksService: {
          readTask: async (id) =>
            [fridayTask, busyTask, unassignedTask].find((t) => t.id === id) ?? null,
        },
        listTaskPtySnapshots: (taskId) => {
          if (taskId === 'task-busy') {
            return [makeSnapshot({
              ptyKey: 'busy-pty',
              taskId: 'task-busy',
              provider: 'codex',
              sessionId: 'busy-sess-1',
              busy: busyState,
              state: busyState ? 'running' : 'idle',
            })];
          }
          if (taskId === '_friday') {
            return [makeSnapshot({
              ptyKey: 'friday-pty',
              taskId: '_friday',
              provider: 'agy',
              sessionId: 'friday-sess-1',
              busy: false,
              state: 'idle',
            })];
          }
          return [];
        },
        listAllPtySnapshots: () => [
          makeSnapshot({
            ptyKey: 'busy-pty',
            taskId: 'task-busy',
            provider: 'codex',
            sessionId: 'busy-sess-1',
            busy: busyState,
            state: busyState ? 'running' : 'idle',
          }),
        ],
        dispatchPty: (input) => {
          dispatches.push(input);
          if (!input.sessionId) {
            input.onSessionBound?.('auto-launched-agy-sess');
            return {
              status: 'created',
              ptyKey: `${input.taskId}-new-pty`,
              sessionId: 'auto-launched-agy-sess',
              provider: input.provider,
              cwd: input.cwd,
            };
          }
          return {
            status: 'reused',
            ptyKey: `${input.taskId}-pty`,
            sessionId: input.sessionId,
            provider: input.provider,
            cwd: input.cwd,
          };
        },
        subscribePtyLifecycle: () => () => undefined,
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
      });

      coordinator.start();

      // 1. `_friday` DMs unassigned `task-fresh` -> auto-launches default `agy` in `task.taskDir` (so CLI loads per-task AGENTS.md) & persists binding; `_friday` NEVER self-wakes!
      const dmFresh = await service.sendMessage({
        taskId: '_friday',
        toTaskId: 'task-fresh',
        content: '请帮我初始化新模块',
      });
      await new Promise((resolve) => setTimeout(resolve, 15));

      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0].taskId, 'task-fresh');
      assert.equal(dispatches[0].provider, 'agy');
      assert.equal(dispatches[0].sessionId, undefined);
      assert.equal(dispatches[0].cwd, unassignedTask.taskDir);
      assert.ok(dispatches[0].prompt.includes(dmFresh.channelId));
      assert.ok(dispatches[0].prompt.includes('无需再发客套回复'));
      // SSOT (`workbench_agents`): newly bound session writes exclusively to `workbench_agents.session_id`.
      assert.ok(agentUpdates.some((u) => u.id === 'task-fresh' && u.sessionId === 'auto-launched-agy-sess' && u.provider === 'agy'));

      // 2. `_friday` DMs busy `task-busy` -> queued while running, drains once idle.
      await service.sendMessage({
        taskId: '_friday',
        toTaskId: 'task-busy',
        content: '跑完当前轮后看下日志',
      });
      await new Promise((resolve) => setTimeout(resolve, 15));

      assert.equal(dispatches.length, 1);
      assert.equal(coordinator.isTaskWakeupPending('task-busy'), true);

      busyState = false;
      await coordinator.pollManagedPtysOnce();
      assert.equal(dispatches.length, 2);
      assert.equal(dispatches[1].taskId, 'task-busy');
      assert.equal(dispatches[1].provider, 'codex');
      assert.equal(dispatches[1].sessionId, 'busy-sess-1');
      assert.equal(coordinator.isTaskWakeupPending('task-busy'), false);

      // 3. User interjects in a 2-agent DM and @mentions only one agent -> only mentioned agent wakes!
      const twoAgentDm = await service.sendMessage({
        taskId: 'task-busy',
        toTaskId: 'task-fresh',
        content: '先对齐一下接口',
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
      const countBeforeInterject = dispatches.length;

      await service.sendMessage({
        channelId: twoAgentDm.channelId,
        senderType: 'user',
        content: '@task-busy 你先暂停，我来改这部分',
        mentions: ['task:local:task-busy'],
      });
      await new Promise((resolve) => setTimeout(resolve, 15));

      const afterInterject = dispatches.slice(countBeforeInterject);
      assert.equal(afterInterject.length, 1);
      assert.equal(afterInterject[0].taskId, 'task-busy');

      coordinator.stop();
    } finally {
      db.close();
    }
  });

  it('circuit-breaks excessive consecutive ordinary-agent DM hops, alerts @星期五 in main group, and resets on user intervention', async () => {
    const { db, repository } = createMemoryRepository();
    try {
      const service = createGroupChatService({ agentsRepository: createEmptyAgentsRepo(), repository, getNodeName: () => 'MacBook' });
      const taskA = makeTask('agent-a', 'Agent A', [{ provider: 'agy', id: 'sess-a' }]);
      const taskB = makeTask('agent-b', 'Agent B', [{ provider: 'agy', id: 'sess-b' }]);
      const fridayTask = makeTask('_friday', '星期五', [{ provider: 'agy', id: 'sess-friday' }]);
      const dispatches: DispatchManagedPtyInput[] = [];

      const coordinator = createGroupChatCoordinator({
        agentsRepository: createEmptyAgentsRepo(),
        workbenchRoot: os.tmpdir(),
        groupChatService: service,
        tasksService: {
          readTask: async (id) => ([taskA, taskB, fridayTask].find((t) => t.id === id) ?? null),
        },
        listTaskPtySnapshots: (taskId) => [
          makeSnapshot({
            ptyKey: `${taskId}-pty`,
            taskId,
            provider: 'agy',
            sessionId: `sess-${taskId}`,
            busy: false,
            state: 'idle',
          }),
        ],
        listAllPtySnapshots: () => [],
        dispatchPty: (input) => {
          dispatches.push(input);
          return {
            status: 'reused',
            ptyKey: `${input.taskId}-pty`,
            sessionId: input.sessionId ?? 'sess',
            provider: input.provider,
            cwd: input.cwd,
          };
        },
        subscribePtyLifecycle: () => () => undefined,
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
        maxAgentDmHops: 3,
      });

      coordinator.start();

      // Hops 1, 2, 3 succeed (alternating agent-a <-> agent-b).
      const first = await service.sendMessage({ taskId: 'agent-a', toTaskId: 'agent-b', content: 'hop 1' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await service.sendMessage({ channelId: first.channelId, taskId: 'agent-b', content: 'hop 2' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await service.sendMessage({ channelId: first.channelId, taskId: 'agent-a', content: 'hop 3' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(dispatches.filter((d) => d.taskId === 'agent-a' || d.taskId === 'agent-b').length, 3);

      // Hop 4 exceeds maxAgentDmHops=3 -> pauses agent DM auto-wakeup and posts alert in `'group'` mentioning local coordinator structured ID.
      await service.sendMessage({ channelId: first.channelId, taskId: 'agent-b', content: 'hop 4 overflow' });
      await new Promise((resolve) => setTimeout(resolve, 20));

      assert.equal(dispatches.filter((d) => d.taskId === 'agent-a' || d.taskId === 'agent-b').length, 3);
      const groupAlerts = service.readMessages({ channelId: 'group', limit: 10 }).messages;
      assert.ok(
        groupAlerts.some(
          (m) =>
            m.kind === 'system_fallback'
            && m.mentions.includes('task:local:_friday')
            && m.content.includes(first.channelId),
        ),
      );
      assert.ok(dispatches.some((d) => d.taskId === '_friday'));

      // Human intervention resets the hop counter so normal DM wakeup resumes.
      await service.sendMessage({
        channelId: first.channelId,
        senderType: 'user',
        content: '@agent-a 继续下一步',
        mentions: ['task:local:agent-a'],
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.equal(dispatches.filter((d) => d.taskId === 'agent-a' || d.taskId === 'agent-b').length, 4);

      coordinator.stop();
    } finally {
      db.close();
    }
  });

  it('never swallows queued DM or main-group messages when a busy member or owner posts a reply before turning idle', async () => {
    const { db, repository } = createMemoryRepository();
    try {
      const service = createGroupChatService({ agentsRepository: createEmptyAgentsRepo(), repository, getNodeName: () => 'MacBook' });
      const fridayTask = makeTask('_friday', '星期五', [{ provider: 'agy', id: 'friday-sess-1' }]);
      const workerTask = makeTask('task-management', '任务管理', [{ provider: 'agy', id: 'tm-sess-1' }]);
      let workerBusy = false;
      let fridayBusy = false;
      const dispatches: DispatchManagedPtyInput[] = [];

      const coordinator = createGroupChatCoordinator({
        agentsRepository: createEmptyAgentsRepo(),
        workbenchRoot: os.tmpdir(),
        groupChatService: service,
        tasksService: {
          readTask: async (id) => (id === '_friday' ? fridayTask : id === 'task-management' ? workerTask : null),
        },
        listTaskPtySnapshots: (taskId) => {
          if (taskId === 'task-management') {
            return [makeSnapshot({
              ptyKey: 'tm-pty',
              taskId: 'task-management',
              provider: 'agy',
              sessionId: 'tm-sess-1',
              busy: workerBusy,
              state: workerBusy ? 'running' : 'idle',
            })];
          }
          if (taskId === '_friday') {
            return [makeSnapshot({
              ptyKey: 'friday-pty',
              taskId: '_friday',
              provider: 'agy',
              sessionId: 'friday-sess-1',
              busy: fridayBusy,
              state: fridayBusy ? 'running' : 'idle',
            })];
          }
          return [];
        },
        listAllPtySnapshots: () => [
          makeSnapshot({
            ptyKey: 'tm-pty',
            taskId: 'task-management',
            provider: 'agy',
            sessionId: 'tm-sess-1',
            busy: workerBusy,
            state: workerBusy ? 'running' : 'idle',
          }),
          makeSnapshot({
            ptyKey: 'friday-pty',
            taskId: '_friday',
            provider: 'agy',
            sessionId: 'friday-sess-1',
            busy: fridayBusy,
            state: fridayBusy ? 'running' : 'idle',
          }),
        ],
        dispatchPty: (input) => {
          dispatches.push(input);
          return {
            status: 'reused',
            ptyKey: `${input.taskId}-pty`,
            sessionId: input.sessionId ?? 'sess',
            provider: input.provider,
            cwd: input.cwd,
          };
        },
        subscribePtyLifecycle: () => () => undefined,
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
      });

      coordinator.start();

      // --- Part 1: Member DM busy-queue regression ---
      // 1. `_friday` sends message A -> `task-management` receives it immediately (cursor advances to A).
      const msgA = await service.sendMessage({
        taskId: '_friday',
        toTaskId: 'task-management',
        content: '消息A：请先处理第一个任务',
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0].taskId, 'task-management');
      assert.equal(repository.getCursor('task:local:task-management', msgA.channelId).lastMessageId, msgA.message.id);

      // 2. `task-management` is now busy working on A; meanwhile `_friday` sends queued messages B and C.
      workerBusy = true;
      fridayBusy = true;
      const msgB = await service.sendMessage({
        channelId: msgA.channelId,
        taskId: '_friday',
        content: '消息B：顺便补上边界校验',
      });
      const msgC = await service.sendMessage({
        channelId: msgA.channelId,
        taskId: '_friday',
        content: '消息C：完成后一起验证',
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(dispatches.length, 1);
      assert.equal(coordinator.isTaskWakeupPending('task-management'), true);

      // 3. Before turning idle, `task-management` finishes A and replies D!
      //    Its cursor MUST NOT jump to D and swallow B & C.
      const msgD = await service.sendMessage({
        channelId: msgA.channelId,
        taskId: 'task-management',
        content: '消息D：任务A已完成汇报',
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(repository.getCursor('task:local:task-management', msgA.channelId).lastMessageId, msgA.message.id);

      // 4. `task-management` becomes idle -> MUST deliver BOTH B and C in one batch, and MUST NOT include its own D.
      workerBusy = false;
      await coordinator.pollManagedPtysOnce();
      const workerDispatches = dispatches.filter((d) => d.taskId === 'task-management');
      assert.equal(workerDispatches.length, 2);
      assert.ok(workerDispatches[1].prompt.includes('消息B：顺便补上边界校验'));
      assert.ok(workerDispatches[1].prompt.includes('消息C：完成后一起验证'));
      assert.equal(workerDispatches[1].prompt.includes('消息D：任务A已完成汇报'), false);
      assert.equal(repository.getCursor('task:local:task-management', msgA.channelId).lastMessageId, msgC.message.id);
      assert.equal(coordinator.isTaskWakeupPending('task-management'), false);

      // --- Part 2: Owner (`_friday`) busy-queue regression in BOTH main group and DM ---
      // 5. While `_friday` is still busy, user pings `task:local:_friday` in `'group'`, and `_friday` posts an owner reply in `'group'` AND in DM before turning idle.
      const userGroupMsg = await service.sendMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'user',
        content: '@星期五 中途插一句：记得检查主群队列',
        mentions: ['task:local:_friday'],
      });
      await service.sendMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        taskId: '_friday',
        senderType: 'owner',
        content: '星期五上一轮的群内回复',
      });
      await service.sendMessage({
        channelId: msgA.channelId,
        taskId: '_friday',
        senderType: 'owner',
        content: '星期五上一轮的单聊回复',
      });
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Neither main group cursor nor DM cursor for `_friday` should have jumped past undelivered messages (`userGroupMsg` / `msgD`).
      assert.equal(repository.getCursor(OWNER_READER_ID, MAIN_GROUP_CHANNEL_ID).lastMessageId, 0);
      assert.equal(repository.getCursor(OWNER_READER_ID, msgA.channelId).lastMessageId, 0);

      // 6. `_friday` turns idle -> drains queued main-group user message AND queued DM reply D without swallowing either!
      fridayBusy = false;
      await coordinator.pollManagedPtysOnce();
      await coordinator.pollManagedPtysOnce();

      const fridayDispatches = dispatches.filter((d) => d.taskId === '_friday');
      assert.equal(fridayDispatches.length, 2);
      const combinedFridayPrompts = fridayDispatches.map((d) => d.prompt).join('\n---\n');
      assert.ok(combinedFridayPrompts.includes('中途插一句：记得检查主群队列'));
      assert.ok(combinedFridayPrompts.includes('消息D：任务A已完成汇报'));
      assert.equal(combinedFridayPrompts.includes('星期五上一轮的群内回复'), false);
      assert.equal(combinedFridayPrompts.includes('星期五上一轮的单聊回复'), false);
      assert.equal(repository.getCursor(OWNER_READER_ID, MAIN_GROUP_CHANNEL_ID).lastMessageId, userGroupMsg.message.id);
      assert.equal(repository.getCursor(OWNER_READER_ID, msgA.channelId).lastMessageId, msgD.message.id);

      coordinator.stop();
    } finally {
      db.close();
    }
  });

  it('supports session-level DMs across parallel sessions under the same task without cross-talk, including sibling-session DMs and cold resume', async () => {
    const { db, repository } = createMemoryRepository();
    try {
      const adasTask = makeTask('adas-development', '智驾开发', [
        { provider: 'agy', id: 'sess-a', label: '感知联调' },
        { provider: 'codex', id: 'sess-b', label: '规控压测' },
        { provider: 'claude', id: 'sess-c' }, // unlabeled -> falls back to taskTitle
      ]);
      const fridayTask = makeTask('_friday', '星期五', [{ provider: 'agy', id: 'friday-sess-1', label: '总控' }]);
      const service = createGroupChatService({
        agentsRepository: createEmptyAgentsRepo(),
        repository,
        getNodeName: () => 'MacBook',
        tasksService: {
          readTask: async (id) => (id === 'adas-development' ? adasTask : id === '_friday' ? fridayTask : null),
        },
      });

      let sessABusy = true;
      let sessBAlive = true;
      const dispatches: DispatchManagedPtyInput[] = [];

      const coordinator = createGroupChatCoordinator({
        agentsRepository: createEmptyAgentsRepo(),
        workbenchRoot: os.tmpdir(),
        groupChatService: service,
        tasksService: {
          readTask: async (id) => (id === 'adas-development' ? adasTask : id === '_friday' ? fridayTask : null),
        },
        listTaskPtySnapshots: (taskId) => {
          if (taskId !== 'adas-development') return [];
          const list: ManagedPtyStatusSnapshot[] = [
            makeSnapshot({
              ptyKey: 'adas-pty-a',
              taskId: 'adas-development',
              provider: 'agy',
              sessionId: 'sess-a',
              alive: true,
              busy: sessABusy,
              state: sessABusy ? 'running' : 'idle',
            }),
          ];
          if (sessBAlive) {
            list.push(
              makeSnapshot({
                ptyKey: 'adas-pty-b',
                taskId: 'adas-development',
                provider: 'codex',
                sessionId: 'sess-b',
                alive: true,
                busy: false,
                state: 'idle',
              }),
            );
          }
          return list;
        },
        listAllPtySnapshots: () => [
          makeSnapshot({
            ptyKey: 'adas-pty-a',
            taskId: 'adas-development',
            provider: 'agy',
            sessionId: 'sess-a',
            alive: true,
            busy: sessABusy,
            state: sessABusy ? 'running' : 'idle',
          }),
        ],
        dispatchPty: (input) => {
          dispatches.push(input);
          return {
            status: input.sessionId === 'sess-b' && !sessBAlive ? 'created' : 'reused',
            ptyKey: `pty-${input.sessionId ?? 'new'}`,
            sessionId: input.sessionId ?? 'new-sess',
            provider: input.provider,
            cwd: input.cwd,
          };
        },
        subscribePtyLifecycle: () => () => undefined,
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
      });

      coordinator.start();

      // 1. User opens session-level DM via `toMemberId` (labeled) and `toSessionId` (unlabeled fallback) vs legacy task-level DM.
      const dmUserA = await service.ensureDmChannel({ toMemberId: 'local:adas-development:sess-a' });
      const dmUserC = await service.ensureDmChannel({ toTaskId: 'adas-development', toSessionId: 'sess-c' });
      const dmUserTaskLegacy = await service.ensureDmChannel({ toTaskId: 'adas-development' });

      assert.equal(dmUserA.channel.id, buildDmChannelId('user:local', buildSessionParticipantKey('local', 'adas-development', 'sess-a')));
      const partA = dmUserA.channel.participants.find((p) => p.kind === 'session');
      assert.equal(partA?.sessionId, 'sess-a');
      assert.equal(partA?.sessionLabel, '感知联调');
      assert.equal(partA?.taskTitle, '智驾开发');
      assert.equal(partA?.label, '感知联调');

      const partC = dmUserC.channel.participants.find((p) => p.kind === 'session');
      assert.equal(partC?.sessionId, 'sess-c');
      assert.equal(partC?.label, '智驾开发'); // unlabeled falls back to taskTitle

      assert.equal(dmUserTaskLegacy.channel.id, buildDmChannelId('user:local', 'task:local:adas-development'));

      // 2. `_friday` DMs busy `sess-a` -> queued ONLY for `sess-a`. Meanwhile `_friday` DMs idle `sess-b` -> `sess-b` wakes IMMEDIATELY!
      const dmFridayA = await service.sendMessage({
        taskId: '_friday',
        toMemberId: 'local:adas-development:sess-a',
        content: '给感知联调的新任务',
      });
      const dmFridayB = await service.sendMessage({
        taskId: '_friday',
        toTaskId: 'adas-development',
        toSessionId: 'sess-b',
        content: '给规控压测的新任务',
      });
      await new Promise((resolve) => setTimeout(resolve, 15));

      assert.notEqual(dmFridayA.channelId, dmFridayB.channelId);
      assert.equal(coordinator.isTaskWakeupPending('adas-development', 'sess-a'), true);
      assert.equal(coordinator.isTaskWakeupPending('adas-development', 'sess-b'), false);
      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0].taskId, 'adas-development');
      assert.equal(dispatches[0].sessionId, 'sess-b');
      assert.equal(dispatches[0].provider, 'codex');
      assert.ok(dispatches[0].prompt.includes('给规控压测的新任务'));

      // 3. `sess-a` turns idle -> drains ONLY `sess-a`'s queued DM (never mixes with `sess-b`).
      sessABusy = false;
      await coordinator.pollManagedPtysOnce();
      assert.equal(dispatches.length, 2);
      assert.equal(dispatches[1].sessionId, 'sess-a');
      assert.equal(dispatches[1].provider, 'agy');
      assert.ok(dispatches[1].prompt.includes('给感知联调的新任务'));

      // 4. Parallel sibling sessions `sess-a` <-> `sess-b` DM each other directly under the SAME task!
      const siblingDm1 = await service.sendMessage({
        taskId: 'adas-development',
        sessionId: 'sess-a',
        toTaskId: 'adas-development',
        toSessionId: 'sess-b',
        content: '感知模块输出格式已就绪，请规控联调',
      });
      await new Promise((resolve) => setTimeout(resolve, 15));

      assert.equal(
        siblingDm1.channelId,
        buildDmChannelId(
          buildSessionParticipantKey('local', 'adas-development', 'sess-a'),
          buildSessionParticipantKey('local', 'adas-development', 'sess-b'),
        ),
      );
      assert.equal(dispatches.length, 3);
      assert.equal(dispatches[2].sessionId, 'sess-b');
      assert.ok(dispatches[2].prompt.includes('感知模块输出格式已就绪'));

      // `sess-b` replies via toSessionId='sess-a' -> hits EXACT SAME symmetric channel and wakes ONLY `sess-a`!
      const siblingDm2 = await service.sendMessage({
        taskId: 'adas-development',
        sessionId: 'sess-b',
        toTaskId: 'adas-development',
        toSessionId: 'sess-a',
        content: '收到，规控已接入验证',
      });
      await new Promise((resolve) => setTimeout(resolve, 15));

      assert.equal(siblingDm2.channelId, siblingDm1.channelId);
      assert.equal(dispatches.length, 4);
      assert.equal(dispatches[3].sessionId, 'sess-a');
      assert.ok(dispatches[3].prompt.includes('收到，规控已接入验证'));

      // 5. Cold resume: when `sess-b` has hibernated (no live PTY), DM to `sess-b` precisely cold-resumes `sess-b` (codex)!
      sessBAlive = false;
      await service.sendMessage({
        channelId: dmFridayB.channelId,
        taskId: '_friday',
        content: '休眠冷唤醒规控压测',
      });
      await new Promise((resolve) => setTimeout(resolve, 15));

      assert.equal(dispatches.length, 5);
      assert.equal(dispatches[4].sessionId, 'sess-b');
      assert.equal(dispatches[4].provider, 'codex');
      assert.ok(dispatches[4].prompt.includes('休眠冷唤醒规控压测'));

      coordinator.stop();
    } finally {
      db.close();
    }
  });

  it('allows boss (user) to @mention any specific session/member in main group for precise wakeup while blocking member-to-member main-group wakeups', async () => {
    const { db, repository } = createMemoryRepository();
    try {
      const adasTask = makeTask('adas-development', '智驾开发', [
        { provider: 'agy', id: 'sess-1', label: '感知联调' },
        { provider: 'codex', id: 'sess-2', label: '规控压测' },
      ]);
      const fridayTask = makeTask('_friday', '星期五', [{ provider: 'agy', id: 'friday-sess-1', label: '总控' }]);
      const allTasks = [fridayTask, adasTask];

      const service = createGroupChatService({
        agentsRepository: createEmptyAgentsRepo(),
        repository,
        getNodeName: () => 'MacBook',
        tasksService: {
          readTask: async (id) => allTasks.find((t) => t.id === id) ?? null,
          listTasksPayload: async () => ({
            workbenchRoot: '/workbench',
            workbenchProjectId: 'proj-wb',
            tasksRoot: '/workbench/tasks',
            tasks: allTasks,
            availableRepos: [],
          }),
        },
        listTaskPtySnapshots: (taskId) => {
          if (taskId === 'adas-development') {
            return [
              makeSnapshot({ ptyKey: 'adas-pty-1', taskId: 'adas-development', provider: 'agy', sessionId: 'sess-1', busy: false, state: 'idle' }),
              makeSnapshot({ ptyKey: 'adas-pty-2', taskId: 'adas-development', provider: 'codex', sessionId: 'sess-2', busy: false, state: 'idle' }),
            ];
          }
          if (taskId === '_friday') {
            return [makeSnapshot({ ptyKey: 'friday-pty', taskId: '_friday', provider: 'agy', sessionId: 'friday-sess-1', busy: false, state: 'idle' })];
          }
          return [];
        },
        listAllPtySnapshots: () => [],
      });

      const dispatches: DispatchManagedPtyInput[] = [];
      const coordinator = createGroupChatCoordinator({
        agentsRepository: createEmptyAgentsRepo(),
        workbenchRoot: os.tmpdir(),
        groupChatService: service,
        tasksService: {
          readTask: async (id) => allTasks.find((t) => t.id === id) ?? null,
        },
        listTaskPtySnapshots: (taskId) => {
          if (taskId === 'adas-development') {
            return [
              makeSnapshot({ ptyKey: 'adas-pty-1', taskId: 'adas-development', provider: 'agy', sessionId: 'sess-1', busy: false, state: 'idle' }),
              makeSnapshot({ ptyKey: 'adas-pty-2', taskId: 'adas-development', provider: 'codex', sessionId: 'sess-2', busy: false, state: 'idle' }),
            ];
          }
          if (taskId === '_friday') {
            return [makeSnapshot({ ptyKey: 'friday-pty', taskId: '_friday', provider: 'agy', sessionId: 'friday-sess-1', busy: false, state: 'idle' })];
          }
          return [];
        },
        listAllPtySnapshots: () => [],
        dispatchPty: (input) => {
          dispatches.push(input);
          return {
            status: 'reused',
            ptyKey: `pty-${input.sessionId ?? input.taskId}`,
            sessionId: input.sessionId ?? 'sess',
            provider: input.provider,
            cwd: input.cwd,
          };
        },
        subscribePtyLifecycle: () => () => undefined,
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
      });

      coordinator.start();

      // Seed earlier unrelated chatter in main group -> under peer-equal rules, unmentioned message wakes NOBODY!
      await service.sendMessage({ taskId: 'other-task', content: '历史无关群聊消息不应该发给被点名成员' });
      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.equal(dispatches.length, 0);

      // 1. Ordinary member mentions another member in main group -> NEVER wakes `sess-1` or `sess-2` (nor `_friday` unless mentioned)!
      await service.sendMessage({
        taskId: 'other-task',
        content: '@local:adas-development:sess-1 普通成员群内点名不应唤醒你',
        mentions: ['local:adas-development:sess-1'],
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(dispatches.filter((d) => d.taskId === 'adas-development').length, 0);
      assert.equal(dispatches.filter((d) => d.taskId === '_friday').length, 0);

      // 1b. Ordinary member explicitly mentions `task:local:_friday` + worker -> wakes ONLY `_friday`, NEVER wakes worker!
      await service.sendMessage({
        taskId: 'other-task',
        content: '汇报进度给总控',
        mentions: ['task:local:_friday', 'local:adas-development:sess-1'],
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(dispatches.filter((d) => d.taskId === 'adas-development').length, 0);
      assert.equal(dispatches.filter((d) => d.taskId === '_friday').length, 1);

      // 2. Boss (user) mentions explicit `memberId` in main group -> wakes ONLY `sess-1` with `[总工作群 · 用户 @了你]`, never `_friday` or `sess-2`!
      await service.sendMessage({
        senderType: 'user',
        content: '请帮我核查感知延迟',
        mentions: ['local:adas-development:sess-1'],
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      const adasDispatches1 = dispatches.filter((d) => d.taskId === 'adas-development');
      assert.equal(adasDispatches1.length, 1);
      assert.equal(adasDispatches1[0].sessionId, 'sess-1');
      assert.ok(adasDispatches1[0].prompt.includes('[总工作群 · 用户 @了你'));
      assert.ok(adasDispatches1[0].prompt.includes('请帮我核查感知延迟'));
      assert.equal(adasDispatches1[0].prompt.includes('历史无关群聊消息不应该发给被点名成员'), false);
      assert.equal(dispatches.filter((d) => d.taskId === '_friday').length, 1);

      // 3. Boss mentions `session:local:adas-development:sess-2` -> wakes ONLY `sess-2`!
      await service.sendMessage({
        senderType: 'user',
        content: '@规控压测 顺便跑一轮回归',
        mentions: ['session:local:adas-development:sess-2'],
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      const adasDispatches2 = dispatches.filter((d) => d.taskId === 'adas-development');
      assert.equal(adasDispatches2.length, 2);
      assert.equal(adasDispatches2[1].sessionId, 'sess-2');
      assert.equal(adasDispatches2[1].provider, 'codex');
      assert.ok(adasDispatches2[1].prompt.includes('[总工作群 · 用户 @了你'));

      // 4. Boss mentions remote node memberId -> local machine does NOT wake any local member!
      const countBeforeRemoteMention = dispatches.length;
      await service.sendMessage({
        senderType: 'user',
        content: '远端节点任务请检查',
        mentions: ['node-remote-win:adas-development:sess-1'],
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(dispatches.length, countBeforeRemoteMention);

      // 5. Boss mentions BOTH `task:local:_friday` and `local:adas-development:sess-1` -> wakes BOTH `_friday` and `sess-1`!
      await service.sendMessage({
        senderType: 'user',
        content: '@星期五 @感知联调 一起对齐一下上线窗口',
        mentions: ['task:local:_friday', 'local:adas-development:sess-1'],
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(dispatches.filter((d) => d.taskId === '_friday').length, 2);
      assert.equal(dispatches.filter((d) => d.taskId === 'adas-development' && d.sessionId === 'sess-1').length, 2);

      coordinator.stop();
    } finally {
      db.close();
    }
  });

  it('precisely wakes targeted _friday sessions (@星期五-high / fast / local:_friday:<sid>) without double-wakeup, preserves generic @星期五, and blocks non-user escalation', async () => {
    const { db, repository } = createMemoryRepository();
    try {
      const fridayTask = makeTask('_friday', '星期五', [
        { provider: 'agy', id: 'friday-high-sid', label: 'high' },
        { provider: 'agy', id: 'friday-medium-sid', label: '星期五-medium' },
        { provider: 'codex', id: 'friday-fast-sid', label: 'fast' },
      ]);
      const adasTask = makeTask('adas-development', 'ADAS 开发', [
        { provider: 'agy', id: 'adas-sess-1', label: '感知联调' },
      ]);
      const allTasks = [fridayTask, adasTask];

      const makeOwnerSnap = (sessionId: string, provider: 'agy' | 'codex'): ManagedPtyStatusSnapshot => ({
        taskId: '_friday',
        provider,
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
      });

      const listSnapshots = (taskId: string): ManagedPtyStatusSnapshot[] => {
        if (taskId === '_friday') {
          return [
            makeOwnerSnap('friday-high-sid', 'agy'),
            makeOwnerSnap('friday-medium-sid', 'agy'),
            makeOwnerSnap('friday-fast-sid', 'codex'),
          ];
        }
        if (taskId === 'adas-development') {
          return [
            {
              ...makeOwnerSnap('adas-sess-1', 'agy'),
              taskId: 'adas-development',
              ptyKey: 'pty-adas-1',
            },
          ];
        }
        return [];
      };

      const service = createGroupChatService({
        agentsRepository: createEmptyAgentsRepo(),
        repository,
        getNodeName: () => 'Mac-Hub',
        tasksService: {
          readTask: async (id) => allTasks.find((t) => t.id === id) ?? null,
          listTasksPayload: async () => ({
            workbenchRoot: os.tmpdir(),
            workbenchProjectId: 'proj-wb',
            tasksRoot: path.join(os.tmpdir(), 'tasks'),
            tasks: allTasks,
            availableRepos: [],
          }),
        },
        listTaskPtySnapshots: listSnapshots,
        listAllPtySnapshots: () => [],
      });

      const dispatches: DispatchManagedPtyInput[] = [];
      const coordinator = createGroupChatCoordinator({
        agentsRepository: createEmptyAgentsRepo(),
        workbenchRoot: os.tmpdir(),
        groupChatService: service,
        tasksService: {
          readTask: async (id) => allTasks.find((t) => t.id === id) ?? null,
        },
        listTaskPtySnapshots: listSnapshots,
        listAllPtySnapshots: () => [],
        dispatchPty: (input) => {
          dispatches.push(input);
          return {
            status: 'reused',
            ptyKey: `pty-${input.sessionId ?? input.taskId}`,
            sessionId: input.sessionId ?? 'friday-high-sid',
            provider: input.provider,
            cwd: input.cwd,
          };
        },
        subscribePtyLifecycle: () => () => undefined,
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
      });

      coordinator.start();

      // 1. User mentions explicit structured session ID (`local:_friday:friday-high-sid`)
      //    -> wakes ONLY `friday-high-sid` ONCE (strictly no double wakeup!).
      const msgHigh = await service.sendMessage({
        senderType: 'user',
        content: '@星期五-high 紧急核查一下总群断档',
        mentions: ['local:_friday:friday-high-sid'],
      });
      assert.equal(shouldWakeGroupOwner(msgHigh.message), true);
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0].taskId, '_friday');
      assert.equal(dispatches[0].sessionId, 'friday-high-sid');
      assert.equal(dispatches[0].provider, 'agy');
      assert.ok(dispatches[0].prompt.includes('[总工作群新消息'));
      assert.ok(dispatches[0].prompt.includes('紧急核查一下总群断档'));
      assert.equal(repository.getCursor(OWNER_READER_ID, MAIN_GROUP_CHANNEL_ID).lastMessageId, msgHigh.message.id);

      // 2. User posts structured `session:local:_friday:friday-fast-sid` -> wakes ONLY `friday-fast-sid` (`codex`) ONCE!
      const msgFast = await service.sendMessage({
        senderType: 'user',
        content: '@星期五-fast 顺手查一下日志',
        mentions: ['session:local:_friday:friday-fast-sid'],
      });
      assert.equal(shouldWakeGroupOwner(msgFast.message), true);
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(dispatches.length, 2);
      assert.equal(dispatches[1].taskId, '_friday');
      assert.equal(dispatches[1].sessionId, 'friday-fast-sid');
      assert.equal(dispatches[1].provider, 'codex');
      assert.ok(dispatches[1].prompt.includes('顺手查一下日志'));
      // Cursor advanced from msgHigh so msgFast does not re-send msgHigh.
      assert.equal(dispatches[1].prompt.includes('紧急核查一下总群断档'), false);

      // 3. User posts structured `local:_friday:friday-medium-sid` -> wakes ONLY `friday-medium-sid` ONCE!
      await service.sendMessage({
        senderType: 'user',
        content: '@星期五-medium 复核方案细节',
        mentions: ['local:_friday:friday-medium-sid'],
      });
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(dispatches.length, 3);
      assert.equal(dispatches[2].taskId, '_friday');
      assert.equal(dispatches[2].sessionId, 'friday-medium-sid');

      // 4. User posts canonical `task:local:_friday` -> wakes main owner ONCE!
      await service.sendMessage({
        senderType: 'user',
        content: '@星期五 汇总今日进度',
        mentions: ['task:local:_friday'],
      });
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(dispatches.length, 4);
      assert.equal(dispatches[3].taskId, '_friday');
      assert.ok(dispatches[3].prompt.includes('汇总今日进度'));

      // 5. User mentions BOTH `local:_friday:friday-fast-sid` and ordinary member `local:adas-development:adas-sess-1` -> wakes BOTH precisely with NO extra generic owner wakeup!
      await service.sendMessage({
        senderType: 'user',
        content: '@星期五-fast @感知联调 联合联调一下',
        mentions: ['local:_friday:friday-fast-sid', 'local:adas-development:adas-sess-1'],
      });
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(dispatches.length, 6);
      const batch5 = dispatches.slice(4);
      const ownerHit = batch5.find((d) => d.taskId === '_friday');
      const memberHit = batch5.find((d) => d.taskId === 'adas-development');
      assert.ok(ownerHit);
      assert.equal(ownerHit.sessionId, 'friday-fast-sid');
      assert.ok(memberHit);
      assert.equal(memberHit.sessionId, 'adas-sess-1');
      assert.ok(memberHit.prompt.includes('[总工作群 · 用户 @了你'));

      // 6. Ordinary member (`senderType: 'member'`) posts structured owner + member mentions in main group
      //    -> wakes ONLY `_friday` (owner), NEVER escalates to wake ordinary member `adas-development`!
      const beforeMemberCount = dispatches.length;
      await service.sendMessage({
        taskId: 'worker-a',
        content: '@星期五-high @感知联调 普通成员发群消息不能越权唤醒其他普通成员',
        mentions: ['local:_friday:friday-high-sid', 'local:adas-development:adas-sess-1'],
      });
      await new Promise((resolve) => setTimeout(resolve, 30));

      const memberTriggered = dispatches.slice(beforeMemberCount);
      assert.equal(memberTriggered.length, 1);
      assert.equal(memberTriggered[0].taskId, '_friday');
      assert.equal(memberTriggered.some((d) => d.taskId === 'adas-development'), false);

      coordinator.stop();
    } finally {
      db.close();
    }
  });

  it('resolves _friday senderName and DM participants at session granularity (星期五 · <label>) with anti-self-wakeup, cursor isolation, and legacy channelId compatibility', async () => {
    const { db, repository } = createMemoryRepository();
    try {
      const fridayTask = makeTask('_friday', '星期五', [
        { provider: 'agy', id: 'friday-high-sid', label: 'high' },
        { provider: 'agy', id: 'friday-medium-sid', label: '星期五-medium' },
        { provider: 'codex', id: 'friday-fast-sid', label: 'fast' },
        { provider: 'agy', id: 'friday-unlabeled-sid' },
      ]);
      const adasTask = makeTask('adas-development', 'ADAS 开发', [
        { provider: 'agy', id: 'adas-sess-1', label: '感知联调' },
      ]);
      const allTasks = [fridayTask, adasTask];

      const makeSnap = (
        taskId: string,
        sessionId: string,
        provider: 'agy' | 'codex',
      ): ManagedPtyStatusSnapshot => ({
        taskId,
        provider,
        sessionId,
        ptyKey: `pty-${taskId}-${sessionId}`,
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
      });

      const listSnapshots = (taskId: string): ManagedPtyStatusSnapshot[] => {
        if (taskId === '_friday') {
          return [
            makeSnap('_friday', 'friday-high-sid', 'agy'),
            makeSnap('_friday', 'friday-medium-sid', 'agy'),
            makeSnap('_friday', 'friday-fast-sid', 'codex'),
          ];
        }
        if (taskId === 'adas-development') {
          return [makeSnap('adas-development', 'adas-sess-1', 'agy')];
        }
        return [];
      };

      const service = createGroupChatService({
        agentsRepository: createEmptyAgentsRepo(),
        repository,
        getNodeName: () => 'Mac-Hub',
        tasksService: {
          readTask: async (id) => allTasks.find((t) => t.id === id) ?? null,
          listTasksPayload: async () => ({
            workbenchRoot: os.tmpdir(),
            workbenchProjectId: 'proj-wb',
            tasksRoot: path.join(os.tmpdir(), 'tasks'),
            tasks: allTasks,
            availableRepos: [],
          }),
        },
        listTaskPtySnapshots: listSnapshots,
        listAllPtySnapshots: () => [],
      });

      const dispatches: DispatchManagedPtyInput[] = [];
      const coordinator = createGroupChatCoordinator({
        agentsRepository: createEmptyAgentsRepo(),
        workbenchRoot: os.tmpdir(),
        groupChatService: service,
        tasksService: {
          readTask: async (id) => allTasks.find((t) => t.id === id) ?? null,
        },
        listTaskPtySnapshots: listSnapshots,
        listAllPtySnapshots: () => [],
        dispatchPty: (input) => {
          dispatches.push(input);
          return {
            status: 'reused',
            ptyKey: `pty-${input.taskId}-${input.sessionId ?? 'default'}`,
            sessionId: input.sessionId ?? 'default',
            provider: input.provider,
            cwd: input.cwd,
          };
        },
        subscribePtyLifecycle: () => () => undefined,
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
      });

      coordinator.start();

      // 1. Main group senderName resolves to `星期五 · <label>` when sessionId has a label, and falls back to `星期五`.
      const highGroupMsg = await service.sendMessage({
        taskId: '_friday',
        sessionId: 'friday-high-sid',
        content: 'high 会话在总群发言',
      });
      assert.equal(highGroupMsg.message.senderType, 'owner');
      assert.equal(highGroupMsg.message.senderName, '星期五 · high');

      const mediumGroupMsg = await service.sendMessage({
        taskId: '_friday',
        sessionId: 'friday-medium-sid',
        content: 'medium 会话在总群发言',
      });
      assert.equal(mediumGroupMsg.message.senderName, '星期五 · medium');

      const unlabeledGroupMsg = await service.sendMessage({
        taskId: '_friday',
        sessionId: 'friday-unlabeled-sid',
        content: '无标签会话兜底星期五',
      });
      assert.equal(unlabeledGroupMsg.message.senderName, '星期五');

      const noSessionGroupMsg = await service.sendMessage({
        taskId: '_friday',
        content: '未传 sessionId 兜底星期五',
      });
      assert.equal(noSessionGroupMsg.message.senderName, '星期五');

      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(dispatches.length, 0);

      // 2. `_friday` with `sessionId` opens a new session-level DM with worker -> uses `session:local:_friday:<sid>`
      //    participant key (`label: '星期五 · high'`), wakes ONLY worker (zero self-wakeup), and shows `[星期五 · high]` in prompt.
      const dmFromHigh = await service.sendMessage({
        taskId: '_friday',
        sessionId: 'friday-high-sid',
        toMemberId: 'local:adas-development:adas-sess-1',
        content: '请帮我核查感知延迟回归',
      });
      const expectedSessionDmId = buildDmChannelId(
        buildSessionParticipantKey('local', '_friday', 'friday-high-sid'),
        buildSessionParticipantKey('local', 'adas-development', 'adas-sess-1'),
      );
      assert.equal(dmFromHigh.channelId, expectedSessionDmId);
      assert.equal(dmFromHigh.message.senderName, '星期五 · high');
      assert.equal(dmFromHigh.channel.title, '星期五 · high ↔ 感知联调');
      const ownerParticipant = dmFromHigh.channel.participants.find((p) => p.taskId === '_friday');
      assert.ok(ownerParticipant);
      assert.equal(ownerParticipant.key, 'session:local:_friday:friday-high-sid');
      assert.equal(ownerParticipant.kind, 'session');
      assert.equal(ownerParticipant.sessionLabel, 'high');
      assert.equal(ownerParticipant.label, '星期五 · high');

      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0].taskId, 'adas-development');
      assert.equal(dispatches[0].sessionId, 'adas-sess-1');
      assert.ok(dispatches[0].prompt.includes('[星期五 · high]'));

      // 3. Worker replies in the session-level DM -> wakes ONLY `friday-high-sid` (never `fast` or generic owner),
      //    and advances `session:local:_friday:friday-high-sid` cursor on that DM channel.
      const workerReply = await service.sendMessage({
        channelId: expectedSessionDmId,
        taskId: 'adas-development',
        sessionId: 'adas-sess-1',
        content: '核查完了，延迟正常 18ms',
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      assert.equal(dispatches.length, 2);
      assert.equal(dispatches[1].taskId, '_friday');
      assert.equal(dispatches[1].sessionId, 'friday-high-sid');
      assert.ok(dispatches[1].prompt.includes('taskId="_friday"、sessionId="friday-high-sid"'));
      assert.ok(dispatches[1].prompt.includes('核查完了，延迟正常 18ms'));
      assert.equal(
        repository.getCursor('session:local:_friday:friday-high-sid', expectedSessionDmId).lastMessageId,
        workerReply.message.id,
      );

      // 4. Sibling `_friday` session DM (`friday-high-sid` -> `friday-fast-sid`) wakes ONLY `friday-fast-sid` (no self-wakeup).
      const siblingDm = await service.sendMessage({
        taskId: '_friday',
        sessionId: 'friday-high-sid',
        toMemberId: 'local:_friday:friday-fast-sid',
        content: 'fast 帮我扫一眼最新日志',
      });
      assert.equal(
        siblingDm.channelId,
        buildDmChannelId(
          buildSessionParticipantKey('local', '_friday', 'friday-high-sid'),
          buildSessionParticipantKey('local', '_friday', 'friday-fast-sid'),
        ),
      );
      assert.equal(siblingDm.channel.title, '星期五 · fast ↔ 星期五 · high');

      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(dispatches.length, 3);
      assert.equal(dispatches[2].taskId, '_friday');
      assert.equal(dispatches[2].sessionId, 'friday-fast-sid');
      assert.equal(dispatches[2].provider, 'codex');

      // 5. Explicit legacy `channelId` (`dm:session:local:adas-development:adas-sess-1__task:local:_friday`) is preserved
      //    when `_friday` replies with `sessionId: 'friday-high-sid'`, sets `senderName: '星期五 · high'`, and never self-wakes.
      const legacyDmChannelId = buildDmChannelId(
        'task:local:_friday',
        buildSessionParticipantKey('local', 'adas-development', 'adas-sess-1'),
      );
      const legacyReply = await service.sendMessage({
        channelId: legacyDmChannelId,
        taskId: '_friday',
        sessionId: 'friday-high-sid',
        content: '沿用历史单聊频道回复',
      });
      assert.equal(legacyReply.channelId, legacyDmChannelId);
      assert.equal(legacyReply.message.senderName, '星期五 · high');

      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(dispatches.length, 4);
      assert.equal(dispatches[3].taskId, 'adas-development');
      assert.equal(dispatches[3].sessionId, 'adas-sess-1');

      coordinator.stop();
    } finally {
      db.close();
    }
  });

  it('routes project-scoped group chats (project:<nodeId>:<taskId>) to @mentioned member or default PM with anti-self and anti-loop guards', async () => {
    const { db, repository } = createMemoryRepository();
    try {
      const fridayTask = makeTask('_friday', '星期五', [
        { provider: 'agy', id: 'friday-high-sid', label: 'high' },
      ]);
      const beTask = makeTask('friday-group-chat', '后端模块', [
        { provider: 'agy', id: 'be-sess-1', label: '后端研发' },
      ]);
      const feTask = makeTask('task-management', '前端模块', [
        { provider: 'codex', id: 'fe-sess-1', label: '前端研发' },
      ]);
      const allTasks = [fridayTask, beTask, feTask];

      const makeSnap = (
        taskId: string,
        sessionId: string,
        provider: 'agy' | 'codex',
      ): ManagedPtyStatusSnapshot => ({
        taskId,
        provider,
        sessionId,
        ptyKey: `pty-${taskId}-${sessionId}`,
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
      });

      const listSnapshots = (taskId: string): ManagedPtyStatusSnapshot[] => {
        if (taskId === '_friday') return [makeSnap('_friday', 'friday-high-sid', 'agy')];
        if (taskId === 'friday-group-chat') return [makeSnap('friday-group-chat', 'be-sess-1', 'agy')];
        if (taskId === 'task-management') return [makeSnap('task-management', 'fe-sess-1', 'codex')];
        return [];
      };

      const service = createGroupChatService({
        agentsRepository: createEmptyAgentsRepo(),
        repository,
        getNodeName: () => 'Mac-Hub',
        tasksService: {
          readTask: async (id) => allTasks.find((t) => t.id === id) ?? null,
        },
        listTaskPtySnapshots: listSnapshots,
        listAllPtySnapshots: () => [],
      });

      const dispatches: DispatchManagedPtyInput[] = [];
      const coordinator = createGroupChatCoordinator({
        agentsRepository: createEmptyAgentsRepo(),
        workbenchRoot: os.tmpdir(),
        groupChatService: service,
        tasksService: {
          readTask: async (id) => allTasks.find((t) => t.id === id) ?? null,
        },
        listTaskPtySnapshots: listSnapshots,
        listAllPtySnapshots: () => [],
        dispatchPty: (input) => {
          dispatches.push(input);
          return {
            status: 'reused',
            ptyKey: `pty-${input.taskId}-${input.sessionId ?? 'default'}`,
            sessionId: input.sessionId ?? 'default',
            provider: input.provider,
            cwd: input.cwd,
          };
        },
        subscribePtyLifecycle: () => () => undefined,
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
      });

      coordinator.start();

      const { channel } = service.ensureProjectGroupChannel({
        projectId: 'proj-v2',
        projectTitle: 'FRIDAY 2.0',
        members: [
          {
            agentId: 'friday-high',
            memberRole: 'pm',
            taskId: '_friday',
            sessionId: 'friday-high-sid',
            name: '星期五 · high',
            avatarPokemonId: 493,
          },
          {
            agentId: 'be-dev',
            memberRole: 'dev',
            taskId: 'friday-group-chat',
            sessionId: 'be-sess-1',
            name: '后端研发',
          },
          {
            agentId: 'fe-dev',
            memberRole: 'dev',
            taskId: 'task-management',
            sessionId: 'fe-sess-1',
            name: '前端研发',
          },
        ],
      });
      assert.match(channel.id, /^project:[0-9a-f-]{36}$/i);
      assert.equal(channel.projectNodeId, 'local');
      assert.equal(channel.projectId, 'proj-v2');
      assert.equal(channel.kind, 'group');
      assert.equal(channel.title, 'FRIDAY 2.0 · 项目群');

      // 1. Boss posts without @mention -> defaults to waking the project's PM (`friday-high-sid`) ONLY.
      await service.sendMessage({
        channelId: channel.id,
        senderType: 'user',
        content: '大家看下这个项目整体排期',
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0].taskId, '_friday');
      assert.equal(dispatches[0].sessionId, 'friday-high-sid');
      assert.ok(dispatches[0].prompt.includes('[项目群新消息'));
      assert.ok(dispatches[0].prompt.includes('FRIDAY 2.0 · 项目群'));

      // 2. Boss posts with structured `agent:local:be-dev` -> wakes ONLY `be-sess-1` (NOT PM, NOT fe-dev).
      await service.sendMessage({
        channelId: channel.id,
        senderType: 'user',
        content: '@be-dev 请核对一下数据库索引',
        mentions: ['agent:local:be-dev'],
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      assert.equal(dispatches.length, 2);
      assert.equal(dispatches[1].taskId, 'friday-group-chat');
      assert.equal(dispatches[1].sessionId, 'be-sess-1');

      // 3. `be-dev` replies without @mention -> wakes ONLY PM (`friday-high-sid`), NEVER self-wakes `be-sess-1`.
      await service.sendMessage({
        channelId: channel.id,
        taskId: 'friday-group-chat',
        sessionId: 'be-sess-1',
        content: '索引已补齐并跑通迁移单测',
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      assert.equal(dispatches.length, 3);
      assert.equal(dispatches[2].taskId, '_friday');
      assert.equal(dispatches[2].sessionId, 'friday-high-sid');

      // 4. PM replies without @mention -> stays silent (zero broadcast / zero loop!).
      await service.sendMessage({
        channelId: channel.id,
        taskId: '_friday',
        sessionId: 'friday-high-sid',
        content: '收到，同步记录一下',
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(dispatches.length, 3);

      // 5. PM replies with structured `agent:local:fe-dev` -> wakes ONLY `fe-sess-1` (`codex`).
      await service.sendMessage({
        channelId: channel.id,
        taskId: '_friday',
        sessionId: 'friday-high-sid',
        content: '@前端研发 后端就绪，可以联调项目群入口了',
        mentions: ['agent:local:fe-dev'],
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(dispatches.length, 4);
      assert.equal(dispatches[3].taskId, 'task-management');
      assert.equal(dispatches[3].sessionId, 'fe-sess-1');
      assert.equal(dispatches[3].provider, 'codex');

      // 6. Kick `fe-dev` via `syncProjectGroupChannel` with quiet system notice -> zero wakeup, and subsequent `agent:local:fe-dev` MUST NOT wake kicked member!
      const syncedAfterKick = service.syncProjectGroupChannel({
        projectId: 'proj-v2',
        projectTitle: 'FRIDAY 2.0',
        onlyIfExists: true,
        systemNotice: '已将 前端研发 移出项目群',
        members: [
          {
            agentId: 'friday-high',
            memberRole: 'pm',
            taskId: '_friday',
            sessionId: 'friday-high-sid',
            name: '星期五 · high',
            avatarPokemonId: 493,
          },
          {
            agentId: 'be-dev',
            memberRole: 'dev',
            taskId: 'friday-group-chat',
            sessionId: 'be-sess-1',
            name: '后端研发',
          },
        ],
      });
      assert.ok(syncedAfterKick.channel);
      assert.equal(syncedAfterKick.channel.participants.some((p) => p.agentId === 'fe-dev'), false);
      await new Promise((resolve) => setTimeout(resolve, 25));
      // Quiet system notice must NOT trigger any terminal wakeup!
      assert.equal(dispatches.length, 4);

      // Sending `agent:local:fe-dev` after kicking them must NOT route or wake `fe-sess-1` (nor fall back to PM because explicit mention existed).
      await service.sendMessage({
        channelId: channel.id,
        senderType: 'user',
        content: '@前端研发 这条消息不应再路由给已移出成员',
        mentions: ['agent:local:fe-dev'],
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(dispatches.length, 4);

      // Remaining active member (`agent:local:be-dev`) still wakes normally, and prompt excludes quiet system notice.
      await service.sendMessage({
        channelId: channel.id,
        senderType: 'user',
        content: '@后端研发 确认留在群里的成员依然正常收到消息',
        mentions: ['agent:local:be-dev'],
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(dispatches.length, 5);
      assert.equal(dispatches[4].taskId, 'friday-group-chat');
      assert.equal(dispatches[4].sessionId, 'be-sess-1');
      assert.equal(dispatches[4].prompt.includes('已将 前端研发 移出项目群'), false);

      coordinator.stop();
    } finally {
      db.close();
    }
  });
});

describe('GET /api/group/artifact-image (safe local image serving + remote node proxy)', () => {
  it('serves whitelisted local images, blocks non-images (400), blocks traversal & symlink escapes (403), returns 404 for missing, and proxies remote nodes', async () => {
    const { db, repository } = createMemoryRepository();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-artifact-img-'));
    const workbenchRoot = path.join(tempRoot, 'workbench');
    const fakeHome = path.join(tempRoot, 'home');
    const outsideDir = path.join(tempRoot, 'outside');

    fs.mkdirSync(path.join(workbenchRoot, 'tasks', 'demo', 'sandbox'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.cloudcli', 'assets'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain', 'conv-1'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const webpBytes = Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'binary');
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const remotePngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x99, 0x88, 0x77, 0x66]);

    const wbPng = path.join(workbenchRoot, 'tasks', 'demo', 'sandbox', 'plot.png');
    const assetsWebp = path.join(fakeHome, '.cloudcli', 'assets', 'preview.webp');
    const brainJpg = path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain', 'conv-1', 'shot.jpg');
    const outsidePng = path.join(outsideDir, 'secret.png');
    const symlinkEscape = path.join(workbenchRoot, 'tasks', 'demo', 'sandbox', 'escape.png');

    fs.writeFileSync(wbPng, pngBytes);
    fs.writeFileSync(assetsWebp, webpBytes);
    fs.writeFileSync(brainJpg, jpgBytes);
    fs.writeFileSync(outsidePng, pngBytes);
    fs.symlinkSync(outsidePng, symlinkEscape);

    // Mock remote node endpoint enforcing X-Node-Token and serving binary image stream.
    let remoteReceivedPath = '';
    let remoteReceivedNodeId = '';
    const remoteApp = express();
    remoteApp.get('/api/group/artifact-image', (req, res) => {
      if (req.headers['x-node-token'] !== 'remote-img-token') {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      remoteReceivedPath = String(req.query.path ?? '');
      remoteReceivedNodeId = String(req.query.nodeId ?? '');
      res.status(200);
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.end(remotePngBytes);
    });
    const remoteServer = await startEphemeralServer(remoteApp);

    const service = createGroupChatService({ agentsRepository: createEmptyAgentsRepo(), repository, getNodeName: () => 'Mac-Hub' });
    const app = express();
    app.use(
      '/api/group',
      createGroupChatRouter(service, {
        workbenchRoot,
        homeDir: fakeHome,
        getRemoteNodeById: (nodeId) =>
          nodeId === 'node-win-img'
            ? {
                id: 'node-win-img',
                name: 'Win工作机',
                url: remoteServer.baseUrl,
                token: 'remote-img-token',
                insecureTls: true,
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
              }
            : null,
      }),
    );
    const hubServer = await startEphemeralServer(app);
    const authHeaders = { 'X-Dispatch-Token': getOrCreateLocalDispatchToken() };

    try {
      // 1. Relative path under workbenchRoot -> 200 image/png + Cache-Control.
      const resWb = await fetch(
        `${hubServer.baseUrl}/api/group/artifact-image?path=${encodeURIComponent('tasks/demo/sandbox/plot.png')}`,
        { headers: authHeaders },
      );
      assert.equal(resWb.status, 200);
      assert.equal(resWb.headers.get('content-type'), 'image/png');
      assert.equal(resWb.headers.get('cache-control'), 'private, max-age=300');
      assert.deepEqual(Buffer.from(await resWb.arrayBuffer()), pngBytes);

      // 2. Absolute path under ~/.cloudcli/assets -> 200 image/webp.
      const resAssets = await fetch(
        `${hubServer.baseUrl}/api/group/artifact-image?path=${encodeURIComponent(assetsWebp)}&nodeId=local`,
        { headers: authHeaders },
      );
      assert.equal(resAssets.status, 200);
      assert.equal(resAssets.headers.get('content-type'), 'image/webp');
      assert.deepEqual(Buffer.from(await resAssets.arrayBuffer()), webpBytes);

      // 3. Home tilde path under ~/.gemini/antigravity-cli/brain -> 200 image/jpeg.
      const resBrain = await fetch(
        `${hubServer.baseUrl}/api/group/artifact-image?path=${encodeURIComponent('~/.gemini/antigravity-cli/brain/conv-1/shot.jpg')}`,
        { headers: authHeaders },
      );
      assert.equal(resBrain.status, 200);
      assert.equal(resBrain.headers.get('content-type'), 'image/jpeg');
      assert.deepEqual(Buffer.from(await resBrain.arrayBuffer()), jpgBytes);

      // 4. Non-image extension -> 400.
      const resNonImg = await fetch(
        `${hubServer.baseUrl}/api/group/artifact-image?path=${encodeURIComponent('tasks/demo/README.md')}`,
        { headers: authHeaders },
      );
      assert.equal(resNonImg.status, 400);

      // 5. Path traversal outside whitelist -> 403.
      const resTraversal = await fetch(
        `${hubServer.baseUrl}/api/group/artifact-image?path=${encodeURIComponent('../outside/secret.png')}`,
        { headers: authHeaders },
      );
      assert.equal(resTraversal.status, 403);

      // 6. Symlink escaping whitelist -> 403.
      const resSymlink = await fetch(
        `${hubServer.baseUrl}/api/group/artifact-image?path=${encodeURIComponent('tasks/demo/sandbox/escape.png')}`,
        { headers: authHeaders },
      );
      assert.equal(resSymlink.status, 403);

      // 7. Missing image inside whitelist -> 404.
      const resMissing = await fetch(
        `${hubServer.baseUrl}/api/group/artifact-image?path=${encodeURIComponent('tasks/demo/sandbox/not-there.png')}`,
        { headers: authHeaders },
      );
      assert.equal(resMissing.status, 404);

      // 8. Remote node proxy streams image transparently with X-Node-Token and nodeId=local.
      const winPath = 'D:\\workbench\\tasks\\gpu\\chart.png';
      const resRemote = await fetch(
        `${hubServer.baseUrl}/api/group/artifact-image?path=${encodeURIComponent(winPath)}&nodeId=node-win-img`,
        { headers: authHeaders },
      );
      assert.equal(resRemote.status, 200);
      assert.equal(resRemote.headers.get('content-type'), 'image/png');
      assert.equal(resRemote.headers.get('cache-control'), 'private, max-age=300');
      assert.deepEqual(Buffer.from(await resRemote.arrayBuffer()), remotePngBytes);
      assert.equal(remoteReceivedPath, winPath);
      assert.equal(remoteReceivedNodeId, 'local');

      // 9. Unknown remote node -> 404.
      const resUnknownNode = await fetch(
        `${hubServer.baseUrl}/api/group/artifact-image?path=${encodeURIComponent(winPath)}&nodeId=node-does-not-exist`,
        { headers: authHeaders },
      );
      assert.equal(resUnknownNode.status, 404);
    } finally {
      await hubServer.close();
      await remoteServer.close();
      db.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('archives local & remote images into Hub assets, reuses existing assets without duplicate copy, and normalizes file attachments with explicit nodeId', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-chat-att-test-'));
    const workbenchRoot = path.join(tempRoot, 'workbench');
    const homeDir = path.join(tempRoot, 'home');
    const assetsDir = path.join(homeDir, '.cloudcli', 'assets');
    const repoDir = path.join(workbenchRoot, 'my-repo');
    const sandboxDir = path.join(workbenchRoot, 'tasks', 'demo-att', 'sandbox');

    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(sandboxDir, { recursive: true });
    fs.mkdirSync(assetsDir, { recursive: true });

    const localShotPath = path.join(sandboxDir, 'result.png');
    const localShotBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 11, 22, 33]);
    fs.writeFileSync(localShotPath, localShotBytes);

    const existingAssetPath = path.join(assetsDir, '1700000000000-deadbeef-pasted.png');
    const existingAssetBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 44, 55, 66]);
    fs.writeFileSync(existingAssetPath, existingAssetBytes);

    const repoFilePath = path.join(repoDir, 'src', 'app.ts');
    fs.writeFileSync(repoFilePath, 'export const ok = true;\n');

    const remotePngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 77, 88, 99]);
    let remoteFetchedPath = '';
    const remoteApp = express();
    remoteApp.get('/api/group/artifact-image', (req, res) => {
      if (req.headers['x-node-token'] !== 'win-att-token') {
        res.status(401).end();
        return;
      }
      remoteFetchedPath = String(req.query.path ?? '');
      res.setHeader('Content-Type', 'image/png');
      res.end(remotePngBytes);
    });
    const remoteServer = await startEphemeralServer(remoteApp);

    const { db, repository } = createMemoryRepository();
    const demoTask = {
      ...makeTask('demo-att', '附件规范化测试'),
      repos: ['my-repo'],
    };

    const service = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository,
      workbenchRoot,
      homeDir,
      assetsDir,
      tasksService: {
        readTask: async (id) => (id === 'demo-att' ? demoTask : null),
      },
      getRemoteNodeById: (nodeId) =>
        nodeId === 'node-win-att'
          ? {
              id: 'node-win-att',
              name: 'WinBox',
              url: remoteServer.baseUrl,
              token: 'win-att-token',
              insecureTls: false,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }
          : null,
    });

    const mcpApp = express();
    mcpApp.use('/mcp/group', createGroupChatMcpRouter(service));
    const mcpServer = await startEphemeralServer(mcpApp);

    try {
      // 1. Local image in workbench + already-archived image in ~/.cloudcli/assets + relative repo file + explicit remote file + explicit remote image.
      const winRemoteShot = 'D:\\workbench\\tasks\\gpu\\remote-plot.png';
      const winRemoteCode = 'D:\\work\\train.py';
      const sent = await service.sendMessage({
        taskId: 'demo-att',
        content: '汇总本次实验图与代码文件',
        artifacts: [
          'tasks/demo-att/sandbox/result.png',
          existingAssetPath,
          'src/app.ts',
          { path: winRemoteCode, nodeId: 'node-win-att', name: 'train.py' },
          { path: winRemoteShot, nodeId: 'node-win-att' },
        ],
      });

      assert.equal(sent.message.artifacts.length, 5);
      const attachments = sent.message.attachments ?? [];
      assert.equal(attachments.length, 5);

      // 1a. Local workbench image archived into assetsDir with permanent URL & identical bytes.
      const localImg = attachments[0];
      assert.equal(localImg.kind, 'image');
      assert.ok(localImg.url.startsWith('/api/assets/images/'));
      assert.equal(localImg.name, 'result.png');
      assert.equal(localImg.nodeId, 'local');
      assert.equal(localImg.originalPath, fs.realpathSync(localShotPath));
      assert.deepEqual(fs.readFileSync(path.join(assetsDir, localImg.filename)), localShotBytes);

      // 1b. Image already in ~/.cloudcli/assets reused directly without duplicate copy!
      const reusedImg = attachments[1];
      assert.equal(reusedImg.kind, 'image');
      assert.equal(reusedImg.filename, '1700000000000-deadbeef-pasted.png');
      assert.equal(reusedImg.url, '/api/assets/images/1700000000000-deadbeef-pasted.png');

      // 1c. Relative repo path resolved against task's SQLite `repos` (`my-repo/src/app.ts`) with explicit nodeId='local'.
      const localFile = attachments[2];
      assert.equal(localFile.kind, 'file');
      assert.equal(localFile.nodeId, 'local');
      assert.equal(localFile.path, path.resolve(repoFilePath));
      assert.equal(localFile.name, 'app.ts');

      // 1d. Explicit remote code file preserves nodeId and Windows path verbatim (no Mac path mangling).
      const remoteFile = attachments[3];
      assert.equal(remoteFile.kind, 'file');
      assert.equal(remoteFile.nodeId, 'node-win-att');
      assert.equal(remoteFile.path, winRemoteCode);
      assert.equal(remoteFile.name, 'train.py');

      // 1e. Explicit remote image fetched once via X-Node-Token and archived permanently into Hub's assetsDir.
      const remoteImg = attachments[4];
      assert.equal(remoteImg.kind, 'image');
      assert.equal(remoteFetchedPath, winRemoteShot);
      assert.equal(remoteImg.nodeId, 'node-win-att');
      assert.equal(remoteImg.originalPath, winRemoteShot);
      assert.ok(remoteImg.url.startsWith('/api/assets/images/'));
      assert.deepEqual(fs.readFileSync(path.join(assetsDir, remoteImg.filename)), remotePngBytes);

      // Total files in assetsDir should be exactly 3: existingAsset + archived localShot + archived remoteShot (no extra copy for reused existingAsset!).
      assert.equal(fs.readdirSync(assetsDir).length, 3);

      // 2. MCP `send_group_message` accepts structured `{ path, nodeId, name }` in `artifacts` & `attachments`.
      const mcpRes = await fetch(`${mcpServer.baseUrl}/mcp/group`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'X-Dispatch-Token': getOrCreateLocalDispatchToken(),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 901,
          method: 'tools/call',
          params: {
            name: 'send_group_message',
            arguments: {
              taskId: 'demo-att',
              content: 'MCP 传结构化附件测试',
              artifacts: [{ path: 'src/app.ts', nodeId: 'local' }],
              attachments: [{ path: existingAssetPath, name: '已入库图片.png' }],
            },
          },
        }),
      });
      assert.equal(mcpRes.status, 200);
      const mcpBody = (await mcpRes.json()) as { result: { content: Array<{ text: string }> } };
      const parsed = JSON.parse(mcpBody.result.content[0].text) as {
        ok: boolean;
        message: { attachments: Array<Record<string, unknown>> };
      };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.message.attachments.length, 2);
      assert.equal(parsed.message.attachments[0].kind, 'file');
      assert.equal(parsed.message.attachments[0].path, path.resolve(repoFilePath));
      assert.equal(parsed.message.attachments[1].kind, 'image');
      assert.equal(parsed.message.attachments[1].filename, '1700000000000-deadbeef-pasted.png');
      assert.equal(parsed.message.attachments[1].name, '已入库图片.png');
      // Still only 3 files in assetsDir (no duplicate copy!).
      assert.equal(fs.readdirSync(assetsDir).length, 3);
    } finally {
      await mcpServer.close();
      await remoteServer.close();
      db.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe('cross-node remote agent avatar hydration (channels / messages / members)', () => {
  it('hydrates remote node agent avatarPokemonId from remote /api/agents into channels, messages, and members without blocking offline nodes', async () => {
    const { db, repository } = createMemoryRepository();
    let remoteOnline = true;
    let remoteAvatarId = 626;

    const service = createGroupChatService({
      repository,
      agentsRepository: {
        // Local Mac database intentionally does NOT contain the Windows agent.
        listAgents: () => [],
      },
      listRemoteNodes: () => [
        {
          id: 'node-win',
          name: 'Win工作机',
          url: 'https://192.0.2.10:3443',
          token: 'win-tok',
          insecureTls: true,
          remoteHostname: 'WIN-GPU',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
        {
          id: 'node-offline',
          name: '离线节点',
          url: 'https://10.10.24.219:3443',
          token: 'off-tok',
          insecureTls: true,
          remoteHostname: 'OFFLINE',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
      fetchRemoteNodeAgents: async (node) => {
        if (node.id === 'node-offline') return null;
        if (!remoteOnline) return null;
        return [
          {
            id: 'yolo-lane-train-3d7db6',
            sessionId: 'sess-win-yolo',
            avatarPokemonId: remoteAvatarId,
          },
        ];
      },
      remoteAvatarCacheTtlMs: 5,
      resolveRemoteNodeName: (nodeId) => (nodeId === 'node-win' ? 'Win工作机' : null),
      queryRemoteMembers: async () => [
        {
          nodeId: 'node-win',
          nodeName: 'Win工作机',
          reachable: true,
          members: [
            {
              memberId: 'node-win:yolo-lane-train:sess-win-yolo',
              nodeId: 'node-win',
              nodeName: 'Win工作机',
              taskId: 'yolo-lane-train',
              taskTitle: 'YOLO 车道线训练',
              taskStatus: 'in_progress',
              repos: [],
              sessionId: 'sess-win-yolo',
              provider: 'codex',
              sessionLabel: '爆炸头水牛训练',
              role: 'member',
              mentionHandle: '@yolo-lane-train',
              alive: true,
              busy: false,
              state: 'idle',
              lastMessageAt: null,
              messageCount: 0,
            },
          ],
          unassignedTasks: [],
        },
      ],
    });

    try {
      // 1. Refresh remote avatars (tolerating node-offline returning null).
      await service.refreshRemoteAgentAvatars({ force: true });

      // 2. Creating a DM to the remote Win session hydrates participant avatarPokemonId = 626.
      const dm = await service.ensureDmChannel({
        toNodeId: 'node-win',
        toTaskId: 'yolo-lane-train',
        toSessionId: 'sess-win-yolo',
      });
      const winParticipant = dm.channel.participants.find((p) => p.nodeId === 'node-win');
      assert.equal(winParticipant?.avatarPokemonId, 626);

      // 3. listChannels hydrates both DM and project-group remote participants.
      const createdProj = service.ensureProjectGroupChannel({
        projectId: 'proj-adas',
        projectNodeId: 'local',
        projectTitle: 'ADAS 项目',
        members: [
          {
            agentId: 'yolo-lane-train-3d7db6',
            agentNodeId: 'node-win',
            taskId: 'yolo-lane-train',
            sessionId: 'sess-win-yolo',
            name: '车道线算法',
            memberRole: 'dev',
          },
        ],
      });
      const listedChannels = service.listChannels().channels;
      const projectChannel = listedChannels.find((ch) => ch.id === createdProj.channel.id);
      const projectWinMember = projectChannel?.participants.find((p) => p.nodeId === 'node-win');
      assert.equal(projectWinMember?.avatarPokemonId, 626);

      // 4. Remote message stored in Hub gets hydrated with avatarPokemonId = 626 in readMessages & sendMessage.
      const sent = await service.sendMessage({
        channelId: dm.channel.id,
        senderType: 'member',
        senderName: '车道线算法',
        nodeId: 'node-win',
        nodeName: 'Win工作机',
        taskId: 'yolo-lane-train',
        sessionId: 'sess-win-yolo',
        content: 'Win 节点汇报 mAP 已达标',
      });
      assert.equal(
        (sent.message as { avatarPokemonId?: number | null }).avatarPokemonId,
        626,
      );
      const read = service.readMessages({ channelId: dm.channel.id });
      assert.equal(
        (read.messages[0] as { avatarPokemonId?: number | null }).avatarPokemonId,
        626,
      );

      // 5. listMembers backfills remote member avatarPokemonId = 626 even when remoteMembersQuerier omitted it.
      const membersResult = await service.listMembers({ scope: 'all' });
      const winMember = membersResult.members.find((m) => m.sessionId === 'sess-win-yolo');
      assert.equal(
        (winMember as { avatarPokemonId?: number | null } | undefined)?.avatarPokemonId,
        626,
      );

      // 6. Transient remote node offline preserves previously cached remote avatar instead of losing it.
      remoteOnline = false;
      await new Promise((resolve) => setTimeout(resolve, 10));
      await service.refreshRemoteAgentAvatars();
      const afterOfflineChannels = service.listChannels().channels;
      const dmAfterOffline = afterOfflineChannels.find((ch) => ch.id === dm.channel.id);
      assert.equal(
        dmAfterOffline?.participants.find((p) => p.nodeId === 'node-win')?.avatarPokemonId,
        626,
      );

      // 7. syncAgentAvatarInChannels updates remote cache + channel participants immediately.
      remoteOnline = true;
      remoteAvatarId = 150;
      service.syncAgentAvatarInChannels({
        agentId: 'yolo-lane-train-3d7db6',
        agentNodeId: 'node-win',
        sessionId: 'sess-win-yolo',
        avatarPokemonId: 150,
      });
      const updatedDm = service.listChannels().channels.find((ch) => ch.id === dm.channel.id);
      assert.equal(
        updatedDm?.participants.find((p) => p.nodeId === 'node-win')?.avatarPokemonId,
        150,
      );
      const updatedMessages = service.readMessages({ channelId: dm.channel.id }).messages;
      assert.equal(
        (updatedMessages[0] as { avatarPokemonId?: number | null }).avatarPokemonId,
        150,
      );
    } finally {
      db.close();
    }
  });

  it('syncProjectGroupChannel uses distinct agent keys for sessionless members and hydrates remote name/sessionId/avatarPokemonId', async () => {
    const { db, repository } = createMemoryRepository();
    const remoteNode = {
      id: 'node-win',
      name: 'Win工作机',
      url: 'https://192.0.2.10:3443',
      token: 'secret-token',
      insecureTls: true,
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
    };

    const service = createGroupChatService({
      repository,
      agentsRepository: { listAgents: () => [] },
      listRemoteNodes: () => [remoteNode],
      resolveRemoteNodeName: (nodeId) => (nodeId === 'node-win' ? 'Win工作机' : null),
      fetchRemoteNodeAgents: async (node) => {
        if (node.id === 'node-win') {
          return [
            {
              id: 'yolo-lane-train-3d7db6',
              name: 'YOLO 车道线训练',
              sessionId: 'sess-win-yolo',
              avatarPokemonId: 626,
            },
          ];
        }
        return null;
      },
    });

    try {
      // 1. Even BEFORE remote cache is fetched, creating a project group with 2 sessionless local members + 1 remote Win member
      //    must produce distinct `agent:<nodeId>:<agentId>` keys (no `task:local:adas-development` collision!).
      const initial = service.ensureProjectGroupChannel({
        projectId: 'adas-development',
        projectNodeId: 'local',
        projectTitle: 'ADAS 开发',
        members: [
          {
            agentId: 'adas-pm',
            agentNodeId: 'local',
            taskId: 'adas-development',
            sessionId: null,
            name: 'ADAS PM',
            memberRole: 'pm',
            avatarPokemonId: 384,
          },
          {
            agentId: 'adas-qa',
            agentNodeId: 'local',
            taskId: 'adas-development',
            sessionId: null,
            name: 'ADAS QA',
            memberRole: 'member',
            avatarPokemonId: 133,
          },
          {
            agentId: 'yolo-lane-train-3d7db6',
            agentNodeId: 'node-win',
            taskId: 'adas-development',
            sessionId: null,
            name: 'yolo-lane-train-3d7db6',
            memberRole: 'member',
          },
        ],
      });

      const pmParticipant = initial.channel.participants.find((p) => p.agentId === 'adas-pm');
      const qaParticipant = initial.channel.participants.find((p) => p.agentId === 'adas-qa');
      const winParticipantBefore = initial.channel.participants.find((p) => p.agentId === 'yolo-lane-train-3d7db6');
      assert.equal(pmParticipant?.key, 'agent:local:adas-pm');
      assert.equal(pmParticipant?.memberRole, 'pm');
      assert.equal(qaParticipant?.key, 'agent:local:adas-qa');
      assert.equal(winParticipantBefore?.key, 'agent:node-win:yolo-lane-train-3d7db6');

      // 2. Refresh remote node agents cache: existing persisted channel automatically hydrates remote name/sessionId/avatar on read!
      await service.refreshRemoteAgentAvatars({ force: true });
      const hydratedChannel = service
        .listChannels()
        .channels.find((ch) => ch.id === initial.channel.id);
      const winHydratedOnRead = hydratedChannel?.participants.find((p) => p.agentId === 'yolo-lane-train-3d7db6');
      assert.equal(winHydratedOnRead?.label, 'YOLO 车道线训练');
      assert.equal(winHydratedOnRead?.sessionId, 'sess-win-yolo');
      assert.equal(winHydratedOnRead?.avatarPokemonId, 626);

      // 3. Re-syncing project group channel also fills remote sessionId, authoritative name, and avatarPokemonId cleanly.
      const synced = service.syncProjectGroupChannel({
        projectId: 'adas-development',
        projectNodeId: 'local',
        projectTitle: 'ADAS 开发',
        members: [
          {
            agentId: 'adas-pm',
            agentNodeId: 'local',
            taskId: 'adas-development',
            sessionId: null,
            name: 'ADAS PM',
            memberRole: 'pm',
            avatarPokemonId: 384,
          },
          {
            agentId: 'mac-adas-algo',
            agentNodeId: 'local',
            taskId: 'adas-development',
            sessionId: '7d39597b',
            name: 'mac 端 adas 算法',
            memberRole: 'member',
            avatarPokemonId: 25,
          },
          {
            agentId: 'yolo-lane-train-3d7db6',
            agentNodeId: 'node-win',
            taskId: 'adas-development',
            sessionId: null,
            name: 'yolo-lane-train-3d7db6',
            memberRole: 'member',
          },
        ],
      });

      const syncedWin = synced.channel?.participants.find((p) => p.agentId === 'yolo-lane-train-3d7db6');
      assert.equal(syncedWin?.label, 'YOLO 车道线训练');
      assert.equal(syncedWin?.sessionId, 'sess-win-yolo');
      assert.equal(syncedWin?.avatarPokemonId, 626);
      assert.equal(syncedWin?.key, 'session:node-win:adas-development:sess-win-yolo');
      assert.equal(
        synced.channel?.participants.find((p) => p.agentId === 'adas-pm')?.key,
        'agent:local:adas-pm',
      );
    } finally {
      db.close();
    }
  });

  it('wakes sessionless project PM in its own workspace without hijacking sibling member session, and writes back bound sessionId', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-pm-wake-'));
    const pmWorkspace = path.join(tmpRoot, 'agents', 'adas-pm');
    fs.mkdirSync(pmWorkspace, { recursive: true });
    const { db, repository } = createMemoryRepository();

    const agentStore = new Map<string, {
      id: string;
      nodeId: string;
      name: string;
      role: string;
      provider: string;
      sessionId: string | null;
      avatarPokemonId: number | null;
      workspaceDir: string;
      launchCwd: string;
      status: 'active' | 'archived';
      createdAt: string;
      updatedAt: string;
    }>([
      [
        'adas-pm',
        {
          id: 'adas-pm',
          nodeId: 'local',
          name: 'ADAS PM',
          role: '项目经理',
          provider: 'claude',
          sessionId: null,
          avatarPokemonId: 384,
          workspaceDir: pmWorkspace,
          launchCwd: pmWorkspace,
          status: 'active',
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T00:00:00.000Z',
        },
      ],
      [
        'mac-adas-algo',
        {
          id: 'mac-adas-algo',
          nodeId: 'local',
          name: 'mac 端 adas 算法',
          role: '算法全栈',
          provider: 'agy',
          sessionId: '7d39597b',
          avatarPokemonId: 25,
          workspaceDir: path.join(tmpRoot, 'agents', 'mac-adas-algo'),
          launchCwd: path.join(tmpRoot, 'agents', 'mac-adas-algo'),
          status: 'active',
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T00:00:00.000Z',
        },
      ],
    ]);

    const agentsRepository = {
      listAgents: () => [...agentStore.values()],
      getAgent: (id: string) => agentStore.get(id) ?? null,
      updateAgent: (id: string, patch: { sessionId?: string | null; provider?: string }) => {
        const existing = agentStore.get(id);
        if (!existing) return null;
        const updated = {
          ...existing,
          ...(patch.sessionId !== undefined ? { sessionId: patch.sessionId } : {}),
          ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
        };
        agentStore.set(id, updated);
        return updated;
      },
    };

    const taskSessions: Array<{ id: string; provider: string; label?: string }> = [
      { id: '7d39597b', provider: 'agy', label: 'mac 端 adas 算法' },
    ];
    const dispatches: Array<{
      taskId: string;
      provider: string;
      sessionId?: string;
      cwd: string;
      prompt: string;
    }> = [];

    const service = createGroupChatService({
      repository,
      agentsRepository,
      workbenchRoot: tmpRoot,
    });

    const broadcastUpdatedAgentIds: string[] = [];
    const coordinator = createGroupChatCoordinator({
      workbenchRoot: tmpRoot,
      groupChatService: service,
      agentsRepository,
      broadcastAgentsUpdated: (agentId) => {
        broadcastUpdatedAgentIds.push(agentId);
      },
      tasksService: {
        readTask: async (taskId) => {
          if (taskId !== 'adas-development') return null;
          return {
            id: 'adas-development',
            title: 'ADAS 开发',
            status: 'in_progress',
            repos: [],
            sessions: [...taskSessions],
            taskDir: path.join(tmpRoot, 'tasks', 'adas-development'),
            updatedAt: '2026-12-06T00:00:00.000Z',
          } as never;
        },
      },
      listTaskPtySnapshots: () => [
        // Sibling dev already has an idle live PTY under `adas-development` — PM launch MUST NOT touch it!
        {
          ptyKey: 'task:adas-development:agy:7d39597b',
          taskId: 'adas-development',
          provider: 'agy',
          sessionId: '7d39597b',
          cwd: tmpRoot,
          alive: true,
          busy: false,
          state: 'idle',
          userTypingActive: false,
          externalLockDetected: false,
          lastDispatchedAt: null,
        } as never,
      ],
      listAllPtySnapshots: () => [],
      dispatchPty: (input) => {
        dispatches.push({
          taskId: input.taskId,
          provider: input.provider,
          sessionId: input.sessionId,
          cwd: input.cwd,
          prompt: input.prompt,
        });
        const boundId = input.sessionId ?? 'sess-adas-pm-new';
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

    coordinator.start();

    try {
      const { channel } = service.ensureProjectGroupChannel({
        projectId: 'adas-development',
        projectTitle: 'ADAS 开发',
        members: [
          {
            agentId: 'adas-pm',
            memberRole: 'pm',
            taskId: 'adas-development',
            sessionId: null,
            name: 'ADAS PM',
            avatarPokemonId: 384,
          },
          {
            agentId: 'mac-adas-algo',
            memberRole: 'dev',
            taskId: 'adas-development',
            sessionId: '7d39597b',
            name: 'mac 端 adas 算法',
            avatarPokemonId: 25,
          },
        ],
      });

      // 1. Boss sends unmentioned message -> MUST launch a brand-new PTY for `adas-pm` (sessionId=undefined, cwd=pmWorkspace),
      //    NEVER hijacking `mac-adas-algo`'s `7d39597b` session!
      await service.sendMessage({
        channelId: channel.id,
        senderType: 'user',
        content: '今天同步一下 ADAS 进度',
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0].taskId, 'adas-development');
      assert.equal(dispatches[0].sessionId, undefined);
      assert.equal(dispatches[0].provider, 'claude');
      assert.equal(dispatches[0].cwd, pmWorkspace);
      assert.ok(dispatches[0].prompt.includes('今天同步一下 ADAS 进度'));
      assert.ok(dispatches[0].prompt.includes(`项目目录：\`${path.join(tmpRoot, 'tasks', 'adas-development')}\``));

      // Bound sessionId is persisted back to workbench_agents AND the project channel participant, plus broadcasts agents_updated!
      assert.equal(agentStore.get('adas-pm')?.sessionId, 'sess-adas-pm-new');
      assert.deepEqual(broadcastUpdatedAgentIds, ['adas-pm']);
      const updatedChannel = service.repository.getChannelById(channel.id);
      const pmParticipant = updatedChannel?.participants.find((p) => p.agentId === 'adas-pm');
      assert.equal(pmParticipant?.kind, 'session');
      assert.equal(pmParticipant?.sessionId, 'sess-adas-pm-new');
      assert.equal(pmParticipant?.key, 'session:local:adas-development:sess-adas-pm-new');

      // 2. Second unmentioned boss message now wakes `sess-adas-pm-new` directly and does NOT replay message #1.
      await service.sendMessage({
        channelId: channel.id,
        senderType: 'user',
        content: '顺便看下车道线模型',
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      assert.equal(dispatches.length, 2);
      assert.equal(dispatches[1].sessionId, 'sess-adas-pm-new');
      assert.ok(dispatches[1].prompt.includes('顺便看下车道线模型'));
      assert.equal(dispatches[1].prompt.includes('今天同步一下 ADAS 进度'), false);
    } finally {
      coordinator.stop();
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('wakeAgentForProjectOnboarding launches sessionless agents to read project docs, queues busy sessions, skips _friday/duplicates, and notifies remote nodes without local PTY', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-onboarding-'));
    const pmWorkspace = path.join(tmpRoot, 'agents', 'adas-pm');
    const devWorkspace = path.join(tmpRoot, 'agents', 'mac-adas-algo');
    const projectDir = path.join(tmpRoot, 'tasks', 'adas-development');
    fs.mkdirSync(pmWorkspace, { recursive: true });
    fs.mkdirSync(devWorkspace, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    const { db, repository } = createMemoryRepository();

    const agentStore = new Map<string, {
      id: string;
      nodeId: string;
      name: string;
      role: string;
      provider: string;
      sessionId: string | null;
      avatarPokemonId: number | null;
      workspaceDir: string;
      launchCwd: string;
      status: 'active' | 'archived';
      createdAt: string;
      updatedAt: string;
    }>([
      [
        'friday-high',
        {
          id: 'friday-high',
          nodeId: 'local',
          name: '星期五 · high',
          role: '总控',
          provider: 'agy',
          sessionId: 'sess-friday-high',
          avatarPokemonId: 493,
          workspaceDir: path.join(tmpRoot, 'tasks', '_friday'),
          launchCwd: tmpRoot,
          status: 'active',
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T00:00:00.000Z',
        },
      ],
      [
        'adas-pm',
        {
          id: 'adas-pm',
          nodeId: 'local',
          name: 'ADAS PM',
          role: '项目经理',
          provider: 'claude',
          sessionId: null,
          avatarPokemonId: 384,
          workspaceDir: pmWorkspace,
          launchCwd: pmWorkspace,
          status: 'active',
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T00:00:00.000Z',
        },
      ],
      [
        'mac-adas-algo',
        {
          id: 'mac-adas-algo',
          nodeId: 'local',
          name: 'mac 端 adas 算法',
          role: '算法全栈',
          provider: 'agy',
          sessionId: 'sess-algo-busy',
          avatarPokemonId: 25,
          workspaceDir: devWorkspace,
          launchCwd: devWorkspace,
          status: 'active',
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T00:00:00.000Z',
        },
      ],
    ]);

    const agentsRepository = {
      listAgents: () => [...agentStore.values()],
      getAgent: (id: string) => agentStore.get(id) ?? null,
      updateAgent: (id: string, patch: { sessionId?: string | null; provider?: string }) => {
        const existing = agentStore.get(id);
        if (!existing) return null;
        const updated = {
          ...existing,
          ...(patch.sessionId !== undefined ? { sessionId: patch.sessionId } : {}),
          ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
        };
        agentStore.set(id, updated);
        return updated;
      },
    };

    let algoBusy = true;
    const dispatches: Array<{
      taskId: string;
      provider: string;
      sessionId?: string;
      cwd: string;
      prompt: string;
    }> = [];

    const service = createGroupChatService({
      repository,
      agentsRepository,
      workbenchRoot: tmpRoot,
    });

    const broadcastUpdatedAgentIds: string[] = [];
    const coordinator = createGroupChatCoordinator({
      workbenchRoot: tmpRoot,
      groupChatService: service,
      agentsRepository,
      broadcastAgentsUpdated: (agentId) => {
        broadcastUpdatedAgentIds.push(agentId);
      },
      tasksService: {
        readTask: async (taskId) => {
          if (taskId === 'adas-development') {
            return {
              id: 'adas-development',
              title: 'ADAS 开发',
              status: 'in_progress',
              repos: ['adas-core'],
              sessions: [],
              taskDir: projectDir,
              updatedAt: '2026-12-06T00:00:00.000Z',
            } as never;
          }
          return null;
        },
      },
      listTaskPtySnapshots: () => [],
      listAllPtySnapshots: () => [
        {
          ptyKey: 'task:other-task:agy:sess-algo-busy',
          taskId: 'other-task',
          provider: 'agy',
          sessionId: 'sess-algo-busy',
          cwd: devWorkspace,
          alive: true,
          busy: algoBusy,
          state: algoBusy ? 'running' : 'idle',
          userTypingActive: false,
          externalLockDetected: false,
          lastDispatchedAt: null,
        } as never,
      ],
      dispatchPty: (input) => {
        dispatches.push({
          taskId: input.taskId,
          provider: input.provider,
          sessionId: input.sessionId,
          cwd: input.cwd,
          prompt: input.prompt,
        });
        const boundId = input.sessionId ?? 'sess-pm-onboarded';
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

    try {
      const { channel } = service.ensureProjectGroupChannel({
        projectId: 'adas-development',
        projectTitle: 'ADAS 开发',
        members: [
          { agentId: 'adas-pm', memberRole: 'pm', taskId: 'adas-development', sessionId: null, name: 'ADAS PM' },
          { agentId: 'yolo-win-1', agentNodeId: 'node-win', memberRole: 'dev', taskId: 'adas-development', sessionId: 'sess-win-1', name: 'Win 算法 1 号' },
        ],
      });

      // 1. Newly bound sessionless PM (even when caller omits projectDir/repos -> dynamically resolved via tasksService.readTask)
      //    launches fresh PTY in pmWorkspace with doc-reading prompt & writes back sessionId.
      const pmRes = await coordinator.wakeAgentForProjectOnboarding({
        projectId: 'adas-development',
        projectTitle: 'ADAS 开发',
        projectChannelId: channel.id,
        agentId: 'adas-pm',
        agentNodeId: 'local',
        memberRole: 'pm',
      });
      assert.equal(pmRes.status, 'dispatched');
      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0].sessionId, undefined);
      assert.equal(dispatches[0].provider, 'claude');
      assert.equal(dispatches[0].cwd, pmWorkspace);
      assert.ok(dispatches[0].prompt.includes(projectDir));
      assert.ok(dispatches[0].prompt.includes('adas-core'));
      assert.ok(dispatches[0].prompt.includes('memory.md'));
      assert.ok(dispatches[0].prompt.includes(channel.id));
      assert.equal(agentStore.get('adas-pm')?.sessionId, 'sess-pm-onboarded');

      // 2. Duplicate trigger within 10s dedupe window is skipped cleanly.
      const dupRes = await coordinator.wakeAgentForProjectOnboarding({
        projectId: 'adas-development',
        projectTitle: 'ADAS 开发',
        projectDir,
        projectChannelId: channel.id,
        agentId: 'adas-pm',
        agentNodeId: 'local',
        memberRole: 'pm',
      });
      assert.deepEqual(dupRes, { status: 'skipped', reason: 'deduplicated' });
      assert.equal(dispatches.length, 1);

      // 3. Coordinator `_friday` / `friday-high` is strictly skipped (never self-wakes).
      const fridayRes1 = await coordinator.wakeAgentForProjectOnboarding({
        projectId: 'adas-development',
        projectTitle: 'ADAS 开发',
        projectChannelId: channel.id,
        agentId: 'friday-high',
      });
      const fridayRes2 = await coordinator.wakeAgentForProjectOnboarding({
        projectId: 'adas-development',
        projectTitle: 'ADAS 开发',
        projectChannelId: channel.id,
        agentId: '_friday',
      });
      assert.deepEqual(fridayRes1, { status: 'skipped', reason: 'owner_self' });
      assert.deepEqual(fridayRes2, { status: 'skipped', reason: 'owner_self' });
      assert.equal(dispatches.length, 1);

      // 4. Busy existing local agent queues onboarding and auto-dispatches when its session turns idle.
      const busyRes = await coordinator.wakeAgentForProjectOnboarding({
        projectId: 'adas-development',
        projectTitle: 'ADAS 开发',
        projectDir,
        projectChannelId: channel.id,
        agentId: 'mac-adas-algo',
        agentNodeId: 'local',
        memberRole: 'member',
      });
      assert.equal(busyRes.status, 'queued_busy');
      assert.equal(dispatches.length, 1);

      algoBusy = false;
      await coordinator.handleLifecycleEvent({
        type: 'turn_idle',
        ptyKey: 'task:other-task:agy:sess-algo-busy',
        taskId: 'other-task',
        provider: 'agy',
        sessionId: 'sess-algo-busy',
        cwd: devWorkspace,
        recentOutput: '',
        lastDispatchedAt: Date.now(),
      });
      assert.equal(dispatches.length, 2);
      assert.equal(dispatches[1].sessionId, 'sess-algo-busy');
      assert.ok(dispatches[1].prompt.includes(projectDir));

      // 5. Remote Windows agent NEVER launches a local PTY; posts targeted mention in project group for `/ws/group-sync`.
      const remoteRes = await coordinator.wakeAgentForProjectOnboarding({
        projectId: 'adas-development',
        projectTitle: 'ADAS 开发',
        projectDir,
        projectChannelId: channel.id,
        agentId: 'yolo-win-1',
        agentNodeId: 'node-win',
        memberRole: 'dev',
      });
      assert.equal(remoteRes.status, 'remote_notified');
      assert.equal(dispatches.length, 2);
      const msgs = service.readMessages({ channelId: channel.id }).messages;
      const remoteNotice = msgs.find((m) => m.mentions.includes('agent:node-win:yolo-win-1'));
      assert.ok(remoteNotice);
      assert.equal(remoteNotice?.needsUserAttention, false);
    } finally {
      coordinator.stop();
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('project group structured @mention with agent:local:adas-pm or session: wakes ONLY exact target and NEVER hijacks sibling project member', () => {
    const channel: GroupChannelRecord = {
      id: 'project:local:adas-development',
      kind: 'group',
      title: 'ADAS 开发 · 项目群',
      participants: [
        { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
        {
          key: 'agent:local:adas-pm',
          kind: 'task',
          nodeId: 'local',
          taskId: 'adas-development',
          taskTitle: 'ADAS 开发',
          agentId: 'adas-pm',
          memberRole: 'pm',
          label: 'ADAS PM',
        },
        {
          key: 'session:local:adas-development:7d39597b',
          kind: 'session',
          nodeId: 'local',
          taskId: 'adas-development',
          taskTitle: 'ADAS 开发',
          sessionId: '7d39597b',
          sessionLabel: 'mac 端 adas 算法',
          agentId: 'mac-adas-algo',
          memberRole: 'dev',
          label: 'mac 端 adas 算法',
        },
      ],
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
    };

    const makeMsg = (content: string, mentions: string[]): GroupMessageRecord => ({
      id: 1,
      msgUid: 'msg-mention-test',
      channelId: channel.id,
      senderType: 'user',
      senderName: '我',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: null,
      taskTitle: null,
      sessionId: null,
      provider: null,
      kind: 'chat',
      background: null,
      conclusion: null,
      content,
      artifacts: [],
      mentions,
      needsUserAttention: false,
      createdAt: '2026-12-06T06:20:00.000Z',
    });

    // 1. Structured mention `agent:local:adas-pm` from frontend @ menu wakes ONLY adas-pm.
    const t1 = resolveProjectGroupWakeTargets({
      message: makeMsg('@ADAS PM 看下进度', ['agent:local:adas-pm']),
      channel,
      origin: 'local',
      assignedNodeIdOnHub: null,
    });
    assert.deepEqual(t1, [{ taskId: 'adas-development', agentId: 'adas-pm' }]);

    // 2. Unmentioned user message (or legacy bare-name mention) falls back to PM (`adas-pm`) ONLY.
    const t2 = resolveProjectGroupWakeTargets({
      message: makeMsg('同步一下整体进展', []),
      channel,
      origin: 'local',
      assignedNodeIdOnHub: null,
    });
    assert.deepEqual(t2, [{ taskId: 'adas-development', agentId: 'adas-pm' }]);

    // 3. Structured `agent:local:mac-adas-algo` or `session:local:adas-development:7d39597b` wakes ONLY `7d39597b` (NOT adas-pm).
    const t3 = resolveProjectGroupWakeTargets({
      message: makeMsg('@mac 端 adas 算法 跑完指标告诉我', ['agent:local:mac-adas-algo']),
      channel,
      origin: 'local',
      assignedNodeIdOnHub: null,
    });
    assert.deepEqual(t3, [{ taskId: 'adas-development', sessionId: '7d39597b', agentId: 'mac-adas-algo' }]);

    const t4 = resolveProjectGroupWakeTargets({
      message: makeMsg('请看评测报告', ['session:local:adas-development:7d39597b']),
      channel,
      origin: 'local',
      assignedNodeIdOnHub: null,
    });
    assert.deepEqual(t4, [{ taskId: 'adas-development', sessionId: '7d39597b', agentId: 'mac-adas-algo' }]);
  });

  it('supports DM creation and wakeup for sessionless / unbound agents without a workbench_tasks row', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'group-chat-unbound-dm-'));
    const agentWorkspace = path.join(tmpRoot, 'agents', 'unbound-new-dev');
    fs.mkdirSync(agentWorkspace, { recursive: true });
    const { db, repository } = createMemoryRepository();

    const agentStore = new Map<string, any>([
      [
        'unbound-new-dev',
        {
          id: 'unbound-new-dev',
          nodeId: 'local',
          name: '新人前端',
          role: '前端设计',
          provider: 'claude',
          sessionId: null,
          avatarPokemonId: 133,
          workspaceDir: agentWorkspace,
          launchCwd: agentWorkspace,
          status: 'active',
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T00:00:00.000Z',
        },
      ],
    ]);

    const agentsRepository = {
      listAgents: () => [...agentStore.values()],
      getAgent: (id: string) => agentStore.get(id) ?? null,
      updateAgent: (id: string, patch: { sessionId?: string | null; provider?: string }) => {
        const current = agentStore.get(id);
        if (!current) return null;
        const updated = { ...current, ...patch };
        agentStore.set(id, updated);
        return updated;
      },
    } as never;

    const service = createGroupChatService({
      repository,
      agentsRepository,
      workbenchRoot: tmpRoot,
    });

    const dispatches: Array<{ taskId: string; provider: string; sessionId?: string; cwd: string; prompt: string }> = [];
    const coordinator = createGroupChatCoordinator({
      workbenchRoot: tmpRoot,
      groupChatService: service,
      agentsRepository,
      broadcastAgentsUpdated: () => undefined,
      tasksService: {
        // Unbound agent has NO row in workbench_tasks!
        readTask: async () => null,
      },
      listTaskPtySnapshots: () => [],
      listAllPtySnapshots: () => [],
      dispatchPty: (input) => {
        dispatches.push({
          taskId: input.taskId,
          provider: input.provider,
          sessionId: input.sessionId,
          cwd: input.cwd,
          prompt: input.prompt,
        });
        const boundId = input.sessionId ?? 'sess-unbound-1';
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

    coordinator.start();

    try {
      // 1. Start DM via `toMemberId: "agent:local:unbound-new-dev"` succeeds with authoritative name & avatar.
      const created = await service.ensureDmChannel({
        toMemberId: 'agent:local:unbound-new-dev',
        toTaskId: 'unbound-new-dev',
        toNodeId: 'local',
      });
      assert.equal(created.created, true);
      assert.equal(created.channel.id, 'dm:agent:local:unbound-new-dev__user:local');
      const peer = created.channel.participants.find((p) => p.kind !== 'user');
      assert.equal(peer?.agentId, 'unbound-new-dev');
      assert.equal(peer?.label, '新人前端');
      assert.equal(peer?.avatarPokemonId, 133);

      // 2. Sending a boss message wakes the unbound agent in its own workspace and writes back sessionId!
      await service.sendMessage({
        channelId: created.channel.id,
        senderType: 'user',
        content: '欢迎入职，先熟悉一下工作区',
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0].taskId, 'unbound-new-dev');
      assert.equal(dispatches[0].provider, 'claude');
      assert.equal(dispatches[0].sessionId, undefined);
      assert.equal(dispatches[0].cwd, agentWorkspace);
      assert.ok(dispatches[0].prompt.includes('欢迎入职'));
      assert.equal(agentStore.get('unbound-new-dev')?.sessionId, 'sess-unbound-1');

      // 3. DM channel participant is synced with the newly bound sessionId (keeping DM channel ID stable)
      //    so the second message wakes `sess-unbound-1` directly without creating a duplicate session.
      const updatedDm = service.repository.getChannelById(created.channel.id);
      const updatedPeer = updatedDm?.participants.find((p) => p.kind !== 'user');
      assert.equal(updatedPeer?.sessionId, 'sess-unbound-1');

      await service.sendMessage({
        channelId: created.channel.id,
        senderType: 'user',
        content: '第二条消息测试续聊',
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      assert.equal(dispatches.length, 2);
      assert.equal(dispatches[1].sessionId, 'sess-unbound-1');
      assert.ok(dispatches[1].prompt.includes('第二条消息测试续聊'));
    } finally {
      coordinator.stop();
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('embeds explicit terminal-invisibility and ToolSearch MCP reply instructions in all wakeup prompts', () => {
    const sampleMessage: GroupMessageRecord = {
      id: 101,
      msgUid: 'uid-wakeup-visibility-1',
      channelId: 'project:local:task-management',
      senderType: 'user',
      senderName: '我',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: null,
      taskTitle: null,
      sessionId: null,
      provider: null,
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '请汇报进度',
      artifacts: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: '2026-12-06T07:00:00.000Z',
    };

    const prompts = [
      buildOwnerWakeupPrompt([sampleMessage], { targetSessionId: 'sess-friday' }),
      buildDmWakeupPrompt({
        channelId: 'dm:session:local:task-management:sess-1__user:local',
        targetTaskId: 'task-management',
        targetSessionId: 'sess-1',
        messages: [sampleMessage],
      }),
      buildProjectGroupWakeupPrompt({
        channelId: 'project:local:task-management',
        channelTitle: 'Agent 任务管理系统 · 项目群',
        targetTaskId: 'task-management',
        targetSessionId: 'sess-1',
        messages: [sampleMessage],
      }),
      buildMainGroupUserMentionPrompt({
        targetTaskId: 'task-management',
        targetSessionId: 'sess-1',
        messages: [sampleMessage],
      }),
    ];

    for (const prompt of prompts) {
      assert.ok(prompt.includes('你在终端直接打印的文字在聊天窗口中不可见'), `missing visibility notice in: ${prompt}`);
      assert.ok(prompt.includes('`friday-group` MCP'), `missing friday-group MCP reference in: ${prompt}`);
      assert.ok(prompt.includes('`send_group_message`'), `missing send_group_message instruction in: ${prompt}`);
      assert.ok(prompt.includes('`ToolSearch`'), `missing ToolSearch hint in: ${prompt}`);
    }

    // When a boss (senderType='user') message is present, DM and project-group prompts MUST require replying
    // (never include the anti-loop silence hint); peer-only batches retain the anti-loop silence hint.
    const bossDmPrompt = prompts[1];
    const bossProjectPrompt = prompts[2];
    for (const bossPrompt of [bossDmPrompt, bossProjectPrompt]) {
      assert.ok(bossPrompt.includes('用户亲自发来的消息（哪怕只是 `hello` 或简短问候）务必调用 `send_group_message` 简短回复，切勿沉默'));
      assert.equal(bossPrompt.includes('老板'), false, 'wakeup prompt template must not hardcode 老板');
      assert.equal(bossPrompt.includes('无需再发客套回复'), false);
      assert.equal(bossPrompt.includes('无需回复以免造成无效循环对话'), false);
    }

    const peerMessage: GroupMessageRecord = {
      ...sampleMessage,
      id: 102,
      msgUid: 'uid-wakeup-visibility-peer',
      senderType: 'member',
      senderName: '工程 1 号',
      taskId: 'task-management',
      content: '收到',
    };
    const peerDmPrompt = buildDmWakeupPrompt({
      channelId: 'dm:session:local:task-management:sess-1__session:local:task-management:sess-2',
      targetTaskId: 'task-management',
      targetSessionId: 'sess-1',
      messages: [peerMessage],
    });
    const peerProjectPrompt = buildProjectGroupWakeupPrompt({
      channelId: 'project:local:task-management',
      channelTitle: 'Agent 任务管理系统 · 项目群',
      targetTaskId: 'task-management',
      targetSessionId: 'sess-1',
      messages: [peerMessage],
    });
    assert.ok(peerDmPrompt.includes('无需再发客套回复以免造成无效循环对话'));
    assert.equal(peerDmPrompt.includes('切勿沉默'), false);
    assert.ok(peerProjectPrompt.includes('无需回复以免造成无效循环对话'));
    assert.equal(peerProjectPrompt.includes('切勿沉默'), false);
  });

  it('precisely identifies coordinator agents by role === 总控 without prefix/name guessing or skipping friday-* onboarding', async () => {
    // 1. Unit checks for peer-equal isCoordinatorAgentId (role === '总控' or exact '_friday' on ANY node):
    assert.equal(isCoordinatorAgentId('_friday'), true);
    assert.equal(isCoordinatorAgentId('_friday', { nodeId: 'node-win' }), true);
    assert.equal(isCoordinatorAgentId('friday-high'), false);
    assert.equal(isCoordinatorAgentId('friday-medium'), false);
    assert.equal(isCoordinatorAgentId('friday-fast'), false);
    assert.equal(isCoordinatorAgentId('friday-high', { nodeId: 'local' }), false);
    assert.equal(isCoordinatorAgentId('friday-high', { role: '总控', nodeId: 'local' }), true);
    assert.equal(isCoordinatorAgentId('friday-high', { role: '总控', nodeId: 'node-win' }), true);
    assert.equal(isCoordinatorAgentId('custom-boss-coord', { role: '总控', nodeId: 'local' }), true);
    assert.equal(isCoordinatorAgentId('custom-boss-coord', { role: '总控', nodeId: 'node-win' }), true);
    assert.equal(isCoordinatorAgentId('friday-desktop-056fdd', { role: '工程全栈', nodeId: 'node-win' }), false);
    assert.equal(isCoordinatorAgentId('friday-desktop-056fdd', { nodeId: 'local' }), false);
    assert.equal(isCoordinatorAgentId('friday-group-chat-a06f1a', { role: '工程全栈', nodeId: 'local' }), false);
    assert.equal(isCoordinatorAgentId('friday-high', { role: '工程全栈', nodeId: 'local' }), false);

    // 1b. Unit checks for messageMentionsLocalOwner: pure structured IDs only (ignores body text & bare names).
    assert.equal(
      messageMentionsLocalOwner(
        { mentions: ['friday-desktop-056fdd'] },
        { origin: 'local', assignedNodeIdOnHub: null, localCoordinatorAgentIds: ['friday-high'] },
      ),
      false,
    );
    assert.equal(
      messageMentionsLocalOwner(
        { mentions: [] },
        { origin: 'local', assignedNodeIdOnHub: null, localCoordinatorAgentIds: ['friday-high'] },
      ),
      false,
    );
    assert.equal(
      messageMentionsLocalOwner(
        { mentions: ['agent:local:friday-high'] },
        { origin: 'local', assignedNodeIdOnHub: null, localCoordinatorAgentIds: ['friday-high'] },
      ),
      true,
    );
    assert.equal(
      messageMentionsLocalOwner(
        { mentions: ['agent:node-win:_friday'] },
        { origin: 'local', assignedNodeIdOnHub: null, localCoordinatorAgentIds: ['friday-high'] },
      ),
      false,
    );
    assert.equal(
      messageMentionsLocalOwner(
        { mentions: ['task:local:_friday'] },
        { origin: 'local', assignedNodeIdOnHub: null },
      ),
      true,
    );

    // 1c. parseParticipantKey resolves agent:<nodeId>:<agentId> coordinator kind via resolveAgentRole callback.
    assert.equal(
      parseParticipantKey('agent:local:custom-boss-coord', {
        resolveAgentRole: (_node, id) => (id === 'custom-boss-coord' ? '总控' : null),
      })?.kind,
      'owner',
    );
    assert.equal(
      parseParticipantKey('agent:local:friday-high', {
        resolveAgentRole: () => '工程全栈',
      })?.kind,
      'task',
    );

    // 2. Binding `friday-desktop-056fdd` (remote Win 工程 4 号) and `friday-group-chat-a06f1a` (local 工程 3 号)
    //    into a project group MUST NOT mark them as `taskId: "_friday"`, `kind: "owner"`, or Arceus (#493)!
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-coord-id-guard-'));
    const { db, repository } = createMemoryRepository();
    const mockAgents = [
      {
        id: 'friday-high',
        nodeId: 'local',
        name: '星期五 · high',
        role: '总控',
        provider: 'agy',
        sessionId: 'sess-fri-high',
        avatarPokemonId: 493,
        workspaceDir: path.join(tmpRoot, 'tasks', '_friday'),
        launchCwd: tmpRoot,
        status: 'active' as const,
        createdAt: '2026-12-06T00:00:00.000Z',
        updatedAt: '2026-12-06T00:00:00.000Z',
      },
      {
        id: 'custom-boss-coord',
        nodeId: 'local',
        name: '大管家',
        role: '总控',
        provider: 'agy',
        sessionId: null,
        avatarPokemonId: 493,
        workspaceDir: path.join(tmpRoot, 'tasks', '_friday'),
        launchCwd: tmpRoot,
        status: 'active' as const,
        createdAt: '2026-12-06T00:00:00.000Z',
        updatedAt: '2026-12-06T00:00:00.000Z',
      },
      {
        id: 'friday-group-chat-a06f1a',
        nodeId: 'local',
        name: '工程 3 号',
        role: '工程全栈',
        provider: 'agy',
        sessionId: null,
        avatarPokemonId: 113,
        workspaceDir: path.join(tmpRoot, 'tasks', 'task-management'),
        launchCwd: tmpRoot,
        status: 'active' as const,
        createdAt: '2026-12-06T00:00:00.000Z',
        updatedAt: '2026-12-06T00:00:00.000Z',
      },
    ];
    const mockAgentsRepo = {
      listAgents: () => mockAgents,
      getAgent: (id: string) => mockAgents.find((a) => a.id === id) ?? null,
    };
    const service = createGroupChatService({
      repository,
      agentsRepository: mockAgentsRepo as never,
      workbenchRoot: tmpRoot,
    });

    try {
      const { channel } = service.ensureProjectGroupChannel({
        projectId: 'task-management',
        projectTitle: 'Agent 任务管理系统',
        members: [
          {
            agentId: 'friday-high',
            agentNodeId: 'local',
            name: '星期五 · high',
            role: '总控',
            memberRole: 'pm',
            sessionId: 'sess-fri-high',
            avatarPokemonId: 493,
          },
          {
            agentId: 'friday-desktop-056fdd',
            agentNodeId: 'node-win',
            name: 'Win 工程 4 号',
            role: '工程全栈',
            memberRole: 'member',
            sessionId: 'sess-win-eng4',
            avatarPokemonId: 123,
          },
          {
            agentId: 'friday-group-chat-a06f1a',
            agentNodeId: 'local',
            name: '工程 3 号',
            role: '工程全栈',
            memberRole: 'member',
            sessionId: null,
            avatarPokemonId: 113,
          },
        ],
      });

      const friParticipant = channel.participants.find((p) => p.agentId === 'friday-high');
      const winEng4 = channel.participants.find((p) => p.agentId === 'friday-desktop-056fdd');
      const localEng3 = channel.participants.find((p) => p.agentId === 'friday-group-chat-a06f1a');

      assert.equal(friParticipant?.taskId, '_friday');
      assert.equal(winEng4?.taskId, 'task-management');
      assert.equal(winEng4?.kind, 'session');
      assert.equal(winEng4?.label, 'Win 工程 4 号');
      assert.equal(winEng4?.avatarPokemonId, 123);
      assert.equal(localEng3?.taskId, 'task-management');
      assert.equal(localEng3?.kind, 'task');
      assert.equal(localEng3?.key, 'agent:local:friday-group-chat-a06f1a');
      assert.equal(localEng3?.label, '工程 3 号');

      // 2b. syncAgentAvatarInChannels resolves local role from agentsRepository for custom-named coordinator.
      repository.upsertChannel({
        id: 'dm:task:local:_friday__user:local',
        kind: 'dm',
        title: '星期五',
        participants: [
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
          { key: 'task:local:_friday', kind: 'owner', nodeId: 'local', taskId: '_friday', label: '星期五', avatarPokemonId: 493 },
        ],
      });
      service.syncAgentAvatarInChannels({
        agentId: 'custom-boss-coord',
        agentNodeId: 'local',
        avatarPokemonId: 151,
      });
      const syncedDm = repository.getChannelById('dm:task:local:_friday__user:local');
      assert.equal(syncedDm?.participants.find((p) => p.taskId === '_friday')?.avatarPokemonId, 151);

      // 3. `wakeAgentForProjectOnboarding` skips real `role === '总控'` coordinators (even custom-named),
      //    while NEVER skipping `friday-desktop-056fdd`!
      const coordinator = createGroupChatCoordinator({
        workbenchRoot: tmpRoot,
        groupChatService: service,
        agentsRepository: mockAgentsRepo as never,
        tasksService: {
          readTask: async (taskId) =>
            taskId === 'task-management'
              ? ({
                  id: 'task-management',
                  title: 'Agent 任务管理系统',
                  status: 'in_progress',
                  repos: ['friday'],
                  sessions: [],
                  taskDir: path.join(tmpRoot, 'tasks', 'task-management'),
                } as never)
              : null,
        },
        listTaskPtySnapshots: () => [],
        listAllPtySnapshots: () => [],
        dispatchPty: () => ({ status: 'created', ptyKey: 'k', sessionId: 's', provider: 'agy', cwd: tmpRoot }),
        subscribePtyLifecycle: () => () => undefined,
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
      });

      const skippedOwner = await coordinator.wakeAgentForProjectOnboarding({
        projectId: 'task-management',
        projectTitle: 'Agent 任务管理系统',
        projectChannelId: channel.id,
        agentId: 'friday-high',
        agentNodeId: 'local',
      });
      assert.equal(skippedOwner.status, 'skipped');
      assert.equal(skippedOwner.reason, 'owner_self');

      const skippedCustomOwner = await coordinator.wakeAgentForProjectOnboarding({
        projectId: 'task-management',
        projectTitle: 'Agent 任务管理系统',
        projectChannelId: channel.id,
        agentId: 'custom-boss-coord',
        agentNodeId: 'local',
      });
      assert.equal(skippedCustomOwner.status, 'skipped');
      assert.equal(skippedCustomOwner.reason, 'owner_self');

      const winEng4Onboarding = await coordinator.wakeAgentForProjectOnboarding({
        projectId: 'task-management',
        projectTitle: 'Agent 任务管理系统',
        projectChannelId: channel.id,
        agentId: 'friday-desktop-056fdd',
        agentNodeId: 'node-win',
      });
      assert.equal(winEng4Onboarding.status, 'remote_notified');
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('pure structured mentions & anti-false-wakeup in body text / code blocks', () => {
  it('never wakes on plain @mentions in body/code blocks and wakes exact targets only via structured mentions array', async () => {
    // 1. Unit assertions on parseStructuredMention & validateAndNormalizeMentions
    assert.equal(isValidStructuredMention('agent:local:eng-1'), true);
    assert.equal(isValidStructuredMention('session:local:task-a:sess-1'), true);
    assert.equal(isValidStructuredMention('local:task-a:sess-1'), true);
    assert.equal(isValidStructuredMention('task:local:_friday'), true);
    assert.equal(isValidStructuredMention('user:local'), true);
    assert.equal(isValidStructuredMention('all'), true);
    assert.equal(isValidStructuredMention('工程 1 号'), false);
    assert.equal(isValidStructuredMention('@星期五'), false);
    assert.equal(isValidStructuredMention('agent:local:with space'), false);
    assert.equal(isValidStructuredMention('foo:bar'), false);

    const strictChecked = validateAndNormalizeMentions([
      '@agent:local:eng-1',
      '工程 1 号',
      'user:local',
    ]);
    assert.deepEqual(strictChecked.valid, ['agent:local:eng-1', 'user:local']);
    assert.deepEqual(strictChecked.invalid, ['工程 1 号']);

    // 2. Project group wakeup: plain `@工程 2 号` / backticks / fenced code blocks with `mentions: []` MUST NOT wake members!
    const projectChannel: GroupChannelRecord = {
      id: 'project:local:task-management',
      kind: 'group',
      title: 'Agent 任务管理系统 · 项目群',
      participants: [
        {
          key: 'session:local:_friday:friday-sid',
          kind: 'owner',
          nodeId: 'local',
          taskId: '_friday',
          taskTitle: '星期五',
          sessionId: 'friday-sid',
          sessionLabel: '星期五 · high',
          agentId: 'friday-high',
          memberRole: 'pm',
          label: '星期五 · high',
        },
        {
          key: 'session:local:task-management:eng1-sid',
          kind: 'session',
          nodeId: 'local',
          taskId: 'task-management',
          taskTitle: 'Agent 任务管理系统',
          sessionId: 'eng1-sid',
          sessionLabel: '工程 1 号',
          agentId: 'task-management-eng1',
          memberRole: 'member',
          label: '工程 1 号',
        },
        {
          key: 'session:local:task-management:eng2-sid',
          kind: 'session',
          nodeId: 'local',
          taskId: 'task-management',
          taskTitle: 'Agent 任务管理系统',
          sessionId: 'eng2-sid',
          sessionLabel: '工程 2 号',
          agentId: 'task-management-eng2',
          memberRole: 'member',
          label: '工程 2 号',
        },
        {
          key: 'session:local:adas:adas-pm-sid',
          kind: 'session',
          nodeId: 'local',
          taskId: 'adas',
          taskTitle: 'ADAS 开发',
          sessionId: 'adas-pm-sid',
          sessionLabel: 'ADAS PM',
          agentId: 'adas-pm',
          memberRole: 'member',
          label: 'ADAS PM',
        },
      ],
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
    };

    const makeProjectMsg = (
      content: string,
      senderType: 'owner' | 'user' = 'owner',
      mentions: string[] = [],
    ): GroupMessageRecord => ({
      id: 9001,
      msgUid: 'uid-9001',
      channelId: projectChannel.id,
      senderType,
      senderName: senderType === 'owner' ? '星期五 · high' : '我',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: senderType === 'owner' ? '_friday' : null,
      taskTitle: senderType === 'owner' ? '星期五' : null,
      sessionId: senderType === 'owner' ? 'friday-sid' : null,
      provider: null,
      kind: 'chat',
      background: null,
      conclusion: null,
      content,
      artifacts: [],
      mentions,
      needsUserAttention: false,
      createdAt: '2026-12-06T12:05:00.000Z',
    });

    // Body-only text (whether plain `@工程 2 号` or inside code blocks) with empty `mentions` -> zero wakeups!
    const falseExampleTargets = resolveProjectGroupWakeTargets({
      message: makeProjectMsg(
        '比如在手机飞书群里打 `@工程 2 号` 或 @工程 2 号，或者写：\n```\n@工程 1 号 跑单测\n```',
      ),
      channel: projectChannel,
      origin: 'local',
      assignedNodeIdOnHub: null,
    });
    assert.deepEqual(falseExampleTargets, []);

    // Structured `mentions` wakes ONLY the exact targeted members (`task-management-eng2` & `adas-pm`).
    const realTargets = resolveProjectGroupWakeTargets({
      message: makeProjectMsg(
        '文档里 `@工程 1 号` 只是示例，请 @工程 2 号 和 @ADAS PM 核对一下。',
        'owner',
        ['agent:local:task-management-eng2', 'agent:local:adas-pm'],
      ),
      channel: projectChannel,
      origin: 'local',
      assignedNodeIdOnHub: null,
    });
    assert.deepEqual(
      realTargets.map((t) => t.sessionId).sort(),
      ['adas-pm-sid', 'eng2-sid'],
    );

    // 3. Main group user mention routing: body-only `@工程2号` wakes NOBODY; structured `session:` wakes eng2 cleanly.
    const listLocalMembers: Parameters<typeof resolveMainGroupUserMentionTargets>[0]['listLocalMembers'] = async () => ({
      nodeId: 'local',
      nodeName: 'MacBook',
      members: [
        {
          memberId: 'local:task-management:eng1-sid',
          role: 'member',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: 'task-management',
          taskTitle: 'Agent 任务管理系统',
          taskStatus: 'in_progress',
          sessionId: 'eng1-sid',
          sessionLabel: '工程1号',
          provider: 'agy',
          repos: ['friday'],
          alive: true,
          busy: false,
          state: 'idle',
          mentionHandle: '@工程1号',
          lastMessageAt: null,
          messageCount: 0,
        },
        {
          memberId: 'local:task-management:eng2-sid',
          role: 'member',
          nodeId: 'local',
          nodeName: 'MacBook',
          taskId: 'task-management',
          taskTitle: 'Agent 任务管理系统',
          taskStatus: 'in_progress',
          sessionId: 'eng2-sid',
          sessionLabel: '工程2号',
          provider: 'agy',
          repos: ['friday'],
          alive: true,
          busy: false,
          state: 'idle',
          mentionHandle: '@工程2号',
          lastMessageAt: null,
          messageCount: 0,
        },
      ],
      unassignedTasks: [],
      queriedAt: '2026-12-06T12:05:00.000Z',
    });

    const mainGroupCodeOnly = await resolveMainGroupUserMentionTargets({
      message: {
        ...makeProjectMsg('示例：@工程2号 和 `@工程2号` 和 ```\n@工程1号\n```', 'user', []),
        channelId: MAIN_GROUP_CHANNEL_ID,
      },
      origin: 'local',
      assignedNodeIdOnHub: null,
      listLocalMembers,
    });
    assert.deepEqual(mainGroupCodeOnly, []);

    const mainGroupRealPing = await resolveMainGroupUserMentionTargets({
      message: {
        ...makeProjectMsg('先忽略 `@工程1号`，请 @工程2号 看一下', 'user', ['session:local:task-management:eng2-sid']),
        channelId: MAIN_GROUP_CHANNEL_ID,
      },
      origin: 'local',
      assignedNodeIdOnHub: null,
      listLocalMembers,
    });
    assert.deepEqual(mainGroupRealPing, [{ taskId: 'task-management', sessionId: 'eng2-sid' }]);
  });

  it('hydrates authoritative agent senderName onto historical member messages and onMessageCreated events (keeping user/system/owner untouched)', async () => {
    const { db, repository } = createMemoryRepository();
    try {
      const remoteWinNode = {
        id: 'node-win-qa',
        name: 'DESKTOP-WIN',
        url: 'https://192.0.2.10:3443',
        token: 'tok',
        insecureTls: true,
        createdAt: '2026-12-06T00:00:00.000Z',
        updatedAt: '2026-12-06T00:00:00.000Z',
      };

      const service = createGroupChatService({
        agentsRepository: createEmptyAgentsRepo(),
        repository,
        listRemoteNodes: () => [remoteWinNode],
        fetchRemoteNodeAgents: async () => [
          {
            id: 'win-qa-1',
            name: 'Win 验收 1 号',
            sessionId: 'sess-win-qa-1',
            avatarPokemonId: 196,
          },
        ],
      });

      await service.refreshRemoteAgentAvatars({ force: true });

      // 1. Insert a historical member message with legacy task title as senderName, plus owner/user/system messages.
      repository.insertMessage({
        msgUid: 'hist-win-qa-1',
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member',
        senderName: '双 Beta 分流压测与多模型切换验证',
        nodeId: 'node-win-qa',
        nodeName: 'DESKTOP-WIN',
        taskId: 'beta-stress',
        sessionId: 'sess-win-qa-1',
        kind: 'chat',
        content: '历史验收结论已提交',
      });
      repository.insertMessage({
        msgUid: 'hist-owner-1',
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'owner',
        senderName: '星期五 · high',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: '_friday',
        sessionId: 'sess-friday-high',
        kind: 'chat',
        content: '总控回复',
      });
      repository.insertMessage({
        msgUid: 'hist-user-1',
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'user',
        senderName: '我',
        nodeId: 'local',
        nodeName: 'MacBook',
        kind: 'chat',
        content: '老板提问',
      });

      const readRes = service.readMessages({ channelId: MAIN_GROUP_CHANNEL_ID });
      const hydratedMember = readRes.messages.find((m) => m.msgUid === 'hist-win-qa-1');
      assert.equal(hydratedMember?.senderName, 'Win 验收 1 号');
      assert.equal((hydratedMember as { avatarPokemonId?: number } | undefined)?.avatarPokemonId, 196);

      const ownerMsg = readRes.messages.find((m) => m.msgUid === 'hist-owner-1');
      assert.equal(ownerMsg?.senderName, '星期五 · high');
      const userMsg = readRes.messages.find((m) => m.msgUid === 'hist-user-1');
      assert.equal(userMsg?.senderName, '我');

      // 2. Live message creation/ingestion also emits hydrated senderName to onMessageCreated (e.g. Feishu IM bridge).
      const emitted: GroupMessageRecord[] = [];
      const unsub = service.onMessageCreated((msg) => {
        emitted.push(msg);
      });
      try {
        await service.sendMessage({
          msgUid: 'live-win-qa-2',
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'member',
          senderName: '双 Beta 分流压测与多模型切换验证',
          nodeId: 'node-win-qa',
          nodeName: 'DESKTOP-WIN',
          taskId: 'beta-stress',
          sessionId: 'sess-win-qa-1',
          content: '最新验收已通过',
        });
      } finally {
        unsub();
      }

      assert.equal(emitted.length, 1);
      assert.equal(emitted[0].senderName, 'Win 验收 1 号');
      assert.equal((emitted[0] as { avatarPokemonId?: number }).avatarPokemonId, 196);
    } finally {
      db.close();
    }
  });

  it('POST /api/group/focus-client broadcasts focus_channel to active /ws/group clients, handles empty/stale sockets, and desktop SSE notifications carry channelId', async () => {
    const { db, repository } = createMemoryRepository();
    const service = createGroupChatService({ agentsRepository: createEmptyAgentsRepo(), repository });

    const app = express();
    app.use('/api/group', createGroupChatRouter(service));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const dispatchToken = getOrCreateLocalDispatchToken();

    try {
      // 1. Desktop notification listener (backing SSE /notifications/stream) receives channelId.
      const ensuredProj = service.ensureProjectGroupChannel({
        projectNodeId: 'local',
        projectId: 'task-management',
        projectTitle: 'Agent 任务管理系统',
        members: [],
      });
      const projectChannelId = ensuredProj.channel.id;
      assert.match(projectChannelId, /^project:[0-9a-f-]{36}$/i);
      const desktopEvents: Array<{ channelId?: string; messageId: number }> = [];
      const unsubNotify = service.subscribeDesktopNotifications((event) => {
        desktopEvents.push({ channelId: event.channelId, messageId: event.messageId });
      });
      try {
        await service.sendMessage({
          channelId: projectChannelId,
          senderType: 'owner',
          taskId: '_friday',
          content: '测试系统通知携带 channelId',
          needsUserAttention: true,
        });
      } finally {
        unsubNotify();
      }
      assert.equal(desktopEvents.length, 1);
      assert.equal(desktopEvents[0].channelId, projectChannelId);

      // 2. No active WS clients -> focusedExisting: false, clientCount: 0.
      const noClientRes = await fetch(`${baseUrl}/api/group/focus-client`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Dispatch-Token': dispatchToken,
        },
        body: JSON.stringify({ channelId: projectChannelId, messageId: 1400 }),
      });
      assert.equal(noClientRes.status, 200);
      assert.deepEqual(await noClientRes.json(), {
        ok: true,
        focusedExisting: false,
        clientCount: 0,
      });

      // 3. Attach 1 open WS client + 1 closed stale WS client -> broadcasts focus_channel ONLY to open client.
      const receivedFrames: string[] = [];
      const openWs = {
        readyState: 1,
        send: (data: string) => {
          receivedFrames.push(data);
        },
        on: () => openWs,
      };
      const closedWs = {
        readyState: 3,
        send: () => {
          throw new Error('closed socket should not receive frames');
        },
        on: () => closedWs,
      };
      service.attachWebSocketClient(openWs as never);
      service.attachWebSocketClient(closedWs as never);
      receivedFrames.length = 0;

      const withClientRes = await fetch(`${baseUrl}/api/group/focus-client`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Dispatch-Token': dispatchToken,
        },
        body: JSON.stringify({ channelId: projectChannelId, messageId: 1400 }),
      });
      assert.equal(withClientRes.status, 200);
      assert.deepEqual(await withClientRes.json(), {
        ok: true,
        focusedExisting: true,
        clientCount: 1,
      });
      assert.deepEqual(
        receivedFrames.map((raw) => JSON.parse(raw)),
        [{ type: 'focus_channel', channelId: projectChannelId, messageId: 1400 }],
      );
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      db.close();
    }
  });

  it('supports configurable userDisplayName (e.g. 黄皮耗子) across historical/new messages, channel participants, previews, and @mention alerts', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-user-display-name-'));
    const { db, repository } = createMemoryRepository();
    let currentUserDisplayName = '我';
    const service = createGroupChatService({
      repository,
      agentsRepository: { listAgents: () => [] } as never,
      workbenchRoot: tmpRoot,
      getUserDisplayName: () => currentUserDisplayName,
    });

    try {
      // 1. Create a project group and send an initial user message under default name `'我'`.
      const created = service.ensureProjectGroupChannel({
        projectNodeId: 'local',
        projectId: 'pikachu-proj',
        projectTitle: '皮卡丘项目',
        members: [
          {
            agentId: 'eng-1',
            agentNodeId: 'local',
            name: '工程 1 号',
            role: '工程全栈',
            memberRole: 'member',
            sessionId: 'sess-eng-1',
          },
        ],
      });
      assert.equal(created.channel.participants.find((p) => p.kind === 'user')?.label, '我');

      const historicalUserMsg = await service.sendMessage({
        channelId: created.channel.id,
        senderType: 'user',
        content: '历史消息测试',
      });
      assert.equal(historicalUserMsg.message.senderName, '我');

      // 2. Dynamically change configured userDisplayName to `'黄皮耗子'`.
      currentUserDisplayName = '黄皮耗子';
      assert.equal(service.getUserDisplayName(), '黄皮耗子');

      // 3. Historical user message, channel user participant label, and lastSenderName preview all reflect `'黄皮耗子'`.
      const readAfterRename = service.readMessages({ channelId: created.channel.id });
      assert.equal(readAfterRename.messages[0]?.senderName, '黄皮耗子');

      const listedAfterRename = service.listChannels().channels.find((ch) => ch.id === created.channel.id);
      assert.equal(listedAfterRename?.participants.find((p) => p.kind === 'user')?.label, '黄皮耗子');
      assert.equal(listedAfterRename?.lastSenderName, '黄皮耗子');

      // 4. New user message & newly created DM channel default to `'黄皮耗子'`.
      const newUserMsg = await service.sendMessage({
        channelId: created.channel.id,
        senderType: 'user',
        content: '新消息测试',
      });
      assert.equal(newUserMsg.message.senderName, '黄皮耗子');

      const dm = await service.ensureDmChannel({
        toAgentId: 'eng-1',
        toNodeId: 'local',
      });
      assert.equal(dm.channel.participants.find((p) => p.kind === 'user')?.label, '黄皮耗子');

      // 5. Structured `user:local` triggers user notification routing (`needs_attention`), whereas plain body `@黄皮耗子` stays silent.
      const notifications: Array<{ reason: string; channelId?: string }> = [];
      const unsub = service.subscribeDesktopNotifications((event) => {
        notifications.push({ reason: event.reason, channelId: event.channelId });
      });
      try {
        await service.sendMessage({
          channelId: created.channel.id,
          senderType: 'member',
          taskId: 'pikachu-proj',
          sessionId: 'sess-eng-1',
          senderName: '工程 1 号',
          content: '@黄皮耗子 纯文本点名不再误弹提醒',
        });
        assert.equal(notifications.length, 0);

        await service.sendMessage({
          channelId: created.channel.id,
          senderType: 'member',
          taskId: 'pikachu-proj',
          sessionId: 'sess-eng-1',
          senderName: '工程 1 号',
          content: '@黄皮耗子 方案已就绪请拍板',
          mentions: ['user:local'],
        });
      } finally {
        unsub();
      }
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0].reason, 'needs_attention');
      assert.equal(notifications[0].channelId, created.channel.id);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces CJK word boundaries, symmetric node matching, agent: keys in main group/DM/upstream, non-493 coordinator rules, and toAgentId DM routing', async () => {
    const { db, repository } = createMemoryRepository();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-p0-mention-fix-'));
    try {
      // 1. Symmetric node equivalence (`isSameParticipantNode`).
      assert.equal(isSameParticipantNode('local', 'local', null), true);
      assert.equal(isSameParticipantNode('local', 'hub', null), true);
      assert.equal(isSameParticipantNode('hub', 'local', null), true);
      assert.equal(isSameParticipantNode('local', 'node-win-1', 'node-win-1'), true);
      assert.equal(isSameParticipantNode('node-win-1', 'local', 'node-win-1'), true);
      assert.equal(isSameParticipantNode('local', 'node-win-1', null), false);
      assert.equal(isSameParticipantNode('node-win-1', 'node-win-2', 'node-win-1'), false);

      // 2. `parseStructuredMention` strict canonical parsing (zero bare-name matching).
      assert.deepEqual(parseStructuredMention('agent:local:win-qa-2'), {
        kind: 'agent',
        nodeId: 'local',
        agentId: 'win-qa-2',
        canonical: 'agent:local:win-qa-2',
      });
      assert.deepEqual(parseStructuredMention('session:node-win:app-core:sess-1'), {
        kind: 'session',
        nodeId: 'node-win',
        taskId: 'app-core',
        sessionId: 'sess-1',
        canonical: 'session:node-win:app-core:sess-1',
      });
      assert.deepEqual(parseStructuredMention('local:app-core:sess-1'), {
        kind: 'session',
        nodeId: 'local',
        taskId: 'app-core',
        sessionId: 'sess-1',
        canonical: 'session:local:app-core:sess-1',
      });
      assert.deepEqual(parseStructuredMention('user:local'), {
        kind: 'user',
        nodeId: 'local',
        canonical: 'user:local',
      });
      assert.deepEqual(parseStructuredMention('all'), { kind: 'all', canonical: 'all' });
      assert.equal(parseStructuredMention('工程'), null);
      assert.equal(parseStructuredMention('@Win 验收 2 号'), null);

      // 3. Project group `<nodeId>:<taskId>:<sessionId>` checks nodeId + case-insensitive taskId.
      const upperProjectChannel: GroupChannelRecord = {
        id: 'project:00000000-0000-4000-8000-000000000999',
        kind: 'group',
        title: 'ADAS-Core · 项目群',
        projectNodeId: 'local',
        projectId: 'ADAS-Core',
        participants: [
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '老板' },
          {
            key: 'session:local:ADAS-Core:sess-mac-1',
            kind: 'session',
            nodeId: 'local',
            taskId: 'ADAS-Core',
            sessionId: 'sess-mac-1',
            agentId: 'mac-eng',
            memberRole: 'pm',
            label: 'Mac 工程',
          },
          {
            key: 'session:node-win:ADAS-Core:sess-win-1',
            kind: 'session',
            nodeId: 'node-win',
            taskId: 'ADAS-Core',
            sessionId: 'sess-win-1',
            agentId: 'win-eng',
            memberRole: 'member',
            label: 'Win 工程',
          },
        ],
        createdAt: '2026-12-07T00:00:00.000Z',
        updatedAt: '2026-12-07T00:00:00.000Z',
      };
      const mkMsg = (overrides: Partial<GroupMessageRecord>): GroupMessageRecord => ({
        id: 1,
        msgUid: `uid-${Math.random()}`,
        channelId: upperProjectChannel.id,
        senderType: 'user',
        senderName: '老板',
        nodeId: 'local',
        nodeName: 'MacBook',
        taskId: null,
        taskTitle: null,
        sessionId: null,
        provider: null,
        kind: 'chat',
        background: null,
        conclusion: null,
        content: '',
        artifacts: [],
        attachments: [],
        mentions: [],
        needsUserAttention: false,
        createdAt: '2026-12-07T00:00:00.000Z',
        ...overrides,
      });

      // Uppercase taskId matches case-insensitively when nodeId matches.
      const upperMatched = resolveProjectGroupWakeTargets({
        message: mkMsg({ content: 'ping', mentions: ['local:ADAS-Core:sess-mac-1'] }),
        channel: upperProjectChannel,
        origin: 'local',
        assignedNodeIdOnHub: null,
      });
      assert.deepEqual(upperMatched, [{ taskId: 'ADAS-Core', sessionId: 'sess-mac-1', agentId: 'mac-eng' }]);

      // Different nodeId (`node-other:ADAS-Core:sess-mac-1`) MUST NOT wake `local:ADAS-Core:sess-mac-1`.
      const wrongNodeTargets = resolveProjectGroupWakeTargets({
        message: mkMsg({ content: 'ping', mentions: ['node-other:ADAS-Core:sess-mac-1'] }),
        channel: upperProjectChannel,
        origin: 'local',
        assignedNodeIdOnHub: null,
      });
      assert.deepEqual(wrongNodeTargets, []);

      // 4. Main group `resolveMainGroupUserMentionTargets`: spaced full names & `agent:<nodeId>:<agentId>` (never split as `nodeId = 'agent'`).
      const listLocalMembers: Parameters<typeof resolveMainGroupUserMentionTargets>[0]['listLocalMembers'] = async () => ({
        nodeId: 'local',
        nodeName: 'Win机',
        members: [
          {
            memberId: 'local:app-core:sess-win-qa-2',
            role: 'member',
            nodeId: 'local',
            nodeName: 'Win机',
            taskId: 'app-core',
            taskTitle: 'app-core',
            taskStatus: 'in_progress',
            repos: [],
            sessionId: 'sess-win-qa-2',
            provider: 'codex',
            sessionLabel: 'Win 验收 2 号',
            mentionHandle: '@app-core',
            alive: true,
            busy: false,
            state: 'idle',
            lastMessageAt: null,
            messageCount: 0,
          },
          {
            memberId: 'local:generic-eng:sess-generic-eng',
            role: 'member',
            nodeId: 'local',
            nodeName: 'Win机',
            taskId: 'generic-eng',
            taskTitle: '工程',
            taskStatus: 'in_progress',
            repos: [],
            sessionId: 'sess-generic-eng',
            provider: 'codex',
            sessionLabel: '工程',
            mentionHandle: '@generic-eng',
            alive: true,
            busy: false,
            state: 'idle',
            lastMessageAt: null,
            messageCount: 0,
          },
        ],
        unassignedTasks: [],
      });

      const localAgents = [
        { id: 'win-qa-2', name: 'Win 验收 2 号', role: '验收', sessionId: 'sess-win-qa-2' },
        { id: 'win-solo', name: '工程 1 号', role: '工程', sessionId: null },
      ];

      // 4a. Plain body `@Win 验收 2 号` without structured mentions wakes NOBODY; structured `agent:node-win:win-qa-2` wakes `sess-win-qa-2`.
      const mainBodyOnlyTargets = await resolveMainGroupUserMentionTargets({
        message: mkMsg({ channelId: MAIN_GROUP_CHANNEL_ID, content: '@Win 验收 2 号 汇报一下进度' }),
        origin: 'downstream',
        assignedNodeIdOnHub: 'node-win',
        listLocalMembers,
        listLocalAgents: () => localAgents,
      });
      assert.deepEqual(mainBodyOnlyTargets, []);

      const mainStructuredWinQa = await resolveMainGroupUserMentionTargets({
        message: mkMsg({
          channelId: MAIN_GROUP_CHANNEL_ID,
          content: '@Win 验收 2 号 汇报一下进度',
          mentions: ['agent:node-win:win-qa-2'],
        }),
        origin: 'downstream',
        assignedNodeIdOnHub: 'node-win',
        listLocalMembers,
        listLocalAgents: () => localAgents,
      });
      assert.deepEqual(mainStructuredWinQa, [{ taskId: 'app-core', sessionId: 'sess-win-qa-2', agentId: 'win-qa-2' }]);

      // 4b. Structured `agent:local:win-solo` wakes ONLY `win-solo` and does NOT falsely wake `工程` (`sess-generic-eng`)!
      const mainBoundaryTargets = await resolveMainGroupUserMentionTargets({
        message: mkMsg({
          channelId: MAIN_GROUP_CHANNEL_ID,
          content: '@工程 1 号 跑下测试',
          mentions: ['agent:local:win-solo'],
        }),
        origin: 'local',
        assignedNodeIdOnHub: null,
        listLocalMembers,
        listLocalAgents: () => localAgents,
      });
      assert.deepEqual(mainBoundaryTargets, [{ taskId: 'win-solo', agentId: 'win-solo' }]);

      // 4c. Structured `agent:node-win:win-solo` wakes ONLY `win-solo` on `node-win`, never silently dropped as `nodeId = 'agent'`.
      const mainStructuredAgent = await resolveMainGroupUserMentionTargets({
        message: mkMsg({
          channelId: MAIN_GROUP_CHANNEL_ID,
          content: '请处理',
          mentions: ['agent:node-win:win-solo'],
        }),
        origin: 'downstream',
        assignedNodeIdOnHub: 'node-win',
        listLocalMembers,
        listLocalAgents: () => localAgents,
      });
      assert.deepEqual(mainStructuredAgent, [{ taskId: 'win-solo', agentId: 'win-solo' }]);

      // 4d. `messageMentionsLocalOwner` handles `agent:local:_friday` without falsely triggering on ordinary `agent:` tokens.
      assert.equal(
        messageMentionsLocalOwner(
          { mentions: ['agent:local:_friday'] },
          { origin: 'local', assignedNodeIdOnHub: null },
        ),
        true,
      );
      assert.equal(
        messageMentionsLocalOwner(
          { mentions: ['agent:node-win:win-solo'] },
          { origin: 'local', assignedNodeIdOnHub: null },
        ),
        false,
      );

      // 5. DM `resolveDmWakeTargets`: structured `mentions` narrows to ONE participant, and sessionless `agent:` sender never self-wakes.
      const twoAgentDm: GroupChannelRecord = {
        id: 'dm:agent:local:solo-a__session:local:app-core:sess-win-qa-2',
        kind: 'dm',
        title: '双员工单聊',
        participants: [
          {
            key: 'agent:local:solo-a',
            kind: 'task',
            nodeId: 'local',
            taskId: 'solo-a',
            agentId: 'solo-a',
            label: '工程 1 号',
          },
          {
            key: 'session:local:app-core:sess-win-qa-2',
            kind: 'session',
            nodeId: 'local',
            taskId: 'app-core',
            sessionId: 'sess-win-qa-2',
            agentId: 'win-qa-2',
            label: 'Win 验收 2 号',
          },
        ],
        createdAt: '2026-12-07T00:00:00.000Z',
        updatedAt: '2026-12-07T00:00:00.000Z',
      };
      const dmNarrowed = resolveDmWakeTargets({
        message: mkMsg({
          channelId: twoAgentDm.id,
          senderType: 'user',
          content: '忽略 `@工程 1 号` 示例，请 @Win 验收 2 号 单独核对',
          mentions: ['agent:local:win-qa-2'],
        }),
        channel: twoAgentDm,
        origin: 'local',
        assignedNodeIdOnHub: null,
      });
      assert.deepEqual(dmNarrowed, [{ taskId: 'app-core', sessionId: 'sess-win-qa-2', agentId: 'win-qa-2' }]);

      // Sessionless `solo-a` sending in DM must NOT self-wake (only wakes peer `win-qa-2`).
      const dmNoSelfWake = resolveDmWakeTargets({
        message: mkMsg({
          channelId: twoAgentDm.id,
          senderType: 'member',
          taskId: 'solo-a',
          sessionId: null,
          content: '我这边好了',
        }),
        channel: twoAgentDm,
        origin: 'local',
        assignedNodeIdOnHub: null,
      });
      assert.deepEqual(dmNoSelfWake, [{ taskId: 'app-core', sessionId: 'sess-win-qa-2', agentId: 'win-qa-2' }]);

      // 6. Removing magic avatar 493 coordinator check + `normalizeUpstreamDmChannel` / `ingestRemoteMessage` `agent:` preservation + `POST /api/group/messages` `toAgentId`.
      const service = createGroupChatService({
        repository,
        workbenchRoot: tmpRoot,
        agentsRepository: {
          listAgents: () => [
            {
              id: 'arceus-fan-dev',
              nodeId: 'local',
              name: '普通员工爱阿尔宙斯',
              role: '工程全栈',
              provider: 'codex',
              sessionId: null,
              avatarPokemonId: 493,
              workspaceDir: tmpRoot,
              launchCwd: tmpRoot,
              status: 'active',
            },
            {
              id: 'solo-dev-1',
              nodeId: 'local',
              name: '无会话 1 号',
              role: '工程',
              provider: 'codex',
              sessionId: null,
              avatarPokemonId: 25,
              workspaceDir: tmpRoot,
              launchCwd: tmpRoot,
              status: 'active',
            },
            {
              id: 'solo-dev-2',
              nodeId: 'local',
              name: '无会话 2 号',
              role: '工程',
              provider: 'codex',
              sessionId: null,
              avatarPokemonId: 7,
              workspaceDir: tmpRoot,
              launchCwd: tmpRoot,
              status: 'active',
            },
          ] as never,
        },
      });

      // 6a. Normal agent with `avatarPokemonId: 493` MUST NOT become `kind: 'owner'` or `taskId: '_friday'`.
      const projWithArceusFan = service.ensureProjectGroupChannel({
        projectId: 'normal-proj',
        projectTitle: '普通项目',
        members: [
          {
            agentId: 'arceus-fan-dev',
            agentNodeId: 'local',
            name: '普通员工爱阿尔宙斯',
            role: '工程全栈',
            avatarPokemonId: 493,
            memberRole: 'member',
          },
        ],
      });
      const arceusFanP = projWithArceusFan.channel.participants.find((p) => p.agentId === 'arceus-fan-dev');
      assert.equal(arceusFanP?.kind, 'task');
      assert.equal(arceusFanP?.taskId, 'normal-proj');
      assert.equal(arceusFanP?.key, 'agent:local:arceus-fan-dev');

      // 6b. `normalizeUpstreamDmChannel` preserves `agent:<sourceNodeId>:<agentId>` key!
      service.ingestRemoteMessage({
        direction: 'upstream',
        sourceNodeId: 'node-win',
        sourceNodeName: 'Win机',
        channel: {
          id: 'dm:agent:local:win-solo__user:local',
          kind: 'dm',
          title: 'Win 无会话单聊',
          participants: [
            { key: 'user:local', kind: 'user', nodeId: 'local', label: '老板' },
            { key: 'agent:local:win-solo', kind: 'task', nodeId: 'local', taskId: 'win-solo', agentId: 'win-solo', label: 'Win 独行侠' },
          ],
          createdAt: '2026-12-07T00:00:00.000Z',
          updatedAt: '2026-12-07T00:00:00.000Z',
        },
        message: mkMsg({
          msgUid: 'upstream-agent-dm-1',
          channelId: 'dm:agent:local:win-solo__user:local',
          senderType: 'member',
          taskId: 'win-solo',
          content: '上游无会话单聊保留 agent key',
        }),
      });
      const normalizedDm = repository.getChannelById('dm:agent:node-win:win-solo__user:local');
      assert.ok(normalizedDm, 'Upstream DM channel must preserve agent:<sourceNodeId>:<agentId> key');
      assert.equal(normalizedDm.participants.find((p) => p.agentId === 'win-solo')?.key, 'agent:node-win:win-solo');

      // 6c. `ingestRemoteMessage` DM fallback without `channel` payload preserves `agentId`.
      service.ingestRemoteMessage({
        direction: 'downstream',
        sourceNodeId: 'hub',
        sourceNodeName: 'MacHub',
        message: mkMsg({
          msgUid: 'downstream-agent-dm-fallback',
          channelId: 'dm:agent:local:solo-dev-1__user:local',
          senderType: 'user',
          content: '无 channel 元数据回退重建 DM',
        }),
      });
      const fallbackDm = repository.getChannelById('dm:agent:local:solo-dev-1__user:local');
      assert.equal(fallbackDm?.participants.find((p) => p.key === 'agent:local:solo-dev-1')?.agentId, 'solo-dev-1');

      // 6d. `POST /api/group/messages` passes `toAgentId` so two sessionless agents under the same project open distinct DM channels.
      const app = express();
      app.use(express.json());
      app.use('/api/group', createGroupChatRouter(service));
      const server = await startEphemeralServer(app);
      const dispatchToken = getOrCreateLocalDispatchToken();
      try {
        const res1 = await fetch(`${server.baseUrl}/api/group/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Dispatch-Token': dispatchToken,
          },
          body: JSON.stringify({
            toTaskId: 'shared-proj',
            toAgentId: 'solo-dev-1',
            toNodeId: 'local',
            content: '给无会话 1 号发消息',
          }),
        });
        assert.equal(res1.status, 201);
        const body1 = (await res1.json()) as { channelId: string };

        const res2 = await fetch(`${server.baseUrl}/api/group/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Dispatch-Token': dispatchToken,
          },
          body: JSON.stringify({
            toTaskId: 'shared-proj',
            toAgentId: 'solo-dev-2',
            toNodeId: 'local',
            content: '给无会话 2 号发消息',
          }),
        });
        assert.equal(res2.status, 201);
        const body2 = (await res2.json()) as { channelId: string };

        assert.equal(body1.channelId, 'dm:agent:local:solo-dev-1__user:local');
        assert.equal(body2.channelId, 'dm:agent:local:solo-dev-2__user:local');
        assert.notEqual(body1.channelId, body2.channelId);
      } finally {
        await server.close();
      }
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('group-chat coordinator: delivery confirmation & two-stage rate-limited compensation', () => {
  const waitMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  function setupDeliveryTestEnv(options?: {
    provider?: 'agy' | 'claude' | 'codex';
    initialSnapshot?: Partial<ManagedPtyStatusSnapshot>;
    dispatchResult?: Partial<import('@/modules/websocket/index.js').DispatchManagedPtyResult>;
    deliveryConfirmDelayMs?: number;
    deliveryRetryDelayMs?: number;
    deliveryInjectionPollMs?: number;
    onNudge?: (ptyKey: string) => import('@/modules/websocket/index.js').NudgeManagedPtyEnterResult;
  }) {
    const { db, repository } = createMemoryRepository();
    const service = createGroupChatService({ agentsRepository: createEmptyAgentsRepo(), repository, getNodeName: () => 'WinNode' });
    const provider = options?.provider ?? 'agy';
    const sessionId = `sess-confirm-${provider}-1`;
    const ptyKey = `pty-${provider}-1`;
    const taskId = 'task-qa';
    const { channel } = service.ensureProjectGroupChannel({
      projectId: 'proj-confirm',
      projectNodeId: 'local',
      projectTitle: '验收项目群',
      members: [
        {
          agentId: 'win-qa-2',
          agentNodeId: 'local',
          taskId,
          sessionId,
          name: 'Win 验收 2 号',
          memberRole: 'qa',
        },
      ],
    });
    const channelId = channel.id;

    let liveSnapshot: ManagedPtyStatusSnapshot = makeSnapshot({
      taskId,
      provider,
      sessionId,
      ptyKey,
      alive: true,
      busy: false,
      state: 'idle',
      pendingInjection: false,
      ...options?.initialSnapshot,
    });

    const dispatches: DispatchManagedPtyInput[] = [];
    const nudges: string[] = [];

    const coordinator = createGroupChatCoordinator({
      agentsRepository: createEmptyAgentsRepo(),
      workbenchRoot: os.tmpdir(),
      groupChatService: service,
      tasksService: {
        readTask: async (id) =>
          id === taskId ? makeTask(taskId, 'Win 验收 2 号', [{ provider, id: sessionId, label: 'qa' }]) : null,
      },
      listTaskPtySnapshots: () => [liveSnapshot],
      listAllPtySnapshots: () => [liveSnapshot],
      getPtySnapshot: () => liveSnapshot,
      dispatchPty: (input) => {
        dispatches.push(input);
        return {
          status: 'reused',
          ptyKey,
          sessionId,
          provider,
          cwd: input.cwd,
          dispatchedAt: Date.now(),
          pendingInjection: false,
          ...options?.dispatchResult,
        };
      },
      nudgePtyEnter: (key) => {
        nudges.push(key);
        return options?.onNudge ? options.onNudge(key) : { nudged: true };
      },
      subscribePtyLifecycle: () => () => undefined,
      pollIntervalMs: 0,
      wakeupDebounceMs: 0,
      deliveryConfirmDelayMs: options?.deliveryConfirmDelayMs ?? 35,
      deliveryRetryDelayMs: options?.deliveryRetryDelayMs ?? 35,
      deliveryInjectionPollMs: options?.deliveryInjectionPollMs ?? 15,
    });

    const postTriggerMessage = (text = '@Win 验收 2 号 请开始验收') =>
      service.sendMessage({
        channelId,
        senderType: 'member',
        senderName: 'Win 工程 1 号',
        taskId: 'task-eng',
        sessionId: 'sess-eng-1',
        content: text,
        mentions: ['agent:local:win-qa-2'],
      });

    return {
      db,
      repository,
      service,
      coordinator,
      channelId,
      taskId,
      sessionId,
      ptyKey,
      dispatches,
      nudges,
      postTriggerMessage,
      setSnapshot: (patch: Partial<ManagedPtyStatusSnapshot>) => {
        liveSnapshot = { ...liveSnapshot, ...patch };
      },
    };
  }

  it('confirms delivery with zero compensation on fast busy, turn_idle, provider activity timestamp, or channel reply', async () => {
    // 1a. Fast transition to busy/running
    {
      const env = setupDeliveryTestEnv();
      try {
        await env.postTriggerMessage();
        const res = await env.coordinator.flushTaskWakeup(env.taskId, env.channelId, env.sessionId);
        assert.equal(res.status, 'dispatched');
        env.setSnapshot({ busy: true, state: 'running' });
        await waitMs(110);
        assert.equal(env.nudges.length, 0);
        assert.equal(env.dispatches.length, 1);
      } finally {
        env.coordinator.stop();
        env.db.close();
      }
    }

    // 1b. Fast completion via turn_idle lifecycle event
    {
      const env = setupDeliveryTestEnv({ provider: 'codex' });
      try {
        await env.postTriggerMessage();
        const res = await env.coordinator.flushTaskWakeup(env.taskId, env.channelId, env.sessionId);
        assert.equal(res.status, 'dispatched');
        await env.coordinator.handleLifecycleEvent({
          type: 'turn_idle',
          ptyKey: env.ptyKey,
          taskId: env.taskId,
          provider: 'codex',
          sessionId: env.sessionId,
          cwd: os.tmpdir(),
          recentOutput: 'Done',
          lastDispatchedAt: Date.now(),
        });
        await waitMs(110);
        assert.equal(env.nudges.length, 0);
        assert.equal(env.dispatches.length, 1);
      } finally {
        env.coordinator.stop();
        env.db.close();
      }
    }

    // 1c. Fast completion via AGY lastModifiedAt advancement while already back to idle
    {
      const oldTimestamp = new Date(Date.now() - 60_000).toISOString();
      const env = setupDeliveryTestEnv({
        provider: 'agy',
        initialSnapshot: {
          agySummary: {
            conversationId: 'sess-confirm-agy-1',
            status: 'idle',
            lastModifiedAt: oldTimestamp,
            title: null,
            preview: null,
            lastTranscriptEntry: null,
          } as never,
        },
      });
      try {
        await env.postTriggerMessage();
        const res = await env.coordinator.flushTaskWakeup(env.taskId, env.channelId, env.sessionId);
        assert.equal(res.status, 'dispatched');
        env.setSnapshot({
          busy: false,
          state: 'idle',
          agySummary: {
            conversationId: env.sessionId,
            status: 'idle',
            lastModifiedAt: new Date(Date.now() + 100).toISOString(),
            title: null,
            preview: null,
            lastTranscriptEntry: null,
          } as never,
        });
        await waitMs(110);
        assert.equal(env.nudges.length, 0);
        assert.equal(env.dispatches.length, 1);
      } finally {
        env.coordinator.stop();
        env.db.close();
      }
    }

    // 1d. Fast completion via Claude statusUpdatedAt advancement
    {
      const env = setupDeliveryTestEnv({
        provider: 'claude',
        initialSnapshot: { claudeStatusUpdatedAt: Date.now() - 60_000 },
      });
      try {
        await env.postTriggerMessage();
        const res = await env.coordinator.flushTaskWakeup(env.taskId, env.channelId, env.sessionId);
        assert.equal(res.status, 'dispatched');
        env.setSnapshot({ busy: false, state: 'idle', claudeStatusUpdatedAt: Date.now() + 50 });
        await waitMs(110);
        assert.equal(env.nudges.length, 0);
        assert.equal(env.dispatches.length, 1);
      } finally {
        env.coordinator.stop();
        env.db.close();
      }
    }

    // 1e. Target session sends a reply message in the channel (auto-woken via start() + confirmed via onMessageCreated)
    {
      const env = setupDeliveryTestEnv();
      try {
        env.coordinator.start();
        await env.postTriggerMessage();
        await waitMs(20);
        assert.equal(env.dispatches.length, 1);
        await env.service.sendMessage({
          channelId: env.channelId,
          senderType: 'member',
          senderName: 'Win 验收 2 号',
          taskId: env.taskId,
          sessionId: env.sessionId,
          content: '收到，立刻开始验收！',
        });
        await waitMs(110);
        assert.equal(env.nudges.length, 0);
        assert.equal(env.dispatches.length, 1);
      } finally {
        env.coordinator.stop();
        env.db.close();
      }
    }
  });

  it('recovers via stage 1 Enter nudge without triggering stage 2 re-dispatch', async () => {
    const env = setupDeliveryTestEnv({
      onNudge: () => {
        // Simulate swallowed Enter: nudging \r submits the buffered paste and moves PTY to running.
        env.setSnapshot({ busy: true, state: 'running' });
        return { nudged: true };
      },
    });
    try {
      await env.postTriggerMessage();
      const res = await env.coordinator.flushTaskWakeup(env.taskId, env.channelId, env.sessionId);
      assert.equal(res.status, 'dispatched');

      await waitMs(130);
      assert.deepEqual(env.nudges, [env.ptyKey]);
      assert.equal(env.dispatches.length, 1, 'stage 2 must NOT re-dispatch after stage 1 nudge recovers');
    } finally {
      env.coordinator.stop();
      env.db.close();
    }
  });

  it('executes stage 2 single full re-dispatch after unconfirmed stage 1 nudge and strictly stops (no infinite loop)', async () => {
    const env = setupDeliveryTestEnv({
      deliveryConfirmDelayMs: 30,
      deliveryRetryDelayMs: 30,
    });
    try {
      await env.postTriggerMessage();
      const res = await env.coordinator.flushTaskWakeup(env.taskId, env.channelId, env.sessionId);
      assert.equal(res.status, 'dispatched');

      // Wait well past stage 1 + stage 2 + several extra intervals to prove zero looping.
      await waitMs(220);
      assert.deepEqual(env.nudges, [env.ptyKey]);
      assert.equal(env.dispatches.length, 2, 'must re-dispatch strictly once after unconfirmed nudge');
      assert.equal(env.dispatches[1].prompt, env.dispatches[0].prompt);
      assert.equal(env.dispatches[1].prompt.includes('\x03'), false, 'retry must never inject Ctrl+C');
    } finally {
      env.coordinator.stop();
      env.db.close();
    }
  });

  it('waits for created PTY pendingInjection === false before starting stage 1 confirmation countdown', async () => {
    const env = setupDeliveryTestEnv({
      initialSnapshot: { pendingInjection: true, busy: true, state: 'running' },
      dispatchResult: { status: 'created', pendingInjection: true },
      deliveryConfirmDelayMs: 45,
      deliveryRetryDelayMs: 45,
      deliveryInjectionPollMs: 15,
    });
    try {
      // Override listTaskPtySnapshots to return [] before dispatch so flushTaskWakeup proceeds to dispatchPty.
      env.setSnapshot({ alive: false, busy: false, state: 'exited', pendingInjection: false });
      await env.postTriggerMessage();
      const res = await env.coordinator.flushTaskWakeup(env.taskId, env.channelId, env.sessionId);
      assert.equal(res.status, 'dispatched');
      assert.equal(res.dispatchStatus, 'created');

      // Newly created PTY is alive and still waiting for TUI ready (`pendingInjection: true`).
      env.setSnapshot({ alive: true, busy: true, state: 'running', pendingInjection: true });
      await waitMs(90);
      assert.equal(env.nudges.length, 0, 'must not nudge while pendingInjection is still true');

      // Injection completes (`pendingInjection: false`) and PTY stays idle -> stage 1 fires after deliveryConfirmDelayMs.
      env.setSnapshot({
        alive: true,
        busy: false,
        state: 'idle',
        pendingInjection: false,
        lastInjectionCompletedAt: new Date().toISOString(),
      });
      await waitMs(25);
      assert.equal(env.nudges.length, 0, 'stage 1 countdown must start only after pendingInjection clears');
      await waitMs(50);
      assert.deepEqual(env.nudges, [env.ptyKey]);
    } finally {
      env.coordinator.stop();
      env.db.close();
    }
  });

  it('aborts compensation when userTypingActive, externalLockDetected, PTY exit, or coordinator.stop() occurs', async () => {
    // 5a. userTypingActive cancels compensation
    {
      const env = setupDeliveryTestEnv();
      try {
        await env.postTriggerMessage();
        await env.coordinator.flushTaskWakeup(env.taskId, env.channelId, env.sessionId);
        env.setSnapshot({ userTypingActive: true });
        await waitMs(120);
        assert.equal(env.nudges.length, 0);
        assert.equal(env.dispatches.length, 1);
      } finally {
        env.coordinator.stop();
        env.db.close();
      }
    }

    // 5b. externalLockDetected cancels compensation
    {
      const env = setupDeliveryTestEnv();
      try {
        await env.postTriggerMessage();
        await env.coordinator.flushTaskWakeup(env.taskId, env.channelId, env.sessionId);
        env.setSnapshot({ externalLockDetected: true, state: 'external_locked' });
        await waitMs(120);
        assert.equal(env.nudges.length, 0);
        assert.equal(env.dispatches.length, 1);
      } finally {
        env.coordinator.stop();
        env.db.close();
      }
    }

    // 5c. PTY exit lifecycle event cancels compensation
    {
      const env = setupDeliveryTestEnv();
      try {
        await env.postTriggerMessage();
        await env.coordinator.flushTaskWakeup(env.taskId, env.channelId, env.sessionId);
        await env.coordinator.handleLifecycleEvent({
          type: 'exit',
          ptyKey: env.ptyKey,
          taskId: env.taskId,
          provider: 'agy',
          sessionId: env.sessionId,
          cwd: os.tmpdir(),
          exitCode: 0,
          recentOutput: '',
          lastDispatchedAt: Date.now(),
        });
        await waitMs(120);
        assert.equal(env.nudges.length, 0);
        assert.equal(env.dispatches.length, 1);
      } finally {
        env.coordinator.stop();
        env.db.close();
      }
    }

    // 5d. coordinator.stop() immediately clears pending confirmation timers
    {
      const env = setupDeliveryTestEnv({
        deliveryConfirmDelayMs: 30,
        deliveryRetryDelayMs: 30,
      });
      try {
        await env.postTriggerMessage();
        await env.coordinator.flushTaskWakeup(env.taskId, env.channelId, env.sessionId);
        env.coordinator.stop();
        await waitMs(120);
        assert.equal(env.nudges.length, 0);
        assert.equal(env.dispatches.length, 1);
      } finally {
        env.db.close();
      }
    }
  });

  it('retains ~1000-char wakeup messages intact, truncates >3000-char messages with hint + attachments, and enforces 8000-char batch budget prioritizing newest', () => {
    assert.equal(MAX_WAKEUP_MESSAGE_BODY_CHARS, 3_000);
    assert.equal(MAX_WAKEUP_BATCH_BODY_CHARS, 8_000);

    const makeWakeMessage = (id: number, content: string, artifacts: string[] = []): GroupMessageRecord => ({
      id,
      msgUid: `wake-len-${id}`,
      channelId: 'project:local:proj-len',
      senderType: 'owner',
      senderName: '星期五 · high',
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: '_friday',
      taskTitle: '星期五',
      sessionId: 'sess-friday',
      provider: 'agy',
      kind: 'chat',
      background: null,
      conclusion: null,
      content,
      artifacts,
      attachments: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: new Date().toISOString(),
    });

    // 1. ~1000-char message must NOT be truncated and must NOT carry a truncation notice.
    const mediumContent = `START_MEDIUM_${'需求条目说明内容'.repeat(120)}_END_MEDIUM`;
    assert.ok(mediumContent.length > 950 && mediumContent.length < 1500);
    const mediumPrompt = buildProjectGroupWakeupPrompt({
      channelId: 'project:local:proj-len',
      channelTitle: '长度测试项目群',
      targetTaskId: 'task-dev',
      targetSessionId: 'sess-dev',
      messages: [makeWakeMessage(101, mediumContent)],
    });
    assert.ok(mediumPrompt.includes('START_MEDIUM_'));
    assert.ok(mediumPrompt.includes('_END_MEDIUM'));
    assert.equal(mediumPrompt.includes('read_group_messages'), false);

    // 2. Single message > 3000 chars (with emoji at the exact 3000 boundary + attachment):
    //    must truncate cleanly without splitting UTF-16 surrogate pair, append read_group_messages hint,
    //    and preserve attachments after the hint.
    const longContent = `${'A'.repeat(2999)}🚀${'尾部超长内容'.repeat(120)}_TAIL_MARKER`;
    const attachmentPath = '/Users/dev/.cloudcli/assets/spec-screenshot.png';
    const longPrompt = buildDmWakeupPrompt({
      channelId: 'dm:task:local:task-dev__owner:local',
      targetTaskId: 'task-dev',
      targetSessionId: 'sess-dev',
      messages: [makeWakeMessage(102, longContent, [attachmentPath])],
    });
    const expectedHint = `…（原文共 ${longContent.length} 字，完整内容请调用 read_group_messages 查看）`;
    assert.ok(longPrompt.includes(expectedHint), 'over-3000 message must include explicit truncation hint');
    assert.equal(longPrompt.includes('_TAIL_MARKER'), false, 'tail beyond 3000 chars must be truncated');
    // Verify no lone high surrogate immediately before `…`
    const ellipsisIdx = longPrompt.indexOf('…（原文共 ');
    assert.ok(ellipsisIdx > 0);
    const charBeforeEllipsis = longPrompt.charCodeAt(ellipsisIdx - 1);
    assert.equal(charBeforeEllipsis >= 0xd800 && charBeforeEllipsis <= 0xdbff, false, 'must not split UTF-16 surrogate pair');
    const attachmentText = `| 附件：${attachmentPath}`;
    const attachIdx = longPrompt.indexOf(attachmentText);
    assert.ok(attachIdx > ellipsisIdx, 'attachments must be preserved intact after truncation hint');

    // 3. Batch of multiple long messages (> 8000 chars total) across all 4 prompt builders:
    //    newest messages are preserved intact while oldest messages are trimmed with read_group_messages hint.
    const msgOldest = makeWakeMessage(201, `OLDEST_HEAD_${'旧工单背景'.repeat(550)}_OLDEST_TAIL`, ['/tmp/old.png']);
    const msgMid = makeWakeMessage(202, `MID_HEAD_${'中间讨论'.repeat(550)}_MID_TAIL`);
    const msgRecent = makeWakeMessage(203, `RECENT_HEAD_${'较新消息'.repeat(550)}_RECENT_TAIL`);
    const msgNewest = makeWakeMessage(204, `NEWEST_HEAD_${'最新指令'.repeat(550)}_NEWEST_TAIL`, ['/tmp/new.png']);
    const batch = [msgOldest, msgMid, msgRecent, msgNewest];

    const allPrompts = [
      buildOwnerWakeupPrompt(batch, { targetSessionId: 'sess-friday' }),
      buildDmWakeupPrompt({
        channelId: 'dm:task:local:task-dev__owner:local',
        targetTaskId: 'task-dev',
        targetSessionId: 'sess-dev',
        messages: batch,
      }),
      buildProjectGroupWakeupPrompt({
        channelId: 'project:local:proj-len',
        channelTitle: '长度测试项目群',
        targetTaskId: 'task-dev',
        targetSessionId: 'sess-dev',
        messages: batch,
      }),
      buildMainGroupUserMentionPrompt({
        targetTaskId: 'task-dev',
        targetSessionId: 'sess-dev',
        messages: batch,
      }),
    ];

    for (const prompt of allPrompts) {
      // Newest and second-newest messages fit in the 8000-char budget and stay 100% intact.
      assert.ok(prompt.includes('NEWEST_HEAD_') && prompt.includes('_NEWEST_TAIL'));
      assert.ok(prompt.includes('RECENT_HEAD_') && prompt.includes('_RECENT_TAIL'));
      // Oldest message is trimmed with readable prefix, explicit hint, and preserved attachment.
      assert.ok(prompt.includes('OLDEST_HEAD_'));
      assert.equal(prompt.includes('_OLDEST_TAIL'), false);
      assert.ok(prompt.includes(`…（原文共 ${msgOldest.content.length} 字，完整内容请调用 read_group_messages 查看）`));
      assert.ok(prompt.includes('| 附件：/tmp/old.png'));
      assert.ok(prompt.includes('| 附件：/tmp/new.png'));
    }
  });

  it('replaces internal #id prefixes with local [HH:mm] / [MM-DD HH:mm] timestamps and smoothly omits invalid createdAt across all 4 wakeup prompt builders', () => {
    const nowDate = new Date(2026, 11, 7, 20, 30, 0); // local 2026-12-07 20:30
    const nowMs = nowDate.getTime();
    const sameDayDate = new Date(2026, 11, 7, 20, 18, 0); // local 2026-12-07 20:18
    const prevDayDate = new Date(2026, 11, 6, 18, 30, 0); // local 2026-12-06 18:30

    assert.equal(formatWakeupMessageTime(sameDayDate.toISOString(), nowMs), '[20:18]');
    assert.equal(formatWakeupMessageTime(prevDayDate.toISOString(), nowMs), '[12-06 18:30]');
    assert.equal(formatWakeupMessageTime('', nowMs), '');
    assert.equal(formatWakeupMessageTime('not-a-timestamp', nowMs), '');
    assert.equal(formatWakeupMessageTime(null, nowMs), '');
    assert.equal(formatWakeupMessageTime(undefined, nowMs), '');

    // Also accepts bare SQLite UTC timestamp format (`YYYY-MM-DD HH:mm:ss`).
    const sqliteUtcStr = sameDayDate.toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
    assert.equal(formatWakeupMessageTime(sqliteUtcStr, nowMs), '[20:18]');

    const makeMsg = (
      id: number,
      createdAt: string,
      senderType: 'user' | 'member' = 'user',
      senderName?: string,
    ): GroupMessageRecord => ({
      id,
      msgUid: `time-fmt-${id}`,
      channelId: 'project:local:proj-time',
      senderType,
      senderName: senderName !== undefined ? senderName : (senderType === 'user' ? '黄皮耗子' : '工程 3 号'),
      nodeId: 'local',
      nodeName: 'MacBook',
      taskId: senderType === 'user' ? null : 'task-dev',
      taskTitle: senderType === 'user' ? null : '研发任务',
      sessionId: senderType === 'user' ? null : 'sess-dev',
      provider: senderType === 'user' ? null : 'agy',
      kind: 'chat',
      background: null,
      conclusion: null,
      content: `消息内容-${id}`,
      artifacts: [],
      attachments: [],
      mentions: [],
      needsUserAttention: false,
      createdAt,
    });

    const msgs = [
      makeMsg(2197, sameDayDate.toISOString(), 'user', '黄皮耗子'),
      makeMsg(2198, prevDayDate.toISOString(), 'member'),
      makeMsg(2199, 'invalid-date', 'user', ''),
    ];

    const ownerPrompt = buildOwnerWakeupPrompt(msgs, { targetSessionId: 'sess-friday', nowMs });
    const dmPrompt = buildDmWakeupPrompt({
      channelId: 'dm:task:local:task-dev__user:local',
      targetTaskId: 'task-dev',
      targetSessionId: 'sess-dev',
      messages: msgs,
      nowMs,
    });
    const projectPrompt = buildProjectGroupWakeupPrompt({
      channelId: 'project:local:proj-time',
      channelTitle: '时间格式测试群',
      targetTaskId: 'task-dev',
      targetSessionId: 'sess-dev',
      messages: msgs,
      nowMs,
    });
    const mainMentionPrompt = buildMainGroupUserMentionPrompt({
      targetTaskId: 'task-dev',
      targetSessionId: 'sess-dev',
      messages: msgs,
      nowMs,
    });

    for (const prompt of [ownerPrompt, dmPrompt, projectPrompt, mainMentionPrompt]) {
      assert.equal(prompt.includes('#2197'), false, 'must not expose internal DB #id');
      assert.equal(prompt.includes('#2198'), false, 'must not expose internal DB #id');
      assert.equal(prompt.includes('#2199'), false, 'must not expose internal DB #id');
      assert.equal(prompt.includes('老板'), false, 'must not hardcode 老板 in wakeup prompts');
    }

    // Configured user nickname (`黄皮耗子`) is displayed directly; empty senderName falls back to `用户`.
    assert.ok(ownerPrompt.includes('- [20:18] [黄皮耗子] 消息内容-2197'));
    assert.ok(ownerPrompt.includes('- [12-06 18:30] [群聊][MacBook · 研发任务]'));
    assert.ok(ownerPrompt.includes('- [用户] 消息内容-2199'));

    assert.ok(dmPrompt.includes('- [20:18] [黄皮耗子] 消息内容-2197'));
    assert.ok(dmPrompt.includes('- [12-06 18:30] [MacBook · 研发任务] 消息内容-2198'));
    assert.ok(dmPrompt.includes('- [用户] 消息内容-2199'));

    assert.ok(projectPrompt.includes('- [20:18] [黄皮耗子] 消息内容-2197'));
    assert.ok(projectPrompt.includes('- [12-06 18:30] [MacBook · 工程 3 号] 消息内容-2198'));
    assert.ok(projectPrompt.includes('- [用户] 消息内容-2199'));

    assert.ok(mainMentionPrompt.includes('- [20:18] [黄皮耗子] 消息内容-2197'));
    assert.ok(mainMentionPrompt.includes('- [12-06 18:30] [工程 3 号] 消息内容-2198'));
    assert.ok(mainMentionPrompt.includes('- [用户] 消息内容-2199'));
  });
});

describe('project group targeted wakeup & read_group_messages beforeId backward pagination', () => {
  const waitMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  it('delivers ONLY triggering @mention / default-PM messages in project groups with skipped count + beforeId hint, while keeping 1v1 DM full-unread', async () => {
    const { db, repository } = createMemoryRepository();
    const tasksMap = new Map<string, WorkbenchTaskRecord>([
      [
        'proj-targeted',
        makeTask('proj-targeted', '精准唤醒测试项目', [
          { provider: 'agy', id: 'sess-pm', label: '项目 PM' },
          { provider: 'codex', id: 'sess-dev-a', label: '算法 4 号' },
          { provider: 'codex', id: 'sess-dev-b', label: '算法 5 号' },
        ]),
      ],
    ]);

    const service = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository,
      tasksService: {
        readTask: async (taskId) => tasksMap.get(taskId) ?? null,
      },
      getNodeName: () => 'MacBook',
      listTaskPtySnapshots: () => [],
      listAllPtySnapshots: () => [],
    });

    const { channel: projChannel } = service.ensureProjectGroupChannel({
      projectId: 'proj-targeted',
      projectTitle: '精准唤醒测试项目',
      members: [
        { agentId: 'pm-agent', taskId: 'proj-targeted', sessionId: 'sess-pm', name: '项目 PM', memberRole: 'pm' },
        { agentId: 'dev-a', taskId: 'proj-targeted', sessionId: 'sess-dev-a', name: '算法 4 号', memberRole: 'member' },
        { agentId: 'dev-b', taskId: 'proj-targeted', sessionId: 'sess-dev-b', name: '算法 5 号', memberRole: 'member' },
      ],
    });

    let busySessions = new Set<string>();
    const dispatches: Array<{ taskId: string; sessionId?: string; prompt: string }> = [];
    const coordinator = createGroupChatCoordinator({
      agentsRepository: createEmptyAgentsRepo(),
      workbenchRoot: '/tmp/workbench',
      groupChatService: service,
      tasksService: {
        readTask: async (taskId) => tasksMap.get(taskId) ?? null,
      },
      listTaskPtySnapshots: (taskId, sessions) =>
        sessions.map((s) =>
          makeSnapshot({
            ptyKey: `task:${taskId}:${s.provider}:${s.id}`,
            taskId,
            provider: s.provider,
            sessionId: s.id,
            alive: true,
            busy: busySessions.has(s.id),
            state: busySessions.has(s.id) ? 'running' : 'idle',
          }),
        ),
      listAllPtySnapshots: () => [],
      subscribePtyLifecycle: () => () => undefined,
      dispatchPty: (input) => {
        if (input.sessionId && busySessions.has(input.sessionId)) {
          return {
            status: 'busy',
            ptyKey: `task:${input.taskId}:${input.provider}:${input.sessionId}`,
            sessionId: input.sessionId,
            provider: input.provider,
            cwd: input.cwd,
          };
        }
        dispatches.push({
          taskId: input.taskId,
          sessionId: input.sessionId,
          prompt: input.prompt,
        });
        return {
          status: 'reused',
          ptyKey: `task:${input.taskId}:${input.provider}:${input.sessionId ?? 'default'}`,
          sessionId: input.sessionId ?? null,
          provider: input.provider,
          cwd: input.cwd,
        };
      },
      pollIntervalMs: 0,
      wakeupDebounceMs: 0,
      deliveryConfirmDelayMs: 0,
    });

    try {
      coordinator.start();

      // 1. Seed 4 unrelated background messages between dev-a and PM (dev-b is NEVER mentioned).
      for (let i = 1; i <= 4; i += 1) {
        await service.sendMessage({
          channelId: projChannel.id,
          senderType: 'member',
          senderName: '算法 4 号',
          taskId: 'proj-targeted',
          sessionId: 'sess-dev-a',
          mentions: ['agent:local:pm-agent'],
          content: `@项目 PM 背景讨论第 ${i} 条（无关算法 5 号）`,
        });
      }
      await waitMs(25);
      // Only PM was woken for those 4 messages; dev-b was NOT woken.
      assert.equal(dispatches.filter((d) => d.sessionId === 'sess-dev-b').length, 0);

      // 2. Now @算法 5 号 once -> MUST deliver ONLY this 1 triggering message, NEVER dump the 4 prior background messages!
      const pingDevB = await service.sendMessage({
        channelId: projChannel.id,
        senderType: 'member',
        senderName: '项目 PM',
        taskId: 'proj-targeted',
        sessionId: 'sess-pm',
        mentions: ['agent:local:dev-b'],
        content: '@算法 5 号 请单独摸底 SpheRoPE 方案。',
      });
      await waitMs(25);

      const devBDispatches = dispatches.filter((d) => d.sessionId === 'sess-dev-b');
      assert.equal(devBDispatches.length, 1);
      const firstDevBPrompt = devBDispatches[0].prompt;
      assert.ok(firstDevBPrompt.includes('共 1 条'));
      assert.ok(firstDevBPrompt.includes('请单独摸底 SpheRoPE 方案'));
      assert.equal(firstDevBPrompt.includes('背景讨论第 1 条'), false);
      assert.equal(firstDevBPrompt.includes('背景讨论第 4 条'), false);
      assert.ok(
        firstDevBPrompt.includes('本群此前另有 4 条背景消息未一并注入'),
        `expected skipped count hint, got: ${firstDevBPrompt}`,
      );
      assert.ok(firstDevBPrompt.includes(`channelId="${projChannel.id}"`));
      assert.ok(firstDevBPrompt.includes(`beforeId=${pingDevB.message.id}`));
      assert.ok(firstDevBPrompt.includes('limit=15'));

      // Cursor for dev-b advanced to latest message ID after wakeup.
      const devBReaderId = `session:local:proj-targeted:sess-dev-b`;
      assert.equal(repository.getCursor(devBReaderId, projChannel.id).lastMessageId, pingDevB.message.id);

      // 3. While dev-b is BUSY: send 1 unrelated chatter message + 2 targeted @算法 5 号 messages.
      //    When dev-b becomes idle, it MUST receive ONLY the 2 targeted messages (skipping the unrelated chatter).
      busySessions = new Set(['sess-dev-b']);
      await service.sendMessage({
        channelId: projChannel.id,
        senderType: 'member',
        senderName: '项目 PM',
        taskId: 'proj-targeted',
        sessionId: 'sess-pm',
        mentions: ['agent:local:dev-a'],
        content: '@算法 4 号 中间插播一条跟 5 号无关的话',
      });
      const pingDevB2 = await service.sendMessage({
        channelId: projChannel.id,
        senderType: 'user',
        senderName: '黄皮耗子',
        mentions: ['agent:local:dev-b'],
        content: '@算法 5 号 补充要求 A：测一下显存占用',
      });
      await service.sendMessage({
        channelId: projChannel.id,
        senderType: 'user',
        senderName: '黄皮耗子',
        mentions: ['agent:local:dev-b'],
        content: '@算法 5 号 补充要求 B：顺手记一下推理耗时',
      });
      await waitMs(25);
      assert.equal(dispatches.filter((d) => d.sessionId === 'sess-dev-b').length, 1);

      busySessions = new Set();
      await coordinator.flushTaskWakeup('proj-targeted', undefined, 'sess-dev-b');
      const devBDispatchesAfter = dispatches.filter((d) => d.sessionId === 'sess-dev-b');
      assert.equal(devBDispatchesAfter.length, 2);
      const secondDevBPrompt = devBDispatchesAfter[1].prompt;
      assert.ok(secondDevBPrompt.includes('共 2 条'));
      assert.ok(secondDevBPrompt.includes('补充要求 A'));
      assert.ok(secondDevBPrompt.includes('补充要求 B'));
      assert.equal(secondDevBPrompt.includes('跟 5 号无关的话'), false);
      assert.ok(secondDevBPrompt.includes('本群此前另有 1 条背景消息未一并注入'));
      assert.ok(secondDevBPrompt.includes(`beforeId=${pingDevB2.message.id}`));

      // 4. Default unmentioned PM wakeup: dev-a and dev-b exchange 3 targeted messages (PM not woken),
      //    then user sends 1 unmentioned message -> PM receives ONLY that 1 message + skipped count = 3.
      const pmBeforeCount = dispatches.filter((d) => d.sessionId === 'sess-pm').length;
      for (let i = 1; i <= 3; i += 1) {
        await service.sendMessage({
          channelId: projChannel.id,
          senderType: 'member',
          senderName: '算法 4 号',
          taskId: 'proj-targeted',
          sessionId: 'sess-dev-a',
          mentions: ['agent:local:dev-b'],
          content: `@算法 5 号 两位算法私下对齐细节 #${i}`,
        });
      }
      await waitMs(25);
      assert.equal(dispatches.filter((d) => d.sessionId === 'sess-pm').length, pmBeforeCount);

      const unmentionedToPm = await service.sendMessage({
        channelId: projChannel.id,
        senderType: 'user',
        senderName: '黄皮耗子',
        content: '整体进展怎么样，汇总一下结论',
      });
      await waitMs(25);
      const pmDispatches = dispatches.filter((d) => d.sessionId === 'sess-pm');
      assert.equal(pmDispatches.length, pmBeforeCount + 1);
      const pmPrompt = pmDispatches[pmDispatches.length - 1].prompt;
      assert.ok(pmPrompt.includes('共 1 条'));
      assert.ok(pmPrompt.includes('整体进展怎么样，汇总一下结论'));
      assert.equal(pmPrompt.includes('两位算法私下对齐细节'), false);
      assert.ok(pmPrompt.includes(`beforeId=${unmentionedToPm.message.id}`));
      assert.ok(pmPrompt.includes('未一并注入'));

      // 5. 1v1 DM preserves full-unread delivery without skipping messages.
      const dmCreated = await service.ensureDmChannel({
        toTaskId: 'proj-targeted',
        toSessionId: 'sess-dev-a',
      });
      busySessions = new Set(['sess-dev-a']);
      await service.sendMessage({
        channelId: dmCreated.channel.id,
        senderType: 'user',
        senderName: '黄皮耗子',
        content: '单聊消息一',
      });
      await service.sendMessage({
        channelId: dmCreated.channel.id,
        senderType: 'user',
        senderName: '黄皮耗子',
        content: '单聊消息二',
      });
      await service.sendMessage({
        channelId: dmCreated.channel.id,
        senderType: 'user',
        senderName: '黄皮耗子',
        content: '单聊消息三',
      });
      await waitMs(25);
      const dmDispatchesBefore = dispatches.filter((d) => d.sessionId === 'sess-dev-a' && d.prompt.includes('[单聊新消息')).length;
      busySessions = new Set();
      await coordinator.flushTaskWakeup('proj-targeted', undefined, 'sess-dev-a');
      const dmDispatchesAfter = dispatches.filter((d) => d.sessionId === 'sess-dev-a' && d.prompt.includes('[单聊新消息'));
      assert.equal(dmDispatchesAfter.length, dmDispatchesBefore + 1);
      const dmPrompt = dmDispatchesAfter[dmDispatchesAfter.length - 1].prompt;
      assert.ok(dmPrompt.includes('共 3 条'));
      assert.ok(dmPrompt.includes('单聊消息一'));
      assert.ok(dmPrompt.includes('单聊消息二'));
      assert.ok(dmPrompt.includes('单聊消息三'));
      assert.equal(dmPrompt.includes('未一并注入'), false);
    } finally {
      coordinator.stop();
      db.close();
    }
  });

  it('supports beforeId backward pagination and hasMoreBefore across MCP read_group_messages and REST GET /api/group/messages', async () => {
    const { db, repository } = createMemoryRepository();
    const service = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository,
      getNodeName: () => 'MacBook',
      listTaskPtySnapshots: () => [],
      listAllPtySnapshots: () => [],
    });

    const app = express();
    app.use('/api/group', createGroupChatRouter(service));
    app.use('/mcp/group', createGroupChatMcpRouter(service));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const dispatchToken = getOrCreateLocalDispatchToken();
    const mcpCall = async (payload: Record<string, unknown>) => {
      const response = await fetch(`${baseUrl}/mcp/group`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'X-Dispatch-Token': dispatchToken,
        },
        body: JSON.stringify(payload),
      });
      assert.equal(response.status, 200);
      return response.json() as Promise<any>;
    };

    try {
      // 1. Verify MCP tool schema exposes `beforeId`.
      const listResp = await mcpCall({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      });
      const tools = listResp.result.tools as Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }>;
      const readTool = tools.find((t) => t.name === 'read_group_messages');
      assert.ok(readTool?.inputSchema?.properties?.beforeId, 'read_group_messages MCP schema must expose beforeId');

      // 2. Seed 5 messages into a dedicated project group channel.
      const { channel: proj } = service.ensureProjectGroupChannel({
        projectId: 'proj-paging',
        projectTitle: '翻页测试项目',
        members: [],
      });
      const insertedIds: number[] = [];
      for (let i = 1; i <= 5; i += 1) {
        const res = await service.sendMessage({
          channelId: proj.id,
          senderType: 'user',
          senderName: '黄皮耗子',
          content: `历史消息-${i}`,
        });
        insertedIds.push(res.message.id);
      }

      // 3. Page 1 backward from message #5 with limit=2 -> returns [msg3, msg4] in id ASC order, hasMoreBefore=true.
      const page1Resp = await mcpCall({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'read_group_messages',
          arguments: {
            channelId: proj.id,
            beforeId: insertedIds[4],
            limit: 2,
          },
        },
      });
      const page1 = JSON.parse(page1Resp.result.content[0].text);
      assert.deepEqual(
        page1.messages.map((m: { id: number }) => m.id),
        [insertedIds[2], insertedIds[3]],
      );
      assert.equal(page1.hasMore, true);
      assert.equal(page1.hasMoreBefore, true);

      // 4. Page 2 backward from earliest returned message (#3) with limit=2 -> returns [msg1, msg2], hasMoreBefore=false.
      const page2Resp = await mcpCall({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'read_group_messages',
          arguments: {
            channelId: proj.id,
            beforeId: page1.messages[0].id,
            limit: 2,
          },
        },
      });
      const page2 = JSON.parse(page2Resp.result.content[0].text);
      assert.deepEqual(
        page2.messages.map((m: { id: number }) => m.id),
        [insertedIds[0], insertedIds[1]],
      );
      assert.equal(page2.hasMore, false);
      assert.equal(page2.hasMoreBefore, false);

      // 5. Verify REST GET /api/group/messages?beforeId=... returns the exact same backward page & hasMoreBefore.
      const restResp = await fetch(
        `${baseUrl}/api/group/messages?channelId=${encodeURIComponent(proj.id)}&beforeId=${insertedIds[4]}&limit=2`,
        {
          headers: {
            'X-Dispatch-Token': getOrCreateLocalDispatchToken(),
          },
        },
      );
      assert.equal(restResp.status, 200);
      const restData = (await restResp.json()) as {
        messages: Array<{ id: number }>;
        hasMore: boolean;
        hasMoreBefore: boolean;
      };
      assert.deepEqual(
        restData.messages.map((m) => m.id),
        [insertedIds[2], insertedIds[3]],
      );
      assert.equal(restData.hasMore, true);
      assert.equal(restData.hasMoreBefore, true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });

  it('wires registerHotPtyProtectionCheck on coordinator.start() to protect PTYs with pending wakeups and unregisters on stop()', async () => {
    const { db, repository } = createMemoryRepository();
    const service = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository,
      getNodeName: () => 'MacBook',
      listTaskPtySnapshots: () => [],
      listAllPtySnapshots: () => [],
    });

    type ProtectionPredicate = (entry: {
      ptyKey: string;
      taskId: string | null;
      provider: string;
      sessionId: string | null;
    }) => boolean;
    const protectionState: { predicate: ProtectionPredicate | null; unregistered: boolean } = {
      predicate: null,
      unregistered: false,
    };
    let busy = true;
    const hotTask = makeTask('task-hot-protect', '热 PTY 保护测试', [
      { provider: 'codex', id: 'sess-hot-1', label: 'hot-1' },
    ]);

    const coordinator = createGroupChatCoordinator({
      agentsRepository: createEmptyAgentsRepo(),
      workbenchRoot: os.tmpdir(),
      groupChatService: service,
      tasksService: {
        readTask: async (taskId) => (taskId === 'task-hot-protect' ? hotTask : null),
      },
      dispatchPty: () => ({ status: 'reused', ptyKey: 'pty-hot-1' }) as never,
      getPtySnapshot: () => makeSnapshot({
        ptyKey: 'pty-hot-1',
        taskId: 'task-hot-protect',
        provider: 'codex',
        sessionId: 'sess-hot-1',
        busy,
        state: busy ? 'running' : 'idle',
      }),
      listTaskPtySnapshots: (taskId) => (
        taskId === 'task-hot-protect'
          ? [makeSnapshot({
              ptyKey: 'pty-hot-1',
              taskId: 'task-hot-protect',
              provider: 'codex',
              sessionId: 'sess-hot-1',
              busy,
              state: busy ? 'running' : 'idle',
            })]
          : []
      ),
      listAllPtySnapshots: () => [],
      subscribePtyLifecycle: () => () => undefined,
      registerHotPtyProtection: (predicate) => {
        protectionState.predicate = predicate;
        return () => {
          protectionState.unregistered = true;
          protectionState.predicate = null;
        };
      },
      pollIntervalMs: 0,
      wakeupDebounceMs: 0,
      deliveryConfirmDelayMs: 0,
    });

    try {
      coordinator.start();
      assert.ok(protectionState.predicate, 'coordinator.start() must register hot-PTY protection predicate');
      const predicate = protectionState.predicate;

      const targetPty = {
        ptyKey: 'pty-hot-1',
        taskId: 'task-hot-protect',
        provider: 'codex',
        sessionId: 'sess-hot-1',
      };
      const unrelatedPty = {
        ptyKey: 'pty-other',
        taskId: 'task-other',
        provider: 'codex',
        sessionId: 'sess-other',
      };

      assert.equal(predicate(targetPty), false);

      // Seed a DM channel and send a user message while target PTY is busy -> queues pending wakeup.
      const dm = await service.ensureDmChannel({
        toTaskId: 'task-hot-protect',
        toSessionId: 'sess-hot-1',
      });
      await service.sendMessage({
        channelId: dm.channel.id,
        senderType: 'user',
        senderName: '黄皮耗子',
        content: '先排队，忙完立刻处理',
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      assert.equal(coordinator.isTaskWakeupPending('task-hot-protect', 'sess-hot-1'), true);
      assert.equal(predicate(targetPty), true, 'PTY with pending queued wakeup must be protected from hot-pool eviction');
      assert.equal(predicate(unrelatedPty), false);

      // Once busy clears and wakeup flushes, PTY is no longer protected.
      busy = false;
      await coordinator.flushTaskWakeup('task-hot-protect', dm.channel.id, 'sess-hot-1');
      assert.equal(coordinator.isTaskWakeupPending('task-hot-protect', 'sess-hot-1'), false);
      assert.equal(predicate(targetPty), false);

      coordinator.stop();
      assert.equal(protectionState.unregistered, true, 'coordinator.stop() must unregister hot-PTY protection predicate');
    } finally {
      coordinator.stop();
      db.close();
    }
  });

  it('uses locale-independent code-point DM ordering with legacy reverse compatibility, matches owner/longest member mentions, handles hub equivalence, and enforces pollInFlight + failure backoff', async () => {
    // 1. buildDmChannelId uses deterministic code-point sorting ('Z' < 'a', independent of localeCompare).
    assert.equal(
      buildDmChannelId('agent:local:alpha', 'agent:local:Zeta'),
      'dm:agent:local:Zeta__agent:local:alpha',
    );
    assert.equal(
      buildDmChannelId('agent:local:Zeta', 'agent:local:alpha'),
      'dm:agent:local:Zeta__agent:local:alpha',
    );

    // 2. Main Group node ownership & pure structured owner mention recognition.
    assert.equal(isMainGroupNodeOwnedLocally('local', 'local', null), true);
    assert.equal(isMainGroupNodeOwnedLocally('hub', 'local', null), true);
    assert.equal(isMainGroupNodeOwnedLocally('hub', 'upstream', null), true);
    assert.equal(isMainGroupNodeOwnedLocally('local', 'upstream', null), false);
    assert.equal(isMainGroupNodeOwnedLocally('local', 'downstream', 'node-win'), false);
    assert.equal(isMainGroupNodeOwnedLocally('node-win', 'downstream', 'node-win'), true);
    assert.equal(isMainGroupNodeOwnedLocally('local', 'local', 'node-win'), true);
    assert.equal(isMainGroupNodeOwnedLocally('hub', 'local', 'node-win'), false);
    assert.equal(
      messageMentionsLocalOwner(
        { mentions: ['agent:local:friday-high'] },
        { origin: 'local', assignedNodeIdOnHub: null, localCoordinatorAgentIds: ['friday-high'] },
      ),
      true,
    );
    assert.equal(
      messageMentionsLocalOwner(
        { mentions: [] },
        { origin: 'local', assignedNodeIdOnHub: null, localCoordinatorAgentIds: ['friday-high'] },
      ),
      false,
    );
    assert.equal(messageMentionsUser({ mentions: ['user:local'] }), true);
    assert.equal(messageMentionsUser({ mentions: [] }), false);

    // 3. Legacy reversed DM channel compatibility: existing reverse-ordered DM is reused without splitting threads.
    const { db, repository } = createMemoryRepository();
    const service = createGroupChatService({
      agentsRepository: createEmptyAgentsRepo(),
      repository,
      getNodeName: () => 'Dev-MacBook',
      listTaskPtySnapshots: () => [],
      listAllPtySnapshots: () => [],
    });

    try {
      const legacyReversedId = 'dm:user:local__task:local:ZetaTask';
      repository.upsertChannel({
        id: legacyReversedId,
        kind: 'dm',
        title: 'ZetaTask',
        participants: [
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
          { key: 'task:local:ZetaTask', kind: 'task', nodeId: 'local', taskId: 'ZetaTask', label: 'ZetaTask' },
        ],
      });
      await service.sendMessage({
        channelId: legacyReversedId,
        senderType: 'user',
        content: '升级前历史消息',
      });

      const ensured = await service.ensureDmChannel({ toTaskId: 'ZetaTask' });
      assert.equal(ensured.channel.id, legacyReversedId, 'Must reuse pre-existing reverse-ordered DM channel');
      assert.equal(ensured.created, false);

      // Reading via canonical code-point order also resolves the legacy reversed DM channel.
      const canonicalId = buildDmChannelId('user:local', 'task:local:ZetaTask');
      assert.notEqual(canonicalId, legacyReversedId);
      const readBack = service.readMessages({ channelId: canonicalId });
      assert.equal(readBack.messages.length, 1);
      assert.equal(readBack.messages[0].content, '升级前历史消息');

      // 4. Coordinator 'hub' equivalence on session:/task:/memberId mentions in main group.
      const hubTargets = await resolveMainGroupUserMentionTargets({
        message: {
          id: 999,
          msgUid: 'msg-hub-equiv',
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'user',
          senderName: 'Alice',
          nodeId: 'local',
          nodeName: 'Dev-MacBook',
          taskId: null,
          taskTitle: null,
          sessionId: null,
          provider: null,
          kind: 'chat',
          background: null,
          conclusion: null,
          content: '请处理',
          artifacts: [],
          attachments: [],
          mentions: ['session:hub:task-a:sess-a', 'task:hub:task-b', 'hub:task-c:sess-c'],
          needsUserAttention: false,
          createdAt: new Date().toISOString(),
        },
        origin: 'local',
        assignedNodeIdOnHub: null,
        listLocalMembers: async () => ({
          nodeId: 'local',
          nodeName: 'Dev-MacBook',
          members: [],
          unassignedTasks: [],
        }),
      });
      assert.ok(hubTargets.some((t) => t.taskId === 'task-a' && t.sessionId === 'sess-a'));
      assert.ok(hubTargets.some((t) => t.taskId === 'task-b'));
      assert.ok(hubTargets.some((t) => t.taskId === 'task-c' && t.sessionId === 'sess-c'));

      // 5. pollInFlight mutex prevents overlapping pollManagedPtysOnce runs, and flushTaskWakeup backs off after error.
      let fakeNow = 10_000;
      let dispatchAttempts = 0;
      let releaseFirstPoll!: () => void;
      const firstPollGate = new Promise<void>((resolve) => {
        releaseFirstPoll = resolve;
      });
      let readTaskCalls = 0;

      const backoffTask = makeTask('task-backoff', 'Backoff Task', [
        { provider: 'codex', id: 'sess-backoff-1', label: 'backoff' },
      ]);
      const dmBackoff = await service.ensureDmChannel({
        toTaskId: 'task-backoff',
        toSessionId: 'sess-backoff-1',
      });
      await service.sendMessage({
        channelId: dmBackoff.channel.id,
        senderType: 'user',
        content: '触发一次唤醒测试退避',
      });

      // Prime pending wakeup while busy, then clear busy so poll1 enters readTask and pauses.
      let ptyBusy = true;
      let gatePollReadTask = false;
      let listAllPollCalls = 0;
      const busyCoordinator = createGroupChatCoordinator({
          agentsRepository: createEmptyAgentsRepo(),
          workbenchRoot: os.tmpdir(),
          groupChatService: service,
          tasksService: {
            readTask: async (taskId) => {
              readTaskCalls += 1;
              if (gatePollReadTask) {
                gatePollReadTask = false;
                await firstPollGate;
              }
              return taskId === 'task-backoff' ? backoffTask : null;
            },
          },
          dispatchPty: () => {
            dispatchAttempts += 1;
            throw new Error('simulated transient pty error');
          },
          listTaskPtySnapshots: () => [
            makeSnapshot({
              ptyKey: 'pty-backoff',
              taskId: 'task-backoff',
              provider: 'codex',
              sessionId: 'sess-backoff-1',
              busy: ptyBusy,
              state: ptyBusy ? 'running' : 'idle',
            }),
          ],
          listAllPtySnapshots: () => {
            listAllPollCalls += 1;
            return [
              makeSnapshot({
                ptyKey: 'pty-backoff',
                taskId: 'task-backoff',
                provider: 'codex',
                sessionId: 'sess-backoff-1',
                busy: ptyBusy,
                state: ptyBusy ? 'running' : 'idle',
              }),
            ];
          },
          subscribePtyLifecycle: () => () => undefined,
          registerHotPtyProtection: () => () => undefined,
          pollIntervalMs: 0,
          wakeupDebounceMs: 0,
          deliveryConfirmDelayMs: 0,
          now: () => fakeNow,
        });
        try {
          // Prime pending wakeup while PTY is busy.
          const queued = await busyCoordinator.flushTaskWakeup('task-backoff', dmBackoff.channel.id, 'sess-backoff-1');
          assert.equal(queued.status, 'queued_busy');

          // Now PTY becomes idle -> poll1 enters readTask and suspends on firstPollGate.
          ptyBusy = false;
          gatePollReadTask = true;
          const readCallsBeforePoll = readTaskCalls;
          const poll1 = busyCoordinator.pollManagedPtysOnce();
          await new Promise((resolve) => setTimeout(resolve, 10));
          assert.equal(listAllPollCalls, 1);
          assert.equal(readTaskCalls, readCallsBeforePoll + 1);

          // Concurrent poll2 MUST be skipped immediately by pollInFlight mutex (neither listAllPtySnapshots nor readTask runs).
          await busyCoordinator.pollManagedPtysOnce();
          assert.equal(listAllPollCalls, 1);
          assert.equal(readTaskCalls, readCallsBeforePoll + 1);

          releaseFirstPoll();
          await poll1;

          const attemptsAfterFirstFail = dispatchAttempts;
          assert.equal(attemptsAfterFirstFail, 1);

          // Immediate retry within backoff window (1000ms) must be suppressed!
          const duringBackoff = await busyCoordinator.flushTaskWakeup('task-backoff', dmBackoff.channel.id, 'sess-backoff-1');
          assert.equal(duringBackoff.status, 'queued_busy');
          assert.equal(dispatchAttempts, attemptsAfterFirstFail);

          // After advancing past backoff window, retry executes again.
          fakeNow += 5_000;
          await busyCoordinator.flushTaskWakeup('task-backoff', dmBackoff.channel.id, 'sess-backoff-1');
          assert.equal(dispatchAttempts, attemptsAfterFirstFail + 1);
        } finally {
          busyCoordinator.stop();
        }
    } finally {
      db.close();
    }
  });

  it('auto-clears stale agent session_id on "No conversation found with session ID" exit and persists fresh fallback session IDs', async () => {
    const { db, repository } = createMemoryRepository();
    try {
      const service = createGroupChatService({ agentsRepository: createEmptyAgentsRepo(), repository, getNodeName: () => 'Linux-Host' });
      const staleSessionId = 'cccccccc-1111-2222-3333-444444444444';
      const freshSessionId = 'dddddddd-1111-2222-3333-444444444444';
      const agentStore = new Map([
        [
          'agent-claude-1',
          {
            id: 'agent-claude-1',
            nodeId: 'local',
            name: '小新2号',
            role: '工程全栈',
            provider: 'claude',
            sessionId: staleSessionId as string | null,
            avatarPokemonId: 25,
            workspaceDir: os.tmpdir(),
            launchCwd: os.tmpdir(),
            status: 'active' as const,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            expTokens: 0,
            everstone: false,
          },
        ],
      ]);
      const broadcastedAgentIds: string[] = [];
      const dispatchedCalls: Array<{ sessionId?: string; provider: string }> = [];
      const projectTask = makeTask('proj-claude-heal', 'Linux 派活项目', [
        { provider: 'claude', id: staleSessionId, label: '小新2号' },
      ]);
      const { channel } = service.ensureProjectGroupChannel({
        projectNodeId: 'local',
        projectId: 'proj-claude-heal',
        projectTitle: 'Linux 派活项目',
        members: [
          {
            agentId: 'agent-claude-1',
            agentNodeId: 'local',
            name: '小新2号',
            role: '工程全栈',
            memberRole: 'member',
            sessionId: staleSessionId,
          },
        ],
      });

      const coordinator = createGroupChatCoordinator({
        workbenchRoot: os.tmpdir(),
        groupChatService: service,
        tasksService: {
          readTask: async (taskId) => (taskId === 'proj-claude-heal' ? projectTask : null),
        },
        agentsRepository: {
          getAgent: (id) => agentStore.get(id) ?? null,
          getAgentBySession: (_provider, sid) => {
            for (const agent of agentStore.values()) {
              if (agent.sessionId?.toLowerCase() === sid.toLowerCase()) return agent;
            }
            return null;
          },
          listAgents: () => [...agentStore.values()],
          updateAgent: (id, patch) => {
            const existing = agentStore.get(id);
            if (!existing) return null;
            const updated = {
              ...existing,
              ...(patch.sessionId !== undefined ? { sessionId: patch.sessionId } : {}),
              ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
            };
            agentStore.set(id, updated);
            return updated;
          },
        },
        broadcastAgentsUpdated: (agentId) => broadcastedAgentIds.push(agentId),
        dispatchPty: (input) => {
          dispatchedCalls.push({ sessionId: input.sessionId, provider: input.provider });
          return {
            status: 'created',
            ptyKey: 'pty-claude-fresh',
            sessionId: freshSessionId,
            provider: 'claude',
            cwd: input.cwd,
            dispatchedAt: Date.now(),
            pendingInjection: false,
          };
        },
        listTaskPtySnapshots: () => [],
        listAllPtySnapshots: () => [],
        subscribePtyLifecycle: () => () => undefined,
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
        deliveryConfirmDelayMs: 0,
      });

      // 1. PTY exits abnormally with Claude's "No conversation found with session ID" error.
      await coordinator.handleLifecycleEvent({
        type: 'exit',
        ptyKey: 'pty-claude-stale',
        taskId: 'proj-claude-heal',
        provider: 'claude',
        sessionId: staleSessionId,
        cwd: os.tmpdir(),
        exitCode: 1,
        recentOutput: `No conversation found with session ID: ${staleSessionId}`,
        lastDispatchedAt: Date.now() - 500,
      });

      assert.equal(
        agentStore.get('agent-claude-1')?.sessionId,
        null,
        'stale session_id must be cleared to null so the agent is never permanently bricked',
      );
      assert.ok(broadcastedAgentIds.includes('agent-claude-1'));

      // 2. Subsequent wakeup (even if channel participant still cached staleSessionId) launches fresh without stale --resume
      //    and persists the newly allocated freshSessionId back onto the agent!
      await service.sendMessage({
        channelId: channel.id,
        senderType: 'user',
        senderName: '老板',
        mentions: ['agent:local:agent-claude-1'],
        content: '@小新2号 再次派活测试',
      });
      const wakeupResult = await coordinator.flushTaskWakeup(
        'proj-claude-heal',
        channel.id,
        staleSessionId,
        'agent-claude-1',
      );
      assert.equal(wakeupResult.status, 'dispatched');
      assert.equal(dispatchedCalls.length, 1);
      assert.equal(dispatchedCalls[0].sessionId, undefined, 'cleared invalid sessionId must not be re-passed to dispatchPty');
      assert.equal(agentStore.get('agent-claude-1')?.sessionId, freshSessionId);

      // 3. Even when dispatchPty falls back directly from a stale sessionId to a new sessionId, coordinator persists the replacement.
      const replacementId = 'eeeeeeee-1111-2222-3333-444444444444';
      agentStore.get('agent-claude-1')!.sessionId = freshSessionId;
      const coordinator2 = createGroupChatCoordinator({
        workbenchRoot: os.tmpdir(),
        groupChatService: service,
        tasksService: {
          readTask: async (taskId) => (taskId === 'proj-claude-heal' ? makeTask('proj-claude-heal', 'Linux 派活项目', [{ provider: 'claude', id: freshSessionId }]) : null),
        },
        agentsRepository: {
          getAgent: (id) => agentStore.get(id) ?? null,
          updateAgent: (id, patch) => {
            const existing = agentStore.get(id);
            if (!existing) return null;
            const updated = { ...existing, ...(patch.sessionId !== undefined ? { sessionId: patch.sessionId } : {}) };
            agentStore.set(id, updated);
            return updated;
          },
        },
        broadcastAgentsUpdated: (agentId) => broadcastedAgentIds.push(agentId),
        dispatchPty: (input) => ({
          status: 'created',
          ptyKey: 'pty-claude-replaced',
          sessionId: replacementId,
          provider: 'claude',
          cwd: input.cwd,
          dispatchedAt: Date.now(),
          pendingInjection: false,
        }),
        listTaskPtySnapshots: () => [],
        listAllPtySnapshots: () => [],
        subscribePtyLifecycle: () => () => undefined,
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
        deliveryConfirmDelayMs: 0,
      });

      await service.sendMessage({
        channelId: channel.id,
        senderType: 'user',
        senderName: '老板',
        mentions: ['agent:local:agent-claude-1'],
        content: '@小新2号 缺失 JSONL 回退测试',
      });
      await coordinator2.flushTaskWakeup('proj-claude-heal', channel.id, freshSessionId, 'agent-claude-1');
      assert.equal(agentStore.get('agent-claude-1')?.sessionId, replacementId);
    } finally {
      db.close();
    }
  });
});

describe('peer-equal multi-machine Fridays & strict structured mention contract', () => {
  it('rejects bare names in sendMessage with 400 INVALID_MENTION_TARGET + channel hints, keeps ingestRemoteMessage fault-tolerant, and supports project all + listMembers mentionId', async () => {
    const { db, repository } = createMemoryRepository();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-structured-mentions-'));
    try {
      const macFriday = {
        id: 'friday-high',
        nodeId: 'local',
        name: '星期五 · high',
        role: '总控',
        provider: 'agy',
        sessionId: 'sess-mac-fri',
        avatarPokemonId: 493,
        workspaceDir: tmpRoot,
        launchCwd: tmpRoot,
        status: 'active' as const,
        createdAt: '2026-12-09T00:00:00.000Z',
        updatedAt: '2026-12-09T00:00:00.000Z',
      };
      const localDev = {
        id: 'eng-local',
        nodeId: 'local',
        name: '工程 1 号',
        role: '工程全栈',
        provider: 'codex',
        sessionId: 'sess-eng-1',
        avatarPokemonId: 7,
        workspaceDir: tmpRoot,
        launchCwd: tmpRoot,
        status: 'active' as const,
        createdAt: '2026-12-09T00:00:00.000Z',
        updatedAt: '2026-12-09T00:00:00.000Z',
      };

      const service = createGroupChatService({
        repository,
        workbenchRoot: tmpRoot,
        getNodeName: () => 'Mac-Hub',
        agentsRepository: {
          listAgents: () => [macFriday, localDev],
        },
        tasksService: {
          readTask: async (id) =>
            id === '_friday'
              ? makeTask('_friday', '星期五', [{ provider: 'agy', id: 'sess-mac-fri', label: 'high' }])
              : id === 'proj-struct'
                ? makeTask('proj-struct', '结构化项目', [{ provider: 'codex', id: 'sess-eng-1', label: '工程 1 号' }])
                : null,
          listTasksPayload: async () => ({
            workbenchRoot: tmpRoot,
            workbenchProjectId: 'proj-wb',
            tasksRoot: path.join(tmpRoot, 'tasks'),
            tasks: [
              makeTask('_friday', '星期五', [{ provider: 'agy', id: 'sess-mac-fri', label: 'high' }]),
              makeTask('proj-struct', '结构化项目', [{ provider: 'codex', id: 'sess-eng-1', label: '工程 1 号' }]),
            ],
            availableRepos: [],
          }),
        },
        listRemoteNodes: () => [
          {
            id: 'node-win',
            name: 'Win工作机',
            url: 'https://192.0.2.99:3443',
            token: 'win-tok',
            insecureTls: true,
            createdAt: '2026-12-09T00:00:00.000Z',
            updatedAt: '2026-12-09T00:00:00.000Z',
          },
        ],
        fetchRemoteNodeAgents: async () => [
          {
            id: '_friday',
            name: 'Win 星期五',
            role: '总控',
            sessionId: null,
            avatarPokemonId: 493,
          },
        ],
        listTaskPtySnapshots: () => [],
        listAllPtySnapshots: () => [],
      });

      // 1. Remote avatar cache preserves remote coordinator role & indexes `${nodeId}:_friday` cleanly.
      await service.refreshRemoteAgentAvatars({ force: true });

      // 2. Project group with BOTH Mac Friday and Win Friday keeps Win Friday as `agent:node-win:_friday` (never collapses to `task:local:_friday`).
      const { channel: proj } = service.ensureProjectGroupChannel({
        projectId: 'proj-struct',
        projectTitle: '结构化项目',
        members: [
          {
            agentId: 'friday-high',
            agentNodeId: 'local',
            taskId: '_friday',
            sessionId: 'sess-mac-fri',
            name: '星期五 · high',
            role: '总控',
            memberRole: 'pm',
          },
          {
            agentId: 'eng-local',
            agentNodeId: 'local',
            taskId: 'proj-struct',
            sessionId: 'sess-eng-1',
            name: '工程 1 号',
            role: '工程全栈',
            memberRole: 'dev',
          },
          {
            agentId: '_friday',
            agentNodeId: 'node-win',
            taskId: '_friday',
            sessionId: null,
            name: 'Win 星期五',
            role: '总控',
            memberRole: 'member',
          },
        ],
      });
      const winFriPart = proj.participants.find((p) => p.nodeId === 'node-win' && p.agentId === '_friday');
      assert.ok(winFriPart);
      assert.equal(winFriPart.key, 'agent:node-win:_friday');
      assert.equal(winFriPart.kind, 'owner');

      // 3. `sendMessage` with plain typed `@星期五 @工程 1 号` stores `mentions: []` (zero body regex extraction).
      const plainBodyRes = await service.sendMessage({
        channelId: proj.id,
        senderType: 'owner',
        taskId: '_friday',
        sessionId: 'sess-mac-fri',
        content: '@工程 1 号 @星期五 纯文本展示名不会被解析为 mentions',
      });
      assert.deepEqual(plainBodyRes.message.mentions, []);

      // 4. `sendMessage` with bare display name in `mentions` throws 400 INVALID_MENTION_TARGET with format + candidate hints.
      await assert.rejects(
        () =>
          service.sendMessage({
            channelId: proj.id,
            senderType: 'user',
            content: '@工程 1 号 看下',
            mentions: ['工程 1 号'],
          }),
        (err: unknown) => {
          const appErr = err as { statusCode?: number; code?: string; message?: string };
          assert.equal(appErr.statusCode, 400);
          assert.equal(appErr.code, 'INVALID_MENTION_TARGET');
          assert.ok(appErr.message?.includes('agent:local:eng-local'), `Expected member hint, got: ${appErr.message}`);
          assert.ok(appErr.message?.includes('user:local'));
          return true;
        },
      );

      // 5. `ingestRemoteMessage` tolerates legacy bare names without throwing, and wakeup routing ignores bare names.
      const ingestedLegacy = service.ingestRemoteMessage({
        direction: 'upstream',
        sourceNodeId: 'node-win',
        sourceNodeName: 'Win工作机',
        message: {
          id: 90001,
          msgUid: 'legacy-bare-mention-uid',
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'member',
          senderName: 'Legacy Win Agent',
          nodeId: 'node-win',
          nodeName: 'Win工作机',
          taskId: 'legacy-task',
          taskTitle: '旧版任务',
          sessionId: 'legacy-sess',
          provider: 'codex',
          kind: 'chat',
          background: null,
          conclusion: null,
          content: '@星期五 旧版远端裸名消息',
          artifacts: [],
          attachments: [],
          mentions: ['星期五', '工程 1 号'],
          needsUserAttention: false,
          createdAt: '2026-12-09T10:00:00.000Z',
        },
      });
      assert.equal(ingestedLegacy.deduplicated, false);
      assert.equal(
        resolveMainGroupOwnerMentionTargets({
          message: ingestedLegacy.message,
          origin: 'upstream',
          assignedNodeIdOnHub: null,
          listLocalAgents: () => [macFriday, localDev],
        }).length,
        0,
      );

      // 6. Project Group `mentions: ['all']` wakes ALL non-sender local participants,
      //    while Main Group `mentions: ['all']` does NOT wake ordinary workers.
      const projAllTargets = resolveProjectGroupWakeTargets({
        message: {
          ...plainBodyRes.message,
          senderType: 'user',
          taskId: null,
          sessionId: null,
          mentions: ['all'],
          content: '@所有人 开会对齐',
        },
        channel: proj,
        origin: 'local',
        assignedNodeIdOnHub: null,
      });
      assert.deepEqual(
        projAllTargets.map((t) => t.agentId).sort(),
        ['eng-local', 'friday-high'],
      );

      const mainAllTargets = await resolveMainGroupUserMentionTargets({
        message: {
          ...plainBodyRes.message,
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'user',
          taskId: null,
          sessionId: null,
          mentions: ['all'],
          content: '@所有人 总群广播不唤醒普通成员',
        },
        origin: 'local',
        assignedNodeIdOnHub: null,
        listLocalMembers: (opts) => service.listLocalMembers(opts),
        listLocalAgents: () => [macFriday, localDev],
      });
      assert.deepEqual(mainAllTargets, []);

      // 7. `buildProjectGroupWakeupPrompt` includes the channel participants structured-ID summary!
      const promptWithParticipants = buildProjectGroupWakeupPrompt({
        channelId: proj.id,
        channelTitle: proj.title,
        targetTaskId: 'proj-struct',
        targetSessionId: 'sess-eng-1',
        participants: proj.participants,
        messages: [plainBodyRes.message],
      });
      assert.ok(promptWithParticipants.includes('agent:local:eng-local'));
      assert.ok(promptWithParticipants.includes('agent:node-win:_friday'));
      assert.ok(promptWithParticipants.includes('user:local'));

      // 8. `listLocalMembers` populates `agentId` and canonical `mentionId`.
      const localMembersRes = await service.listLocalMembers({ includeDone: true });
      const macFriMember = localMembersRes.members.find((m) => m.sessionId === 'sess-mac-fri');
      const engMember = localMembersRes.members.find((m) => m.sessionId === 'sess-eng-1');
      assert.equal(macFriMember?.agentId, 'friday-high');
      assert.equal(macFriMember?.mentionId, 'agent:local:friday-high');
      assert.equal(engMember?.agentId, 'eng-local');
      assert.equal(engMember?.mentionId, 'agent:local:eng-local');
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('excludes archived agents (without live PTY) from listLocalMembers and excludes subtasks (with parentId) from unassignedTasks', async () => {
    const { db, repository } = createMemoryRepository();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-members-filter-'));
    try {
      const agents = [
        {
          id: 'friday-high',
          nodeId: 'local',
          name: '星期五 · high',
          role: '总控',
          provider: 'agy',
          sessionId: 'sess-fri-high',
          avatarPokemonId: 493,
          workspaceDir: tmpRoot,
          launchCwd: tmpRoot,
          status: 'active' as const,
          createdAt: '2026-12-09T00:00:00.000Z',
          updatedAt: '2026-12-09T00:00:00.000Z',
        },
        {
          id: 'friday-medium',
          nodeId: 'local',
          name: '星期五 · medium',
          role: '总控',
          provider: 'agy',
          sessionId: 'sess-fri-medium',
          avatarPokemonId: 493,
          workspaceDir: tmpRoot,
          launchCwd: tmpRoot,
          status: 'archived' as const,
          createdAt: '2026-12-09T00:00:00.000Z',
          updatedAt: '2026-12-09T00:00:00.000Z',
        },
        {
          id: 'friday-fast',
          nodeId: 'local',
          name: '星期五 · fast',
          role: '总控',
          provider: 'codex',
          sessionId: 'sess-fri-fast',
          avatarPokemonId: 493,
          workspaceDir: tmpRoot,
          launchCwd: tmpRoot,
          status: 'archived' as const,
          createdAt: '2026-12-09T00:00:00.000Z',
          updatedAt: '2026-12-09T00:00:00.000Z',
        },
      ];

      const fridayTask = makeTask('_friday', '星期五', [
        { provider: 'agy', id: 'sess-fri-high', label: 'high' },
        { provider: 'agy', id: 'sess-fri-medium', label: 'medium' },
        { provider: 'codex', id: 'sess-fri-fast', label: 'fast' },
      ]);
      const topUnassigned = makeTask('proj-unassigned', '未分配顶层项目', []);
      const childSubtask: WorkbenchTaskRecord = {
        ...makeTask('subtask-kanban-1', '看板子任务', []),
        parentId: 'proj-unassigned',
      };

      const service = createGroupChatService({
        repository,
        workbenchRoot: tmpRoot,
        getNodeName: () => 'Mac-Hub',
        agentsRepository: {
          listAgents: (opts) => (opts?.includeArchived ? agents : agents.filter((a) => a.status !== 'archived')),
        },
        tasksService: {
          readTask: async (id) =>
            [fridayTask, topUnassigned, childSubtask].find((t) => t.id === id) ?? null,
          listTasksPayload: async () => ({
            workbenchRoot: tmpRoot,
            workbenchProjectId: 'proj-wb',
            tasksRoot: path.join(tmpRoot, 'tasks'),
            tasks: [fridayTask, topUnassigned, childSubtask],
            availableRepos: [],
          }),
        },
        // `sess-fri-fast` is archived WITH an alive PTY -> kept visible; `sess-fri-medium` is archived WITHOUT alive PTY -> filtered out!
        listTaskPtySnapshots: (taskId) =>
          taskId === '_friday'
            ? [
                makeSnapshot({
                  ptyKey: 'pty-fast-alive',
                  taskId: '_friday',
                  provider: 'codex',
                  sessionId: 'sess-fri-fast',
                  alive: true,
                  busy: false,
                  state: 'idle',
                }),
              ]
            : [],
        listAllPtySnapshots: () => [],
      });

      const snapshot = await service.listLocalMembers({ includeDone: true });
      const memberSessionIds = snapshot.members.map((m) => m.sessionId);
      assert.ok(memberSessionIds.includes('sess-fri-high'), 'active agent must be listed');
      assert.equal(
        memberSessionIds.includes('sess-fri-fast'),
        false,
        'B08: archived agent must be excluded even if a residual live PTY still exists',
      );
      assert.equal(
        memberSessionIds.includes('sess-fri-medium'),
        false,
        'archived agent without live PTY must be filtered out',
      );

      // Subtasks with `parentId` MUST NOT leak into `unassignedTasks`, while top-level unassigned tasks remain.
      assert.deepEqual(
        snapshot.unassignedTasks.map((t) => t.taskId),
        ['proj-unassigned'],
      );
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('excludes archived project groups from global countTotalUnread while preserving per-channel countUnread', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE workbench_tasks (
        node_id TEXT NOT NULL DEFAULT 'local',
        id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'in_progress',
        PRIMARY KEY (node_id, id)
      );
      CREATE TABLE group_channels (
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
      CREATE TABLE group_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        msg_uid TEXT NOT NULL UNIQUE,
        channel_id TEXT NOT NULL DEFAULT 'group',
        sender_type TEXT NOT NULL CHECK (sender_type IN ('owner', 'member', 'user', 'system')),
        sender_name TEXT NOT NULL,
        node_id TEXT NOT NULL DEFAULT 'local',
        node_name TEXT NOT NULL DEFAULT '',
        task_id TEXT,
        task_title TEXT,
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
      CREATE TABLE group_cursors (
        reader_id TEXT PRIMARY KEY NOT NULL,
        last_message_id INTEGER NOT NULL DEFAULT 0,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    try {
      const repo = createGroupChatRepository(() => db);

      // 1. Local archived project (status='archived' in workbench_tasks, even if group_channels.project_status was stale 'in_progress').
      db.prepare("INSERT INTO workbench_tasks (node_id, id, status) VALUES ('local', 'proj-retired', 'archived')").run();
      db.prepare("INSERT INTO workbench_tasks (node_id, id, status) VALUES ('local', 'proj-active', 'in_progress')").run();

      repo.upsertChannel({
        id: 'project:00000000-0000-4000-8000-000000000101',
        kind: 'group',
        title: '退休乌托邦微信小程序 · 项目群',
        projectNodeId: 'local',
        projectId: 'proj-retired',
        projectStatus: 'in_progress',
        participants: [],
      });
      // 2. Remote archived project (persisted project_status='archived').
      repo.upsertChannel({
        id: 'project:00000000-0000-4000-8000-000000000102',
        kind: 'group',
        title: '远端已归档项目 · 项目群',
        projectNodeId: 'node-win',
        projectId: 'win-retired',
        projectStatus: 'archived',
        participants: [],
      });
      // 3. Active project group.
      repo.upsertChannel({
        id: 'project:00000000-0000-4000-8000-000000000103',
        kind: 'group',
        title: '活跃项目 · 项目群',
        projectNodeId: 'local',
        projectId: 'proj-active',
        projectStatus: 'in_progress',
        participants: [],
      });

      // Post 1 unread message in each archived channel + 1 in active project + 1 in main group.
      repo.insertMessage({
        msgUid: 'uid-retired-local-1',
        channelId: 'project:00000000-0000-4000-8000-000000000101',
        senderType: 'owner',
        senderName: '星期五 · high',
        kind: 'chat',
        content: '结项回执（不应产生左上角幽灵红点）',
      });
      repo.insertMessage({
        msgUid: 'uid-retired-remote-1',
        channelId: 'project:00000000-0000-4000-8000-000000000102',
        senderType: 'member',
        senderName: 'Win 工程',
        kind: 'chat',
        content: '远端归档回执',
      });
      repo.insertMessage({
        msgUid: 'uid-active-proj-1',
        channelId: 'project:00000000-0000-4000-8000-000000000103',
        senderType: 'member',
        senderName: '工程 1 号',
        kind: 'chat',
        content: '活跃项目新进展',
      });
      repo.insertMessage({
        msgUid: 'uid-main-1',
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member',
        senderName: '工程 2 号',
        kind: 'chat',
        content: '总群新消息',
      });

      // Per-channel countUnread STILL reports 1 for archived channels so opening them reflects unread messages.
      assert.equal(
        repo.countUnread(USER_READER_ID, {
          channelId: 'project:00000000-0000-4000-8000-000000000101',
          excludeSenderTypes: ['user'],
        }),
        1,
      );
      assert.equal(
        repo.countUnread(USER_READER_ID, {
          channelId: 'project:00000000-0000-4000-8000-000000000102',
          excludeSenderTypes: ['user'],
        }),
        1,
      );

      // Global countTotalUnread counts ONLY active project + main group (= 2), excluding both archived project groups!
      assert.equal(repo.countTotalUnread(USER_READER_ID, { excludeSenderTypes: ['user'] }), 2);
      assert.equal(repo.countTotalUnread(USER_READER_ID), 2);
    } finally {
      db.close();
    }
  });

  it('auto-removes archived agents from active project group participants (preserving historical messages) and scrubs stale archived members on listChannels/sync', async () => {
    const { db, repository } = createMemoryRepository();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-archive-agent-prune-'));
    try {
      const agents = [
        {
          id: 'friday-high',
          nodeId: 'local',
          name: '星期五 · high',
          role: '总控',
          provider: 'agy',
          sessionId: 'sess-fri-high',
          avatarPokemonId: 493,
          workspaceDir: tmpRoot,
          launchCwd: tmpRoot,
          status: 'active' as 'active' | 'archived',
          createdAt: '2026-12-09T00:00:00.000Z',
          updatedAt: '2026-12-09T00:00:00.000Z',
        },
        {
          id: 'friday-medium',
          nodeId: 'local',
          name: '星期五 · medium',
          role: '总控',
          provider: 'agy',
          sessionId: 'sess-fri-medium',
          avatarPokemonId: 493,
          workspaceDir: tmpRoot,
          launchCwd: tmpRoot,
          status: 'active' as 'active' | 'archived',
          createdAt: '2026-12-09T00:00:00.000Z',
          updatedAt: '2026-12-09T00:00:00.000Z',
        },
        {
          id: 'eng-active',
          nodeId: 'local',
          name: '工程 1 号',
          role: '工程全栈',
          provider: 'codex',
          sessionId: 'sess-eng-1',
          avatarPokemonId: 7,
          workspaceDir: tmpRoot,
          launchCwd: tmpRoot,
          status: 'active' as 'active' | 'archived',
          createdAt: '2026-12-09T00:00:00.000Z',
          updatedAt: '2026-12-09T00:00:00.000Z',
        },
      ];

      const service = createGroupChatService({
        repository,
        workbenchRoot: tmpRoot,
        getNodeName: () => 'Mac-Hub',
        agentsRepository: {
          listAgents: (opts) => (opts?.includeArchived ? agents : agents.filter((a) => a.status !== 'archived')),
        },
      });

      const { channel: proj } = service.ensureProjectGroupChannel({
        projectId: 'proj-prune',
        projectTitle: '归档清理测试项目',
        members: [
          {
            agentId: 'friday-high',
            taskId: '_friday',
            sessionId: 'sess-fri-high',
            name: '星期五 · high',
            role: '总控',
            memberRole: 'pm',
          },
          {
            agentId: 'friday-medium',
            taskId: '_friday',
            sessionId: 'sess-fri-medium',
            name: '星期五 · medium',
            role: '总控',
            memberRole: 'member',
          },
          {
            agentId: 'eng-active',
            taskId: 'proj-prune',
            sessionId: 'sess-eng-1',
            name: '工程 1 号',
            role: '工程全栈',
            memberRole: 'dev',
          },
        ],
      });
      assert.ok(proj.participants.some((p) => p.agentId === 'friday-medium'));

      // Historical message posted by `friday-medium` BEFORE archiving.
      await service.sendMessage({
        channelId: proj.id,
        senderType: 'owner',
        taskId: '_friday',
        sessionId: 'sess-fri-medium',
        senderName: '星期五 · medium',
        content: '归档前的历史发言必须永久保留',
      });

      // 1. Archive `friday-medium` and trigger `syncAgentAvatarInChannels` (the exact hook wired by server/index.ts):
      //    removes `friday-medium` from active project participants while preserving historical messages!
      agents[1].status = 'archived';
      service.syncAgentAvatarInChannels({
        agentId: 'friday-medium',
        agentNodeId: 'local',
        sessionId: 'sess-fri-medium',
        avatarPokemonId: 493,
        name: '星期五 · medium',
        role: '总控',
      });

      const afterSyncChannel = repository.getChannelById(proj.id)!;
      assert.equal(afterSyncChannel.participants.some((p) => p.agentId === 'friday-medium'), false);
      assert.equal(afterSyncChannel.participants.some((p) => p.agentId === 'friday-high'), true);
      assert.equal(afterSyncChannel.participants.some((p) => p.agentId === 'eng-active'), true);

      const historyMsgs = service.readMessages({ channelId: proj.id }).messages;
      assert.equal(historyMsgs.length, 1);
      assert.equal(historyMsgs[0].content, '归档前的历史发言必须永久保留');

      // 2. Subsequent `ensureProjectGroupChannel` / `syncProjectGroupChannel` skips archived members (both local DB & remote status='archived').
      const resynced = service.syncProjectGroupChannel({
        projectId: 'proj-prune',
        projectTitle: '归档清理测试项目',
        onlyIfExists: true,
        members: [
          { agentId: 'friday-high', taskId: '_friday', sessionId: 'sess-fri-high', name: '星期五 · high', role: '总控', memberRole: 'pm' },
          { agentId: 'friday-medium', taskId: '_friday', sessionId: 'sess-fri-medium', name: '星期五 · medium', role: '总控', memberRole: 'member' },
          { agentId: 'win-archived', agentNodeId: 'node-win', name: 'Win 归档员', status: 'archived', memberRole: 'dev' },
          { agentId: 'eng-active', taskId: 'proj-prune', sessionId: 'sess-eng-1', name: '工程 1 号', memberRole: 'dev' },
        ],
      });
      assert.equal(resynced.channel?.participants.some((p) => p.agentId === 'friday-medium'), false);
      assert.equal(resynced.channel?.participants.some((p) => p.agentId === 'win-archived'), false);
      assert.equal(resynced.channel?.participants.some((p) => p.agentId === 'eng-active'), true);

      // 3. Stale historical DB row still holding `friday-medium` gets scrubbed automatically on `listChannels()`.
      repository.upsertChannel({
        id: proj.id,
        kind: 'group',
        title: proj.title,
        participants: [
          ...afterSyncChannel.participants,
          {
            key: 'session:local:_friday:sess-fri-medium',
            kind: 'session',
            nodeId: 'local',
            taskId: '_friday',
            sessionId: 'sess-fri-medium',
            agentId: 'friday-medium',
            label: '星期五 · medium',
          },
        ],
      });
      const listed = service.listChannels();
      const listedProj = listed.channels.find((c) => c.id === proj.id);
      assert.equal(listedProj?.participants.some((p) => p.agentId === 'friday-medium'), false);
      assert.equal(repository.getChannelById(proj.id)?.participants.some((p) => p.agentId === 'friday-medium'), false);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('updateProjectChannelAvatar supports main group channel ("group") custom avatar & reset to default (null / "") and broadcasts onChannelUpserted without touching tasksService', async () => {
    const { db, repository } = createMemoryRepository();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-main-group-avatar-'));
    try {
      const upsertedEvents: Array<{ id: string; avatar: string | null }> = [];
      let updateTaskCalls = 0;

      const service = createGroupChatService({
        agentsRepository: createEmptyAgentsRepo(),
        repository,
        workbenchRoot: tmpRoot,
        getNodeName: () => 'Mac-Hub',
        tasksService: {
          readTask: async () => null,
          updateTask: async () => {
            updateTaskCalls += 1;
            throw new Error('updateTask should not be called for main group channel');
          },
        } as unknown as NonNullable<Parameters<typeof createGroupChatService>[0]>['tasksService'],
      });
      service.onChannelUpserted((channel) => {
        upsertedEvents.push({ id: channel.id, avatar: channel.avatar ?? null });
      });

      // 1. DM channel is still rejected with 400 INVALID_CHANNEL_TYPE.
      await assert.rejects(
        () => service.updateProjectChannelAvatar('dm:local:task-1', 'pokemon:25'),
        (err: unknown) => (err as { code?: string; statusCode?: number }).code === 'INVALID_CHANNEL_TYPE'
          && (err as { statusCode?: number }).statusCode === 400,
      );

      // 2. Main group channel ("group") accepts custom avatar, persists to DB, and emits onChannelUpserted.
      const setRes = await service.updateProjectChannelAvatar('group', 'badge:league');
      assert.equal(setRes.channel.id, 'group');
      assert.equal(setRes.channel.avatar, 'badge:league');
      assert.equal(repository.getChannelById('group')?.avatar, 'badge:league');
      assert.equal(updateTaskCalls, 0);
      assert.deepEqual(upsertedEvents.at(-1), { id: 'group', avatar: 'badge:league' });

      // 3. Resetting via empty string ("") restores avatar to null (default member collage).
      const resetEmptyRes = await service.updateProjectChannelAvatar('group', '');
      assert.equal(resetEmptyRes.channel.avatar, null);
      assert.equal(repository.getChannelById('group')?.avatar, null);
      assert.deepEqual(upsertedEvents.at(-1), { id: 'group', avatar: null });

      // 4. Setting again then resetting via null also restores avatar to null.
      await service.updateProjectChannelAvatar('group', 'pokemon:25');
      assert.equal(repository.getChannelById('group')?.avatar, 'pokemon:25');
      const resetNullRes = await service.updateProjectChannelAvatar('group', null);
      assert.equal(resetNullRes.channel.avatar, null);
      assert.equal(repository.getChannelById('group')?.avatar, null);
      assert.equal(updateTaskCalls, 0);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('hydrates authoritative agent.name onto participants[].label, participants[].sessionLabel, and owner/member senderName for renamed local & remote coordinators (固拉多 / 骑拉帝纳) and ordinary agents', async () => {
    const { db, repository } = createMemoryRepository();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-authoritative-name-sync-'));
    try {
      const localAgents = [
        {
          id: 'friday-high',
          nodeId: 'local',
          name: '阿尔宙斯 · 总控',
          role: '总控',
          provider: 'agy',
          sessionId: 'sess-mac-friday',
          avatarPokemonId: 493,
          workspaceDir: tmpRoot,
          launchCwd: tmpRoot,
          status: 'active' as const,
          createdAt: '2026-12-09T00:00:00.000Z',
          updatedAt: '2026-12-09T00:00:00.000Z',
        },
        {
          id: 'eng-1',
          nodeId: 'local',
          name: '杰尼龟前端',
          role: '前端全栈',
          provider: 'agy',
          sessionId: 'sess-eng-1',
          avatarPokemonId: 7,
          workspaceDir: tmpRoot,
          launchCwd: tmpRoot,
          status: 'active' as const,
          createdAt: '2026-12-09T00:00:00.000Z',
          updatedAt: '2026-12-09T00:00:00.000Z',
        },
      ];

      let remoteWinName = '固拉多';
      let remoteLinuxName = '骑拉帝纳';

      const service = createGroupChatService({
        repository,
        workbenchRoot: tmpRoot,
        getNodeName: () => 'Mac-Hub',
        agentsRepository: {
          listAgents: () => localAgents,
        },
        listRemoteNodes: () => [
          {
            id: 'node-win',
            name: 'DESKTOP-WIN',
            url: 'https://192.0.2.10:3443',
            token: 'tok-win',
            insecureTls: true,
            createdAt: '2026-12-09T00:00:00.000Z',
            updatedAt: '2026-12-09T00:00:00.000Z',
          },
          {
            id: 'node-linux',
            name: 'XiaoXin-Linux',
            url: 'http://192.0.2.11:3001',
            token: 'tok-linux',
            insecureTls: false,
            createdAt: '2026-12-09T00:00:00.000Z',
            updatedAt: '2026-12-09T00:00:00.000Z',
          },
        ],
        fetchRemoteNodeAgents: async (node) => {
          if (node.id === 'node-win') {
            return [
              {
                id: '_friday',
                name: remoteWinName,
                role: '总控',
                sessionId: 'sess-win-friday',
                avatarPokemonId: 383,
              },
            ];
          }
          if (node.id === 'node-linux') {
            return [
              {
                id: '_friday',
                name: remoteLinuxName,
                role: '总控',
                sessionId: 'sess-linux-friday',
                avatarPokemonId: 487,
              },
            ];
          }
          return [];
        },
      });

      await service.refreshRemoteAgentAvatars({ force: true });

      // Seed DM channels and a project channel with stale legacy labels ("星期五", "旧名字", "旧会话名").
      repository.upsertChannel({
        id: 'dm:node-win:_friday:sess-win-friday',
        kind: 'dm',
        title: '星期五',
        participants: [
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '老板' },
          {
            key: 'session:node-win:_friday:sess-win-friday',
            kind: 'session',
            nodeId: 'node-win',
            taskId: '_friday',
            sessionId: 'sess-win-friday',
            sessionLabel: '星期五 · 旧名',
            label: '星期五',
          },
        ],
      });
      repository.upsertChannel({
        id: 'dm:node-linux:_friday',
        kind: 'dm',
        title: '星期五',
        participants: [
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '老板' },
          {
            key: 'task:node-linux:_friday',
            kind: 'owner',
            nodeId: 'node-linux',
            taskId: '_friday',
            label: '星期五',
          },
        ],
      });
      repository.upsertChannel({
        id: 'dm:local:eng-1:sess-eng-1',
        kind: 'dm',
        title: '旧员工名',
        participants: [
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '老板' },
          {
            key: 'session:local:task-management:sess-eng-1',
            kind: 'session',
            nodeId: 'local',
            taskId: 'task-management',
            agentId: 'eng-1',
            sessionId: 'sess-eng-1',
            sessionLabel: '旧员工会话',
            label: '旧员工名',
          },
        ],
      });

      const listed1 = service.listChannels().channels;
      const winDm = listed1.find((c) => c.id === 'dm:node-win:_friday:sess-win-friday')!;
      const winParticipant = winDm.participants.find((p) => p.kind !== 'user')!;
      assert.equal(winParticipant.label, '固拉多');
      assert.equal(winParticipant.sessionLabel, '固拉多');
      assert.equal(winParticipant.avatarPokemonId, 383);

      const linuxDm = listed1.find((c) => c.id === 'dm:node-linux:_friday')!;
      const linuxParticipant = linuxDm.participants.find((p) => p.kind !== 'user')!;
      assert.equal(linuxParticipant.label, '骑拉帝纳');
      assert.equal(linuxParticipant.sessionLabel, '骑拉帝纳');
      assert.equal(linuxParticipant.avatarPokemonId, 487);

      const engDm = listed1.find((c) => c.id === 'dm:local:eng-1:sess-eng-1')!;
      const engParticipant = engDm.participants.find((p) => p.kind !== 'user')!;
      assert.equal(engParticipant.label, '杰尼龟前端');
      assert.equal(engParticipant.sessionLabel, '杰尼龟前端');

      // Rename local employee & remote Win coordinator -> listChannels immediately reflects the new authoritative names.
      localAgents[1].name = '水箭龟架构师';
      remoteWinName = '原始固拉多';
      remoteLinuxName = '起源骑拉帝纳';
      await service.refreshRemoteAgentAvatars({ force: true });

      const listed2 = service.listChannels().channels;
      const engAfter = listed2.find((c) => c.id === 'dm:local:eng-1:sess-eng-1')!.participants.find((p) => p.kind !== 'user')!;
      assert.equal(engAfter.label, '水箭龟架构师');
      assert.equal(engAfter.sessionLabel, '水箭龟架构师');

      const winAfter = listed2.find((c) => c.id === 'dm:node-win:_friday:sess-win-friday')!.participants.find((p) => p.kind !== 'user')!;
      assert.equal(winAfter.label, '原始固拉多');
      assert.equal(winAfter.sessionLabel, '原始固拉多');

      // sendMessage without explicit senderName uses authoritative agent.name (never hardcoded "星期五").
      const sentOwner = await service.sendMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'owner',
        taskId: '_friday',
        sessionId: 'sess-mac-friday',
        content: '总控播报测试',
      });
      assert.equal(sentOwner.message.senderName, '阿尔宙斯 · 总控');

      const sentWinOwner = await service.sendMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'owner',
        nodeId: 'node-win',
        taskId: '_friday',
        sessionId: 'sess-win-friday',
        content: 'Win 总控报到',
      });
      assert.equal(sentWinOwner.message.senderName, '原始固拉多');

      const readBack = service.readMessages({ channelId: MAIN_GROUP_CHANNEL_ID }).messages;
      assert.equal(readBack.find((m) => m.id === sentOwner.message.id)?.senderName, '阿尔宙斯 · 总控');
      assert.equal(readBack.find((m) => m.id === sentWinOwner.message.id)?.senderName, '原始固拉多');
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('persists group_messages.agent_id and keeps old-session historical messages & channel lastSenderName synced after session switch and rename', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agent-id-rename-'));
    const { db, repository } = createMemoryRepository();
    try {
      const localAgents = [
        {
          id: 'eng-squirtle',
          nodeId: 'local',
          name: '杰尼龟',
          role: '研发',
          provider: 'agy' as const,
          sessionId: 'sess-gen-1',
          avatarPokemonId: 7,
          workspaceDir: path.join(tmpRoot, 'agents', 'eng-squirtle'),
          launchCwd: path.join(tmpRoot, 'agents', 'eng-squirtle'),
          status: 'active' as const,
          createdAt: '2026-12-09T00:00:00.000Z',
          updatedAt: '2026-12-09T00:00:00.000Z',
        },
      ];
      let currentUserName = '黄皮耗子';

      const service = createGroupChatService({
        repository,
        agentsRepository: {
          listAgents: () => localAgents,
        },
        getUserDisplayName: () => currentUserName,
        getNodeName: () => 'MacBook-Air',
      });

      // 1. Employee sends a message under old session `sess-gen-1` in a project channel.
      const proj = service.ensureProjectGroupChannel({
        projectId: 'proj-evolution',
        projectTitle: '精灵进化',
        members: [
          {
            agentId: 'eng-squirtle',
            taskId: 'proj-evolution',
            sessionId: 'sess-gen-1',
            name: '杰尼龟',
            memberRole: 'member',
            avatarPokemonId: 7,
          },
        ],
      });
      const oldMsg = await service.sendMessage({
        channelId: proj.channel.id,
        senderType: 'member',
        taskId: 'proj-evolution',
        sessionId: 'sess-gen-1',
        content: '旧会话发送的研发汇报',
      });
      assert.equal(oldMsg.message.agentId, 'eng-squirtle');
      assert.equal(oldMsg.message.senderName, '杰尼龟');

      // 2. Employee resets/switches sessionId to `sess-gen-2`, then evolves & renames to `水箭龟` (#9)!
      localAgents[0].sessionId = 'sess-gen-2';
      localAgents[0].name = '水箭龟';
      localAgents[0].avatarPokemonId = 9;

      // 3. Old-session historical message STILL resolves to the latest authoritative name & avatar via persisted `agentId`.
      const historyAfterRename = service.readMessages({ channelId: proj.channel.id }).messages;
      assert.equal(historyAfterRename.length, 1);
      assert.equal(historyAfterRename[0].agentId, 'eng-squirtle');
      assert.equal(historyAfterRename[0].sessionId, 'sess-gen-1');
      assert.equal(historyAfterRename[0].senderName, '水箭龟');
      assert.equal(
        (historyAfterRename[0] as typeof historyAfterRename[0] & { avatarPokemonId?: number }).avatarPokemonId,
        9,
      );

      // 4. Channel summary `lastSenderName` ALSO refreshes to `水箭龟` (even though latest message came from old `sess-gen-1`).
      const projSummary = service.listChannels().channels.find((c) => c.id === proj.channel.id)!;
      assert.equal(projSummary.lastSenderName, '水箭龟');

      // 5. Verify system messages keep their system sender name untouched, and user messages reflect latest userDisplayName.
      const sysChannel = service.ensureProjectGroupChannel({
        projectId: 'proj-sys',
        projectTitle: '系统频道',
        members: [],
      });
      await service.postSystemFallback({
        channelId: sysChannel.channel.id,
        taskId: 'proj-evolution',
        sessionId: 'sess-gen-1',
        content: '系统告警通知',
      });
      const sysSummary = service.listChannels().channels.find((c) => c.id === sysChannel.channel.id)!;
      assert.equal(sysSummary.lastSenderName, '系统兜底播报');

      await service.sendMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'user',
        content: '老板发言',
      });
      currentUserName = '皮卡丘老板';
      const mainSummary = service.listChannels().channels.find((c) => c.id === MAIN_GROUP_CHANNEL_ID)!;
      assert.equal(mainSummary.lastSenderName, '皮卡丘老板');
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('uses workbench_agents as SSOT in listLocalMembers (ignoring stale workbench_task_sessions) and synthesizes project group participants live from workbench_project_members', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-ssot-live-participants-'));
    const db = new Database(':memory:');
    try {
      db.exec(GROUP_TABLES_SQL);
      db.exec('ALTER TABLE group_channels ADD COLUMN project_status TEXT');
      db.exec(`
        CREATE TABLE workbench_agents (
          id TEXT PRIMARY KEY NOT NULL,
          node_id TEXT NOT NULL DEFAULT 'local',
          name TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'general',
          provider TEXT NOT NULL DEFAULT 'agy',
          session_id TEXT,
          avatar_pokemon_id INTEGER,
          exp_tokens INTEGER NOT NULL DEFAULT 0,
          session_token_snapshots_json TEXT NOT NULL DEFAULT '{}',
          everstone INTEGER NOT NULL DEFAULT 0,
          workspace_dir TEXT NOT NULL DEFAULT '',
          launch_cwd TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE workbench_project_members (
          project_node_id TEXT NOT NULL DEFAULT 'local',
          project_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          agent_node_id TEXT NOT NULL DEFAULT 'local',
          member_role TEXT NOT NULL DEFAULT 'member',
          joined_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          unbound_at DATETIME,
          PRIMARY KEY (project_node_id, project_id, agent_node_id, agent_id)
        );
        CREATE TABLE workbench_tasks (
          node_id TEXT NOT NULL DEFAULT 'local',
          id TEXT NOT NULL,
          title TEXT NOT NULL,
          parent_id TEXT,
          status TEXT NOT NULL DEFAULT 'in_progress',
          PRIMARY KEY (node_id, id)
        );
      `);
      const repository = createGroupChatRepository(() => db);
      const agentsRepo = createWorkbenchAgentsRepository(() => db);

      db.prepare("INSERT INTO workbench_tasks (node_id, id, title, status) VALUES ('local', 'proj-ssot', 'SSOT 重构', 'in_progress')").run();
      agentsRepo.createAgent({
        id: 'eng-real',
        name: '卡咪龟',
        role: '工程全栈',
        provider: 'agy',
        sessionId: 'sess-real-1',
        avatarPokemonId: 8,
        workspaceDir: path.join(tmpRoot, 'eng-real'),
        launchCwd: path.join(tmpRoot, 'eng-real'),
      });
      agentsRepo.createAgent({
        id: 'eng-ex',
        name: '已解绑成员',
        role: '工程全栈',
        provider: 'codex',
        sessionId: 'sess-ex-1',
        avatarPokemonId: 25,
        workspaceDir: path.join(tmpRoot, 'eng-ex'),
        launchCwd: path.join(tmpRoot, 'eng-ex'),
      });
      agentsRepo.bindProjectMember({
        projectId: 'proj-ssot',
        agentId: 'eng-real',
        memberRole: 'pm',
      });
      agentsRepo.bindProjectMember({
        projectId: 'proj-ssot',
        agentId: 'eng-ex',
        memberRole: 'member',
      });
      agentsRepo.unbindProjectMember({
        projectId: 'proj-ssot',
        agentId: 'eng-ex',
      });

      const projTaskWithStaleSessions = makeTask('proj-ssot', 'SSOT 重构', [
        { provider: 'agy', id: 'sess-real-1', label: '旧任务会话名' },
        { provider: 'codex', id: 'sess-phantom-stale', label: '僵尸历史会话' },
      ]);

      const service = createGroupChatService({
        repository,
        agentsRepository: agentsRepo,
        getNodeName: () => 'Mac-SSOT',
        tasksService: {
          readTask: async (id) => (id === 'proj-ssot' ? projTaskWithStaleSessions : null),
          listTasksPayload: async () => ({
            workbenchRoot: tmpRoot,
            workbenchProjectId: 'proj-wb',
            tasksRoot: path.join(tmpRoot, 'tasks'),
            tasks: [projTaskWithStaleSessions],
            availableRepos: [],
          }),
        },
        listTaskPtySnapshots: () => [],
        listAllPtySnapshots: () => [],
      });

      // 1. `listLocalMembers` MUST source people strictly from `workbench_agents` and NEVER leak `sess-phantom-stale`.
      const localSnap = await service.listLocalMembers({ includeDone: true });
      assert.equal(localSnap.members.some((m) => m.sessionId === 'sess-phantom-stale'), false);
      const realMember = localSnap.members.find((m) => m.agentId === 'eng-real')!;
      assert.ok(realMember);
      assert.equal(realMember.sessionLabel, '卡咪龟');
      assert.equal(realMember.taskId, 'proj-ssot');
      assert.equal(realMember.taskTitle, 'SSOT 重构');
      assert.equal(realMember.avatarPokemonId, 8);

      // 2. Seed a project channel whose `participants_json` has stale name/avatar/session AND still contains unbound `eng-ex`.
      const staleChannelId = 'project:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      repository.upsertChannel({
        id: staleChannelId,
        kind: 'group',
        title: 'SSOT 重构 · 项目群',
        projectNodeId: 'local',
        projectId: 'proj-ssot',
        projectStatus: 'in_progress',
        participants: [
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
          {
            key: 'session:local:proj-ssot:sess-ancient',
            kind: 'session',
            nodeId: 'local',
            taskId: 'proj-ssot',
            agentId: 'eng-real',
            sessionId: 'sess-ancient',
            label: '杰尼龟旧静态名',
            avatarPokemonId: 7,
            memberRole: 'member',
          },
          {
            key: 'session:local:proj-ssot:sess-ex-1',
            kind: 'session',
            nodeId: 'local',
            taskId: 'proj-ssot',
            agentId: 'eng-ex',
            sessionId: 'sess-ex-1',
            label: '已解绑成员',
            avatarPokemonId: 25,
            memberRole: 'member',
          },
        ],
      });

      // Rename + change sessionId + evolve `eng-real` directly in `workbench_agents` WITHOUT updating `participants_json`.
      agentsRepo.updateAgent('eng-real', {
        name: '水箭龟 · 权威名',
        sessionId: 'sess-real-2',
        avatarPokemonId: 9,
      });

      // `listChannels()`, `getChannelWithLiveParticipants()`, and `resolveLocalProjectChannelState()` ALL reflect live SSOT!
      const listedProj = service.listChannels().channels.find((c) => c.id === staleChannelId)!;
      assert.equal(listedProj.participants.some((p) => p.agentId === 'eng-ex'), false);
      const liveReal = listedProj.participants.find((p) => p.agentId === 'eng-real')!;
      assert.equal(liveReal.label, '水箭龟 · 权威名');
      assert.equal(liveReal.sessionId, 'sess-real-2');
      assert.equal(liveReal.avatarPokemonId, 9);
      assert.equal(liveReal.memberRole, 'pm');

      const syncState = await service.resolveLocalProjectChannelState(repository.getChannelById(staleChannelId)!);
      assert.equal(syncState.isActive, true);
      assert.equal(syncState.channel.participants.some((p) => p.agentId === 'eng-ex'), false);
      assert.equal(syncState.channel.participants.find((p) => p.agentId === 'eng-real')?.label, '水箭龟 · 权威名');
      assert.equal(syncState.channel.participants.find((p) => p.agentId === 'eng-real')?.sessionId, 'sess-real-2');
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('unifies DMs by agentId across session rotations, synthesizes authoritative DM titles, hydrates remote wakeup prompt names, and shows historical members in archived project groups', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v260-line-a-'));
    const db = new Database(':memory:');
    try {
      db.exec(GROUP_TABLES_SQL);
      db.exec('ALTER TABLE group_channels ADD COLUMN project_status TEXT');
      db.exec(`
        CREATE TABLE workbench_agents (
          id TEXT PRIMARY KEY NOT NULL,
          node_id TEXT NOT NULL DEFAULT 'local',
          name TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'general',
          provider TEXT NOT NULL DEFAULT 'agy',
          session_id TEXT,
          avatar_pokemon_id INTEGER,
          exp_tokens INTEGER NOT NULL DEFAULT 0,
          session_token_snapshots_json TEXT NOT NULL DEFAULT '{}',
          everstone INTEGER NOT NULL DEFAULT 0,
          workspace_dir TEXT NOT NULL DEFAULT '',
          launch_cwd TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE workbench_project_members (
          project_node_id TEXT NOT NULL DEFAULT 'local',
          project_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          agent_node_id TEXT NOT NULL DEFAULT 'local',
          member_role TEXT NOT NULL DEFAULT 'member',
          joined_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          unbound_at DATETIME,
          PRIMARY KEY (project_node_id, project_id, agent_node_id, agent_id)
        );
      `);
      const repository = createGroupChatRepository(() => db);
      const agentsRepo = createWorkbenchAgentsRepository(() => db);

      agentsRepo.createAgent({
        id: 'friday-high',
        nodeId: 'local',
        name: '阿尔宙斯',
        role: '总控',
        provider: 'agy',
        sessionId: 'sess-arceus-1',
        avatarPokemonId: 493,
        workspaceDir: path.join(tmpRoot, 'arceus'),
        launchCwd: path.join(tmpRoot, 'arceus'),
      });
      agentsRepo.createAgent({
        id: 'eng-one',
        nodeId: 'local',
        name: '杰尼龟',
        role: '后端',
        provider: 'agy',
        sessionId: 'sess-eng-1',
        avatarPokemonId: 7,
        workspaceDir: path.join(tmpRoot, 'eng-one'),
        launchCwd: path.join(tmpRoot, 'eng-one'),
      });
      agentsRepo.createAgent({
        id: 'retired-pm',
        nodeId: 'local',
        name: '退休乌托邦PM',
        role: 'PM',
        provider: 'agy',
        sessionId: 'sess-retired-pm',
        avatarPokemonId: 150,
        workspaceDir: path.join(tmpRoot, 'retired-pm'),
        launchCwd: path.join(tmpRoot, 'retired-pm'),
        status: 'archived',
      });
      fs.mkdirSync(path.join(tmpRoot, 'arceus'), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'eng-one'), { recursive: true });

      const service = createGroupChatService({
        repository,
        agentsRepository: agentsRepo,
        getNodeId: () => 'local',
        getNodeName: () => 'Mac-Hub',
        getUserDisplayName: () => '黄皮耗子',
        listRemoteNodes: () => [
          {
            id: 'node-win',
            name: 'Win工作机',
            url: 'http://127.0.0.1:9',
            token: 'tok',
            insecureTls: true,
            createdAt: '2026-12-10T00:00:00.000Z',
            updatedAt: '2026-12-10T00:00:00.000Z',
          },
        ],
        fetchRemoteNodeAgents: async () => [
          {
            id: 'friday-desktop-056fdd',
            name: 'Win 工程 4 号',
            role: '工程全栈',
            sessionId: 'sess-win-4',
            avatarPokemonId: 991,
          },
          {
            id: '_friday',
            name: '固拉多',
            role: '总控',
            sessionId: 'sess-groudon',
            avatarPokemonId: 383,
          },
        ],
        tasksService: {
          readTask: async (id) => makeTask(id, id === '_friday' ? '星期五' : id),
        },
      });

      await service.refreshRemoteAgentAvatars({ force: true });

      // 1. DM unification by agentId: toMemberId, toSessionId, toTaskId, and toAgentId all resolve to the SAME `dm:agent:*` channel!
      const dmByMember = await service.ensureDmChannel({ toMemberId: 'local:_friday:sess-arceus-1' });
      const dmByAgent = await service.ensureDmChannel({ toAgentId: 'friday-high' });
      const dmByTask = await service.ensureDmChannel({ toTaskId: '_friday' });
      assert.equal(dmByMember.channel.id, 'dm:agent:local:friday-high__user:local');
      assert.equal(dmByAgent.channel.id, 'dm:agent:local:friday-high__user:local');
      assert.equal(dmByTask.channel.id, 'dm:agent:local:friday-high__user:local');
      assert.equal(dmByMember.channel.title, '黄皮耗子 ↔ 阿尔宙斯');

      // Two-agent DM uses canonical lexicographical `dm:agent:<n1>:<a1>__agent:<n2>:<a2>`!
      const twoAgentDm = await service.sendMessage({
        senderType: 'owner',
        taskId: '_friday',
        sessionId: 'sess-arceus-1',
        toMemberId: 'local:proj-x:sess-eng-1',
        content: '内部单聊按员工 ID 归一',
      });
      assert.equal(twoAgentDm.channelId, 'dm:agent:local:eng-one__agent:local:friday-high');

      // Remote DM title dynamically synthesized with authoritative remote agent name (`黄皮耗子 ↔ 固拉多`)
      repository.upsertChannel({
        id: 'dm:agent:node-win:_friday__user:local',
        kind: 'dm',
        title: '我 ↔ 星期五 · high',
        participants: [
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
          { key: 'agent:node-win:_friday', kind: 'owner', nodeId: 'node-win', taskId: '_friday', agentId: '_friday', label: '星期五 · high' },
        ],
      });
      const remoteDmListed = service.listChannels().channels.find((c) => c.id === 'dm:agent:node-win:_friday__user:local')!;
      assert.equal(remoteDmListed.title, '黄皮耗子 ↔ 固拉多');

      // Rotate `friday-high` sessionId -> DM channel stays unified AND coordinator wakes the NEW session!
      agentsRepo.updateAgent('friday-high', { sessionId: 'sess-arceus-2' });
      const dmAfterRotate = await service.ensureDmChannel({ toMemberId: 'local:_friday:sess-arceus-2' });
      assert.equal(dmAfterRotate.channel.id, 'dm:agent:local:friday-high__user:local');
      assert.equal(dmAfterRotate.created, false);

      const dispatches: DispatchManagedPtyInput[] = [];
      const coordinator = createGroupChatCoordinator({
        workbenchRoot: tmpRoot,
        groupChatService: service,
        agentsRepository: agentsRepo,
        tasksService: {
          readTask: async (id) => makeTask(id, id === '_friday' ? '星期五' : id),
        },
        listTaskPtySnapshots: () => [],
        listAllPtySnapshots: () => [],
        dispatchPty: (input) => {
          dispatches.push(input);
          return {
            status: 'created',
            ptyKey: `pty-${input.taskId}-${input.sessionId ?? 'new'}`,
            sessionId: input.sessionId ?? 'booted-sess',
            provider: input.provider,
            cwd: input.cwd,
          };
        },
        subscribePtyLifecycle: () => () => undefined,
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
      });
      coordinator.start();

      try {
        await service.sendMessage({
          channelId: 'dm:agent:local:friday-high__user:local',
          senderType: 'user',
          content: '换会话后继续单聊',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));
        assert.equal(dispatches.length, 1);
        assert.equal(dispatches[0].sessionId, 'sess-arceus-2');

        // 2. Wakeup prompt member name hydration: raw remote ID `friday-desktop-056fdd` is hydrated to `Win 工程 4 号`!
        const liveProjId = 'project:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
        repository.upsertChannel({
          id: liveProjId,
          kind: 'group',
          title: '跨机项目 · 项目群',
          projectNodeId: 'local',
          projectId: 'proj-cross',
          projectStatus: 'in_progress',
          participants: [
            { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
            {
              key: 'session:local:proj-cross:sess-eng-1',
              kind: 'session',
              nodeId: 'local',
              taskId: 'proj-cross',
              agentId: 'eng-one',
              sessionId: 'sess-eng-1',
              label: 'eng-one',
            },
            {
              key: 'agent:node-win:friday-desktop-056fdd',
              kind: 'task',
              nodeId: 'node-win',
              taskId: 'proj-cross',
              agentId: 'friday-desktop-056fdd',
              label: 'friday-desktop-056fdd',
            },
          ],
        });

        await service.sendMessage({
          channelId: liveProjId,
          senderType: 'user',
          content: '请杰尼龟配合远端同学一起联调',
          mentions: ['agent:local:eng-one'],
        });
        await new Promise((resolve) => setTimeout(resolve, 25));
        assert.equal(dispatches.length, 2);
        assert.ok(dispatches[1].prompt.includes('Win 工程 4 号=`agent:node-win:friday-desktop-056fdd`'));
        assert.equal(dispatches[1].prompt.includes('friday-desktop-056fdd=`agent:node-win:friday-desktop-056fdd`'), false);
        assert.ok(dispatches[1].prompt.includes('杰尼龟=`agent:local:eng-one`'));
      } finally {
        coordinator.stop();
      }

      // 3. Archived project group shows read-only historical members (unbound project members + message speakers)
      //    hydrated with latest authoritative names/avatars, and NEVER wakes agents!
      agentsRepo.bindProjectMember({
        projectNodeId: 'local',
        projectId: 'proj-archived-utopia',
        agentId: 'retired-pm',
        agentNodeId: 'local',
        memberRole: 'pm',
      });
      agentsRepo.unbindProjectMember({
        projectNodeId: 'local',
        projectId: 'proj-archived-utopia',
        agentId: 'retired-pm',
        agentNodeId: 'local',
      });
      const archivedProjChannelId = 'project:99999999-8888-4777-8666-555555555555';
      repository.upsertChannel({
        id: archivedProjChannelId,
        kind: 'group',
        title: '退休乌托邦 · 项目群',
        projectNodeId: 'local',
        projectId: 'proj-archived-utopia',
        projectStatus: 'archived',
        participants: [{ key: 'user:local', kind: 'user', nodeId: 'local', label: '我' }],
      });
      repository.insertMessage({
        channelId: archivedProjChannelId,
        senderType: 'member',
        senderName: '旧名杰尼龟',
        nodeId: 'local',
        nodeName: 'Mac-Hub',
        taskId: 'proj-archived-utopia',
        agentId: 'eng-one',
        sessionId: 'sess-eng-1',
        kind: 'chat',
        content: '历史发言记录',
      });

      const archivedListed = service.listChannels().channels.find((c) => c.id === archivedProjChannelId)!;
      assert.ok(archivedListed);
      assert.equal(archivedListed.participants.some((p) => p.agentId === 'retired-pm' && p.label === '退休乌托邦PM' && p.avatarPokemonId === 150), true);
      assert.equal(archivedListed.participants.some((p) => p.agentId === 'eng-one' && p.label === '杰尼龟' && p.avatarPokemonId === 7), true);

      // Archived project groups strictly never produce wake targets even with historical participants present
      const archivedWakeTargets = resolveProjectGroupWakeTargets({
        message: {
          id: 999,
          msgUid: 'archived-msg-1',
          channelId: archivedProjChannelId,
          senderType: 'user',
          senderName: '黄皮耗子',
          nodeId: 'local',
          nodeName: 'Mac-Hub',
          taskId: null,
          taskTitle: null,
          sessionId: null,
          provider: null,
          kind: 'chat',
          background: null,
          conclusion: null,
          content: '回顾一下历史群',
          artifacts: [],
          mentions: ['agent:local:eng-one'],
          needsUserAttention: false,
          createdAt: '2026-12-10T00:00:00.000Z',
        },
        channel: archivedListed,
        origin: 'local',
        assignedNodeIdOnHub: null,
      });
      assert.deepEqual(archivedWakeTargets, []);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('bounds cursorless initial DM wakeup to recent 10-minute / max-8 window with beforeId history hint while keeping incremental DM wakeups intact', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-dm-window-'));
    const db = new Database(':memory:');
    try {
      db.exec(GROUP_TABLES_SQL);
      db.exec('ALTER TABLE group_channels ADD COLUMN project_status TEXT');
      db.exec(`
        CREATE TABLE workbench_agents (
          id TEXT PRIMARY KEY NOT NULL,
          node_id TEXT NOT NULL DEFAULT 'local',
          name TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'general',
          provider TEXT NOT NULL DEFAULT 'agy',
          session_id TEXT,
          avatar_pokemon_id INTEGER,
          exp_tokens INTEGER NOT NULL DEFAULT 0,
          session_token_snapshots_json TEXT NOT NULL DEFAULT '{}',
          everstone INTEGER NOT NULL DEFAULT 0,
          workspace_dir TEXT NOT NULL DEFAULT '',
          launch_cwd TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
      `);
      const repository = createGroupChatRepository(() => db);
      const agentsRepo = createWorkbenchAgentsRepository(() => db);

      agentsRepo.createAgent({
        id: 'dm-guard-agent-a',
        name: '窗口测试A',
        role: '工程',
        provider: 'agy',
        sessionId: 'sess-dm-a',
      });
      agentsRepo.createAgent({
        id: 'dm-guard-agent-b',
        name: '窗口测试B',
        role: '工程',
        provider: 'agy',
        sessionId: 'sess-dm-b',
      });
      agentsRepo.createAgent({
        id: 'dm-guard-agent-c',
        name: '窗口测试C',
        role: '工程',
        provider: 'agy',
        sessionId: 'sess-dm-c',
      });

      const service = createGroupChatService({
        repository,
        agentsRepository: agentsRepo,
        tasksService: {
          readTask: async (id) => makeTask(id, id),
        },
      });

      const dispatches: DispatchManagedPtyInput[] = [];
      const baseMs = Date.parse('2026-12-10T10:00:00.000Z');
      const coordinator = createGroupChatCoordinator({
        workbenchRoot: tmpRoot,
        groupChatService: service,
        agentsRepository: agentsRepo,
        tasksService: {
          readTask: async (id) => makeTask(id, id),
        },
        listTaskPtySnapshots: () => [],
        listAllPtySnapshots: () => [],
        dispatchPty: (input) => {
          dispatches.push(input);
          return {
            status: 'created',
            ptyKey: `pty-${input.taskId}-${input.sessionId ?? 'new'}`,
            sessionId: input.sessionId ?? 'booted-dm',
            provider: input.provider,
            cwd: input.cwd,
          };
        },
        subscribePtyLifecycle: () => () => undefined,
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
        now: () => baseMs,
      });

      // Case 1: Time-window truncation (12 stale messages > 10 min old + 2 recent messages within 10 min)
      const chA = 'dm:agent:local:dm-guard-agent-a__user:local';
      repository.upsertChannel({
        id: chA,
        kind: 'dm',
        title: '我 ↔ 窗口测试A',
        participants: [
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
          {
            key: 'agent:local:dm-guard-agent-a',
            kind: 'task',
            nodeId: 'local',
            taskId: 'dm-guard-agent-a',
            agentId: 'dm-guard-agent-a',
            sessionId: 'sess-dm-a',
            label: '窗口测试A',
          },
        ],
      });
      for (let i = 1; i <= 12; i += 1) {
        repository.insertMessage({
          channelId: chA,
          senderType: 'user',
          senderName: '黄皮耗子',
          kind: 'chat',
          content: `陈年旧消息-${i}`,
          createdAt: new Date(baseMs - (60 - i) * 60_000).toISOString(),
        });
      }
      const recentA1 = repository.insertMessage({
        channelId: chA,
        senderType: 'user',
        senderName: '黄皮耗子',
        kind: 'chat',
        content: '刚刚触发-1',
        createdAt: new Date(baseMs - 4 * 60_000).toISOString(),
      }).message;
      const recentA2 = repository.insertMessage({
        channelId: chA,
        senderType: 'user',
        senderName: '黄皮耗子',
        kind: 'chat',
        content: '刚刚触发-2',
        createdAt: new Date(baseMs).toISOString(),
      }).message;

      const resA = await coordinator.flushTaskWakeup('dm-guard-agent-a', chA, 'sess-dm-a', 'dm-guard-agent-a');
      assert.equal(resA.status, 'dispatched');
      assert.equal(resA.deliveredCount, 2);
      assert.equal(resA.maxMessageId, recentA2.id);
      assert.equal(dispatches.length, 1);
      assert.ok(dispatches[0].prompt.includes('刚刚触发-1'));
      assert.ok(dispatches[0].prompt.includes('刚刚触发-2'));
      assert.equal(dispatches[0].prompt.includes('陈年旧消息-12'), false);
      assert.ok(dispatches[0].prompt.includes('read_group_messages'));
      assert.ok(dispatches[0].prompt.includes(`channelId="${chA}"`));
      assert.ok(dispatches[0].prompt.includes(`beforeId=${recentA1.id}`));
      assert.ok(dispatches[0].prompt.includes('limit=15'));
      assert.equal(
        repository.getCursor('session:local:dm-guard-agent-a:sess-dm-a', chA).lastMessageId,
        recentA2.id,
      );

      // Incremental wakeup AFTER cursor is established (`lastMessageId > 0`) MUST NOT truncate
      // even when > 8 unread messages span > 10 minutes!
      for (let i = 1; i <= 10; i += 1) {
        repository.insertMessage({
          channelId: chA,
          senderType: 'user',
          senderName: '黄皮耗子',
          kind: 'chat',
          content: `增量单聊消息-${i}`,
          createdAt: new Date(baseMs + i * 20 * 60_000).toISOString(),
        });
      }
      const resAInc = await coordinator.flushTaskWakeup('dm-guard-agent-a', chA, 'sess-dm-a', 'dm-guard-agent-a');
      assert.equal(resAInc.status, 'dispatched');
      assert.equal(resAInc.deliveredCount, 10);
      assert.equal(dispatches.length, 2);
      assert.ok(dispatches[1].prompt.includes('增量单聊消息-1'));
      assert.ok(dispatches[1].prompt.includes('增量单聊消息-10'));
      assert.equal(dispatches[1].prompt.includes('beforeId='), false);

      // Case 2: Count cap (12 messages all within 3 minutes -> cap to latest 8 + beforeId hint)
      const chB = 'dm:agent:local:dm-guard-agent-b__user:local';
      repository.upsertChannel({
        id: chB,
        kind: 'dm',
        title: '我 ↔ 窗口测试B',
        participants: [
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
          {
            key: 'agent:local:dm-guard-agent-b',
            kind: 'task',
            nodeId: 'local',
            taskId: 'dm-guard-agent-b',
            agentId: 'dm-guard-agent-b',
            sessionId: 'sess-dm-b',
            label: '窗口测试B',
          },
        ],
      });
      const bMsgs: GroupMessageRecord[] = [];
      for (let i = 1; i <= 12; i += 1) {
        bMsgs.push(
          repository.insertMessage({
            channelId: chB,
            senderType: 'user',
            senderName: '黄皮耗子',
            kind: 'chat',
            content: `高频连发-${i}`,
            createdAt: new Date(baseMs - (12 - i) * 10_000).toISOString(),
          }).message,
        );
      }
      const resB = await coordinator.flushTaskWakeup('dm-guard-agent-b', chB, 'sess-dm-b', 'dm-guard-agent-b');
      assert.equal(resB.status, 'dispatched');
      assert.equal(resB.deliveredCount, 8);
      assert.equal(resB.maxMessageId, bMsgs[11].id);
      assert.equal(dispatches[2].prompt.includes('高频连发-4'), false);
      assert.ok(dispatches[2].prompt.includes('高频连发-5'));
      assert.ok(dispatches[2].prompt.includes('高频连发-12'));
      assert.ok(dispatches[2].prompt.includes(`beforeId=${bMsgs[4].id}`));
      assert.ok(dispatches[2].prompt.includes('limit=15'));

      // Case 3: Minimum 1-message guarantee (all messages spaced 30 min apart -> keep latest 1 + beforeId hint)
      const chC = 'dm:agent:local:dm-guard-agent-c__user:local';
      repository.upsertChannel({
        id: chC,
        kind: 'dm',
        title: '我 ↔ 窗口测试C',
        participants: [
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
          {
            key: 'agent:local:dm-guard-agent-c',
            kind: 'task',
            nodeId: 'local',
            taskId: 'dm-guard-agent-c',
            agentId: 'dm-guard-agent-c',
            sessionId: 'sess-dm-c',
            label: '窗口测试C',
          },
        ],
      });
      const cMsgs: GroupMessageRecord[] = [];
      for (let i = 1; i <= 5; i += 1) {
        cMsgs.push(
          repository.insertMessage({
            channelId: chC,
            senderType: 'user',
            senderName: '黄皮耗子',
            kind: 'chat',
            content: `稀疏历史-${i}`,
            createdAt: new Date(baseMs - (5 - i) * 30 * 60_000).toISOString(),
          }).message,
        );
      }
      const resC = await coordinator.flushTaskWakeup('dm-guard-agent-c', chC, 'sess-dm-c', 'dm-guard-agent-c');
      assert.equal(resC.status, 'dispatched');
      assert.equal(resC.deliveredCount, 1);
      assert.equal(resC.maxMessageId, cMsgs[4].id);
      assert.equal(dispatches[3].prompt.includes('稀疏历史-4'), false);
      assert.ok(dispatches[3].prompt.includes('稀疏历史-5'));
      assert.ok(dispatches[3].prompt.includes(`beforeId=${cMsgs[4].id}`));

      // Direct unit check for `buildDmWakeupPrompt({ hasEarlierHistory: true })` without explicit count
      const hintOnlyPrompt = buildDmWakeupPrompt({
        channelId: chC,
        targetTaskId: 'dm-guard-agent-c',
        targetSessionId: 'sess-dm-c',
        messages: [cMsgs[4]],
        hasEarlierHistory: true,
        nowMs: baseMs,
      });
      assert.ok(hintOnlyPrompt.includes('read_group_messages'));
      assert.ok(hintOnlyPrompt.includes(`beforeId=${cMsgs[4].id}`));
      assert.ok(hintOnlyPrompt.includes('limit=15'));
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('reuses browser-opened untagged Claude PTY and resolves provider from workbench_agents / sessions SSOT when _friday task.sessions is empty (never falls back to agy)', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-claude-p0-wakeup-'));
    const { db, repository } = createMemoryRepository();
    const dispatches: Array<{ taskId: string; provider: string; sessionId?: string }> = [];
    const seenKnownSessions: Array<Array<{ id: string; provider: string }>> = [];

    const giratinaSessionId = 'sess-giratina-claude-001';
    const giratinaAgent = {
      id: '_friday',
      nodeId: 'local',
      name: '骑拉帝纳',
      role: '总控',
      provider: 'claude',
      sessionId: giratinaSessionId,
      avatarPokemonId: 487,
      workspaceDir: path.join(tmpRoot, 'agents', '_friday'),
      launchCwd: tmpRoot,
      status: 'active',
    };

    let liveSnapshots: Array<{
      ptyKey: string;
      taskId?: string;
      provider: string;
      sessionId?: string;
      alive: boolean;
      busy: boolean;
      state: 'idle' | 'running' | 'exited';
      userTypingActive: boolean;
      externalLockDetected: boolean;
      recentOutput: string;
    }> = [];

    try {
      const service = createGroupChatService({
        repository,
        workbenchRoot: tmpRoot,
        agentsRepository: {
          listAgents: () => [giratinaAgent] as never,
        },
      });

      const dmChannel = repository.upsertChannel({
        id: 'dm:agent:local:_friday__user:local',
        kind: 'dm',
        title: '我 ↔ 骑拉帝纳',
        participants: [
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
          {
            key: 'agent:local:_friday',
            kind: 'owner',
            nodeId: 'local',
            taskId: '_friday',
            agentId: '_friday',
            sessionId: giratinaSessionId,
            label: '骑拉帝纳',
          },
        ],
      }).channel;

      const coordinator = createGroupChatCoordinator({
        workbenchRoot: tmpRoot,
        groupChatService: service,
        tasksService: {
          // Simulates v2.6.0+ post-cleanup `_friday` task existing on disk with empty `sessions: []`.
          readTask: async (id) => (id === '_friday'
            ? ({
                id: '_friday',
                title: '星期五',
                status: 'in_progress',
                priority: 'medium',
                repos: [],
                sessions: [],
                createdAt: '2026-12-10T00:00:00.000Z',
                updatedAt: '2026-12-10T00:00:00.000Z',
                checklist: { done: 0, total: 0 },
                taskDir: path.join(tmpRoot, 'tasks', '_friday'),
                readmePath: path.join(tmpRoot, 'tasks', '_friday', 'AGENTS.md'),
                files: [],
              } as never)
            : null),
        },
        agentsRepository: {
          getAgent: (id) => (id === giratinaAgent.id ? (giratinaAgent as never) : null),
          listAgents: () => [giratinaAgent as never],
          updateAgent: () => giratinaAgent as never,
        },
        listTaskPtySnapshots: (_taskId, knownSessions) => {
          seenKnownSessions.push(knownSessions.map((s) => ({ id: s.id, provider: s.provider })));
          // Simulates a browser-opened Claude terminal that does NOT carry a `taskId` tag.
          return [];
        },
        listAllPtySnapshots: () => liveSnapshots as never,
        resolveSessionProvider: (sid) => (sid === 'sess-orphan-claude-db' ? 'claude' : null),
        dispatchPty: (input) => {
          dispatches.push({
            taskId: input.taskId,
            provider: input.provider,
            sessionId: input.sessionId,
          });
          return {
            status: 'reused',
            ptyKey: `${input.provider}:${input.sessionId ?? 'new'}`,
            provider: input.provider,
            sessionId: input.sessionId ?? null,
            cwd: input.cwd,
          };
        },
        deliveryConfirmDelayMs: 0,
      });

      // Case 1: Live browser-opened Claude PTY (untagged with taskId) + cleanAgentId omitted ->
      //         MUST match live Claude PTY, pass Claude into knownSessions, and dispatch as `'claude'` (NEVER `'agy'`).
      liveSnapshots = [
        {
          ptyKey: `claude:${giratinaSessionId}`,
          taskId: undefined,
          provider: 'claude',
          sessionId: giratinaSessionId,
          alive: true,
          busy: false,
          state: 'idle',
          userTypingActive: false,
          externalLockDetected: false,
          recentOutput: '',
        },
      ];
      repository.insertMessage({
        channelId: dmChannel.id,
        senderType: 'user',
        senderName: '黄皮耗子',
        kind: 'chat',
        content: '骑拉帝纳收到吗（活终端复用测试）',
      });
      const resLive = await coordinator.flushTaskWakeup('_friday', dmChannel.id, giratinaSessionId);
      assert.equal(resLive.status, 'dispatched');
      assert.equal(dispatches[0]?.provider, 'claude');
      assert.equal(dispatches[0]?.sessionId, giratinaSessionId);
      assert.ok(
        seenKnownSessions[0]?.some((s) => s.id === giratinaSessionId && s.provider === 'claude'),
        'knownSessions must include agentRecord session even when _friday task exists with sessions=[]',
      );

      // Case 2: Browser-opened untagged Claude PTY is busy -> must defer as `queued_busy` rather than spawning a second process.
      liveSnapshots[0]!.busy = true;
      liveSnapshots[0]!.state = 'running';
      repository.insertMessage({
        channelId: dmChannel.id,
        senderType: 'user',
        senderName: '黄皮耗子',
        kind: 'chat',
        content: '终端忙碌期间的新消息',
      });
      const resBusy = await coordinator.flushTaskWakeup('_friday', dmChannel.id, giratinaSessionId);
      assert.equal(resBusy.status, 'queued_busy');
      assert.equal(dispatches.length, 1);

      // Case 3: No live PTY at all, and BOTH cleanAgentId & pinnedSessionId omitted (taskId === '_friday') ->
      //         resolves local coordinator from workbench_agents SSOT and cold-resumes with provider='claude' (NEVER 'agy').
      liveSnapshots = [];
      repository.insertMessage({
        channelId: dmChannel.id,
        senderType: 'user',
        senderName: '黄皮耗子',
        kind: 'chat',
        content: '冷唤醒总控测试',
      });
      const resCold = await coordinator.flushTaskWakeup('_friday', dmChannel.id);
      assert.equal(resCold.status, 'dispatched');
      assert.equal(dispatches[1]?.provider, 'claude');
      assert.equal(dispatches[1]?.sessionId, giratinaSessionId);

      // Case 4: No live PTY and no matching workbench_agents entry for an orphan session ->
      //         resolves provider='claude' from SQLite sessions table fallback (NEVER 'agy').
      const orphanDm = repository.upsertChannel({
        id: 'dm:session:local:_friday:sess-orphan-claude-db__user:local',
        kind: 'dm',
        title: '我 ↔ 孤儿 Claude 会话',
        participants: [
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '我' },
          {
            key: 'session:local:_friday:sess-orphan-claude-db',
            kind: 'session',
            nodeId: 'local',
            taskId: '_friday',
            sessionId: 'sess-orphan-claude-db',
            label: '孤儿 Claude 会话',
          },
        ],
      }).channel;
      repository.insertMessage({
        channelId: orphanDm.id,
        senderType: 'user',
        senderName: '黄皮耗子',
        kind: 'chat',
        content: 'SQLite sessions 表兜底 provider 测试',
      });
      const resDbFallback = await coordinator.flushTaskWakeup('_friday', orphanDm.id, 'sess-orphan-claude-db');
      assert.equal(resDbFallback.status, 'dispatched');
      assert.equal(dispatches[2]?.provider, 'claude');
      assert.equal(dispatches[2]?.sessionId, 'sess-orphan-claude-db');
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('suppresses wakeups for isReplay:true messages across Main Group / Project Group / DM and prevents replayed history from spilling into subsequent real-time wakeups', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-replay-guard-'));
    const { db, repository } = createMemoryRepository();
    const dispatches: Array<{ taskId: string; sessionId?: string; prompt: string }> = [];

    const coordAgent = {
      id: '_friday',
      nodeId: 'local',
      name: '骑拉帝纳',
      role: '总控',
      provider: 'claude',
      sessionId: 'sess-coord-replay',
      avatarPokemonId: 487,
      workspaceDir: path.join(tmpRoot, 'agents', '_friday'),
      launchCwd: tmpRoot,
      status: 'active',
    };
    const workerAgent = {
      id: 'win-qa-1',
      nodeId: 'local',
      name: 'Win 验收 1 号',
      role: '项目验收',
      provider: 'codex',
      sessionId: 'sess-qa-replay',
      avatarPokemonId: 196,
      workspaceDir: path.join(tmpRoot, 'agents', 'win-qa-1'),
      launchCwd: tmpRoot,
      status: 'active',
    };

    try {
      const service = createGroupChatService({
        repository,
        workbenchRoot: tmpRoot,
        agentsRepository: {
          listAgents: () => [coordAgent, workerAgent] as never,
        },
      });

      const projChannel = repository.upsertChannel({
        id: 'project:22222222-2222-4222-8222-222222222222',
        kind: 'group',
        title: '历史防唤醒测试项目 · 项目群',
        projectNodeId: 'local',
        projectId: 'proj-replay',
        participants: [
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
          {
            key: 'session:local:proj-replay:sess-qa-replay',
            kind: 'session',
            nodeId: 'local',
            taskId: 'proj-replay',
            agentId: 'win-qa-1',
            sessionId: 'sess-qa-replay',
            memberRole: 'pm',
            label: 'Win 验收 1 号',
          },
        ],
      }).channel;

      const dmChannel = repository.upsertChannel({
        id: 'dm:agent:local:win-qa-1__user:local',
        kind: 'dm',
        title: '我 ↔ Win 验收 1 号',
        participants: [
          { key: 'user:local', kind: 'user', nodeId: 'local', label: '黄皮耗子' },
          {
            key: 'agent:local:win-qa-1',
            kind: 'task',
            nodeId: 'local',
            taskId: 'win-qa-1',
            agentId: 'win-qa-1',
            sessionId: 'sess-qa-replay',
            label: 'Win 验收 1 号',
          },
        ],
      }).channel;

      const coordinator = createGroupChatCoordinator({
        workbenchRoot: tmpRoot,
        groupChatService: service,
        tasksService: {
          readTask: async (id) => ({
            id,
            title: id,
            status: 'in_progress',
            priority: 'medium',
            repos: [],
            sessions: [],
            createdAt: '2026-12-08T00:00:00.000Z',
            updatedAt: '2026-12-08T00:00:00.000Z',
            checklist: { done: 0, total: 0 },
            taskDir: path.join(tmpRoot, 'tasks', id),
            readmePath: path.join(tmpRoot, 'tasks', id, 'AGENTS.md'),
            files: [],
          } as never),
        },
        agentsRepository: {
          getAgent: (id) => ([coordAgent, workerAgent].find((a) => a.id === id) as never) ?? null,
          listAgents: () => [coordAgent, workerAgent] as never,
          updateAgent: (id) => ([coordAgent, workerAgent].find((a) => a.id === id) as never) ?? null,
        },
        listTaskPtySnapshots: () => [],
        listAllPtySnapshots: () => [],
        dispatchPty: (input) => {
          dispatches.push({
            taskId: input.taskId,
            sessionId: input.sessionId,
            prompt: input.prompt,
          });
          return {
            status: 'created',
            ptyKey: `${input.provider}:${input.sessionId ?? 'new'}`,
            provider: input.provider,
            sessionId: input.sessionId ?? null,
            cwd: input.cwd,
          };
        },
        wakeupDebounceMs: 10,
        pollIntervalMs: 0,
        deliveryConfirmDelayMs: 0,
      });

      coordinator.start();
      try {
        const twoDaysAgoIso = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
        const nowIso = new Date().toISOString();

        // Seed existing cursor for DM (simulating an agent that had previously read up to message #1 before a restart).
        const initialDmSeed = repository.insertMessage({
          channelId: dmChannel.id,
          senderType: 'user',
          senderName: '黄皮耗子',
          kind: 'chat',
          content: '昨天已处理完的消息',
          createdAt: nowIso,
        }).message;
        repository.setCursor('session:local:win-qa-1:sess-qa-replay', initialDmSeed.id, dmChannel.id);

        // Also seed an already-persisted pre-cursor historical row (e.g. replayed before a later restart).
        repository.insertMessage({
          channelId: dmChannel.id,
          senderType: 'user',
          senderName: '黄皮耗子',
          kind: 'chat',
          content: '两天前重启前遗留的历史回放消息',
          createdAt: twoDaysAgoIso,
        });

        // 1. Ingest `isReplay: true` messages across Main Group, Project Group, and DM -> MUST wake NOBODY!
        service.ingestRemoteMessage({
          direction: 'downstream',
          sourceNodeId: 'node-mac',
          sourceNodeName: 'MacBook',
          isReplay: true,
          mentionsNormalizedToLocal: true,
          perspectiveNormalizedToLocal: true,
          message: {
            id: 9001,
            msgUid: 'replay-main-1',
            channelId: 'group',
            senderType: 'user',
            senderName: '黄皮耗子',
            nodeId: 'node-mac',
            nodeName: 'MacBook',
            taskId: null,
            taskTitle: null,
            agentId: null,
            sessionId: null,
            provider: null,
            kind: 'chat',
            background: null,
            conclusion: null,
            content: '总群两天前历史回放 @骑拉帝纳',
            artifacts: [],
            attachments: [],
            mentions: ['agent:local:_friday'],
            needsUserAttention: false,
            createdAt: twoDaysAgoIso,
          },
        });

        service.ingestRemoteMessage({
          direction: 'downstream',
          sourceNodeId: 'node-mac',
          sourceNodeName: 'MacBook',
          isReplay: true,
          mentionsNormalizedToLocal: true,
          perspectiveNormalizedToLocal: true,
          channel: projChannel,
          message: {
            id: 9002,
            msgUid: 'replay-proj-1',
            channelId: projChannel.id,
            senderType: 'user',
            senderName: '黄皮耗子',
            nodeId: 'node-mac',
            nodeName: 'MacBook',
            taskId: null,
            taskTitle: null,
            agentId: null,
            sessionId: null,
            provider: null,
            kind: 'chat',
            background: null,
            conclusion: null,
            content: '项目群两天前历史回放 @Win 验收 1 号',
            artifacts: [],
            attachments: [],
            mentions: ['agent:local:win-qa-1'],
            needsUserAttention: false,
            createdAt: twoDaysAgoIso,
          },
        });

        service.ingestRemoteMessage({
          direction: 'downstream',
          sourceNodeId: 'node-mac',
          sourceNodeName: 'MacBook',
          isReplay: true,
          mentionsNormalizedToLocal: true,
          perspectiveNormalizedToLocal: true,
          channel: dmChannel,
          message: {
            id: 9003,
            msgUid: 'replay-dm-1',
            channelId: dmChannel.id,
            senderType: 'user',
            senderName: '黄皮耗子',
            nodeId: 'node-mac',
            nodeName: 'MacBook',
            taskId: null,
            taskTitle: null,
            agentId: null,
            sessionId: null,
            provider: null,
            kind: 'chat',
            background: null,
            conclusion: null,
            content: '单聊两天前历史回放',
            artifacts: [],
            attachments: [],
            mentions: [],
            needsUserAttention: false,
            createdAt: twoDaysAgoIso,
          },
        });

        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(dispatches.length, 0, 'isReplay:true messages must never wake Main Group, Project Group, or DM');

        // 2. Subsequent real-time (`isReplay: false`) messages wake normally and NEVER spill replayed history!
        service.ingestRemoteMessage({
          direction: 'downstream',
          sourceNodeId: 'node-mac',
          sourceNodeName: 'MacBook',
          isReplay: false,
          mentionsNormalizedToLocal: true,
          perspectiveNormalizedToLocal: true,
          message: {
            id: 9010,
            msgUid: 'live-main-1',
            channelId: 'group',
            senderType: 'user',
            senderName: '黄皮耗子',
            nodeId: 'node-mac',
            nodeName: 'MacBook',
            taskId: null,
            taskTitle: null,
            agentId: null,
            sessionId: null,
            provider: null,
            kind: 'chat',
            background: null,
            conclusion: null,
            content: '总群实时新消息 @骑拉帝纳',
            artifacts: [],
            attachments: [],
            mentions: ['agent:local:_friday'],
            needsUserAttention: false,
            createdAt: new Date().toISOString(),
          },
        });

        service.ingestRemoteMessage({
          direction: 'downstream',
          sourceNodeId: 'node-mac',
          sourceNodeName: 'MacBook',
          isReplay: false,
          mentionsNormalizedToLocal: true,
          perspectiveNormalizedToLocal: true,
          channel: projChannel,
          message: {
            id: 9011,
            msgUid: 'live-proj-1',
            channelId: projChannel.id,
            senderType: 'user',
            senderName: '黄皮耗子',
            nodeId: 'node-mac',
            nodeName: 'MacBook',
            taskId: null,
            taskTitle: null,
            agentId: null,
            sessionId: null,
            provider: null,
            kind: 'chat',
            background: null,
            conclusion: null,
            content: '项目群实时新消息 @Win 验收 1 号',
            artifacts: [],
            attachments: [],
            mentions: ['agent:local:win-qa-1'],
            needsUserAttention: false,
            createdAt: new Date().toISOString(),
          },
        });

        service.ingestRemoteMessage({
          direction: 'downstream',
          sourceNodeId: 'node-mac',
          sourceNodeName: 'MacBook',
          isReplay: false,
          mentionsNormalizedToLocal: true,
          perspectiveNormalizedToLocal: true,
          channel: dmChannel,
          message: {
            id: 9012,
            msgUid: 'live-dm-1',
            channelId: dmChannel.id,
            senderType: 'user',
            senderName: '黄皮耗子',
            nodeId: 'node-mac',
            nodeName: 'MacBook',
            taskId: null,
            taskTitle: null,
            agentId: null,
            sessionId: null,
            provider: null,
            kind: 'chat',
            background: null,
            conclusion: null,
            content: '单聊实时新消息',
            artifacts: [],
            attachments: [],
            mentions: [],
            needsUserAttention: false,
            createdAt: new Date().toISOString(),
          },
        });

        await new Promise((resolve) => setTimeout(resolve, 120));
        assert.equal(dispatches.length, 3);

        const mainDispatch = dispatches.find((d) => d.prompt.includes('总群实时新消息'));
        const projDispatch = dispatches.find((d) => d.prompt.includes('项目群实时新消息'));
        const dmDispatch = dispatches.find((d) => d.prompt.includes('单聊实时新消息'));
        assert.ok(mainDispatch, 'Main Group live message must wake coordinator');
        assert.ok(projDispatch, 'Project Group live message must wake worker');
        assert.ok(dmDispatch, 'DM live message must wake worker');

        assert.equal(mainDispatch.prompt.includes('总群两天前历史回放'), false);
        assert.equal(projDispatch.prompt.includes('项目群两天前历史回放'), false);
        assert.equal(dmDispatch.prompt.includes('单聊两天前历史回放'), false);
        assert.equal(dmDispatch.prompt.includes('两天前重启前遗留的历史回放消息'), false);
      } finally {
        coordinator.stop();
      }
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
