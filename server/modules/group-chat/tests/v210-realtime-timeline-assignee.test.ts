import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import { WebSocketServer } from 'ws';

import { createAgentsService } from '@/modules/agents/index.js';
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
import { createDeliveryConfirmationManager } from '@/modules/group-chat/delivery-confirmation.js';
import {
  buildDmChannelId,
  createGroupChatService,
  createGroupChatSyncManager,
  MAIN_GROUP_CHANNEL_ID,
  USER_READER_ID,
} from '@/modules/group-chat/index.js';
import { createSyncRepository, createSyncService } from '@/modules/sync/index.js';
import { createTasksService } from '@/modules/tasks/index.js';
import { WS_OPEN_STATE, type ManagedPtyStatusSnapshot } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';

function createTestDb(peerId = 'node-self') {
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
  const groupRepo = createGroupChatRepository(() => db);
  const agentsRepo = createWorkbenchAgentsRepository(() => db);
  const tasksRepo = createWorkbenchTasksRepository(() => db);
  const syncRepo = createSyncRepository(() => db);
  const syncService = createSyncService({
    getSelfPeerId: () => peerId,
    repository: syncRepo,
  });
  return {
    db,
    peerId,
    groupRepo,
    agentsRepo,
    tasksRepo,
    syncRepo,
    syncService,
  };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.ok(predicate(), `Timed out waiting for condition after ${timeoutMs}ms`);
}

function createMockWsClient() {
  const sent: Array<Record<string, unknown>> = [];
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  return {
    readyState: WS_OPEN_STATE,
    sent,
    send(data: string) {
      sent.push(JSON.parse(data) as Record<string, unknown>);
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    close() {
      for (const fn of listeners.get('close') ?? []) fn();
    },
  };
}

describe('v3.0.0 Track 1 backend sweep (B04/B05/B06/B07/B08/B12/B17/R02/B25/B27)', () => {
  it('B04: local agent create/update/archive/delete emits sync_ops and broadcasts sync_delta(agent) over /ws/group', async () => {
    const { db, groupRepo, agentsRepo, tasksRepo, syncService } = createTestDb('peer-b04');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-b04-'));
    try {
      const groupService = createGroupChatService({
        repository: groupRepo,
        agentsRepository: agentsRepo,
        syncService,
        getNodeId: () => 'peer-b04',
      });
      const wsClient = createMockWsClient();
      groupService.handleWebSocketConnection(wsClient);

      const agentsService = createAgentsService({
        workbenchRoot: tmpRoot,
        agentsRepository: agentsRepo,
        tasksRepository: tasksRepo,
        syncService,
      });

      const created = await agentsService.createAgent({
        id: 'agent-b04',
        name: '小火龙',
        isCoordinator: false,
        skipSessionBootstrap: true,
      });
      await agentsService.updateAgent(created.id, { name: '火恐龙' });
      await agentsService.updateAgent(created.id, { status: 'archived' });
      await agentsService.deleteAgent(created.id);

      const deltaFrames = wsClient.sent.filter(
        (f) => f.type === 'sync_delta' && Array.isArray(f.domains) && f.domains.includes('agent'),
      );
      assert.equal(deltaFrames.length, 4);
      wsClient.close();
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('B05/B08: collectLocalMembersSnapshot merges live PTY by agentId without bare-taskId ghosts, and archive/delete stops live PTYs', async () => {
    const { db, groupRepo, agentsRepo, tasksRepo } = createTestDb();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-b05-b08-'));
    try {
      const stoppedCalls: Array<{ agentId: string; sessionId?: string | null; provider?: string | null }> = [];
      const agentsService = createAgentsService({
        workbenchRoot: tmpRoot,
        agentsRepository: agentsRepo,
        tasksRepository: tasksRepo,
        stopManagedPtysForAgent: (input) => {
          stoppedCalls.push(input);
          return { stoppedCount: 1, ptyKeys: [`pty-${input.agentId}`] };
        },
      });

      await agentsService.createAgent({
        id: 'eng-active',
        name: '工程 1 号',
        isCoordinator: false,
        provider: 'claude',
        skipSessionBootstrap: true,
      });
      await agentsService.createAgent({
        id: 'eng-to-archive',
        name: '临时工',
        isCoordinator: false,
        provider: 'codex',
        sessionId: 'sess-temp-1',
        skipSessionBootstrap: true,
      });

      const liveSnapshots: ManagedPtyStatusSnapshot[] = [
        // Live PTY tagged with active agentId (no sessionId yet) -> merges onto eng-active, no ghost!
        {
          taskId: 'proj-alpha',
          agentId: 'eng-active',
          provider: 'claude',
          sessionId: null,
          ptyKey: 'pty-eng-active',
          cwd: tmpRoot,
          alive: true,
          attachedClients: 0,
          busy: true,
          state: 'running',
          turnCompleted: null,
          recentOutput: '',
          lastOutputAt: null,
          lastDispatchedAt: null,
          userTypingActive: false,
          externalLockDetected: false,
          agySummary: null,
        },
        // Unbound bare project-ID PTY with NO agentId -> MUST NOT materialize a ghost member!
        {
          taskId: 'proj-ghost',
          agentId: null,
          provider: 'claude',
          sessionId: null,
          ptyKey: 'pty-proj-ghost',
          cwd: tmpRoot,
          alive: true,
          attachedClients: 0,
          busy: false,
          state: 'idle',
          turnCompleted: null,
          recentOutput: '',
          lastOutputAt: null,
          lastDispatchedAt: null,
          userTypingActive: false,
          externalLockDetected: false,
          agySummary: null,
        },
        // Residual live PTY belonging to eng-to-archive
        {
          taskId: 'proj-alpha',
          agentId: 'eng-to-archive',
          provider: 'codex',
          sessionId: 'sess-temp-1',
          ptyKey: 'pty-eng-archive',
          cwd: tmpRoot,
          alive: true,
          attachedClients: 0,
          busy: false,
          state: 'idle',
          turnCompleted: null,
          recentOutput: '',
          lastOutputAt: null,
          lastDispatchedAt: null,
          userTypingActive: false,
          externalLockDetected: false,
          agySummary: null,
        },
      ];

      const groupService = createGroupChatService({
        repository: groupRepo,
        agentsRepository: agentsRepo,
        listAllPtySnapshots: () => liveSnapshots,
        listTaskPtySnapshots: () => [],
      });

      // Archive eng-to-archive -> triggers stopManagedPtysForAgent immediately.
      await agentsService.updateAgent('eng-to-archive', { status: 'archived' });
      assert.equal(stoppedCalls.length, 1);
      assert.equal(stoppedCalls[0].agentId, 'eng-to-archive');
      assert.equal(stoppedCalls[0].sessionId, 'sess-temp-1');

      // Even if a residual PTY snapshot lingers, collectLocalMembersSnapshot MUST exclude archived agent AND bare-taskId ghost!
      const membersSnap = await groupService.collectLocalMembersSnapshot({ includeDone: true });
      assert.deepEqual(
        membersSnap.members.map((m) => ({ agentId: m.agentId, alive: m.alive, ptyKey: m.ptyKey })),
        [{ agentId: 'eng-active', alive: true, ptyKey: 'pty-eng-active' }],
      );

      // Delete eng-to-archive -> also invokes stopManagedPtysForAgent.
      await agentsService.deleteAgent('eng-to-archive');
      assert.equal(stoppedCalls.length, 2);
      assert.equal(stoppedCalls[1].agentId, 'eng-to-archive');

      // Even after deletion, its residual tagged PTY still never re-appears as a ghost member!
      const afterDeleteSnap = await groupService.collectLocalMembersSnapshot({ includeDone: true });
      assert.deepEqual(
        afterDeleteSnap.members.map((m) => m.agentId),
        ['eng-active'],
      );
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('B07: 3-node out-of-order replay produces identical message timeline, beforeCursor pagination, and lastMessagePreview', () => {
    const nodeA = createTestDb('peer-a');
    const nodeB = createTestDb('peer-b');
    const nodeC = createTestDb('peer-c');
    try {
      const m1 = {
        msgUid: 'uid-001',
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member' as const,
        senderName: 'A',
        kind: 'chat' as const,
        content: 'First chronological message',
        createdAt: '2026-12-11T10:00:00.000Z',
      };
      const m2a = {
        msgUid: 'uid-002-a',
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member' as const,
        senderName: 'B',
        kind: 'chat' as const,
        content: 'Same-ms earlier UID',
        createdAt: '2026-12-11T10:00:01.000Z',
      };
      const m2b = {
        msgUid: 'uid-002-b',
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member' as const,
        senderName: 'C',
        kind: 'chat' as const,
        content: 'Same-ms later UID',
        createdAt: '2026-12-11T10:00:01.000Z',
      };
      const m3 = {
        msgUid: 'uid-003',
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member' as const,
        senderName: 'A',
        kind: 'chat' as const,
        content: 'Final latest preview message',
        createdAt: '2026-12-11T10:00:02.000Z',
      };

      // Insert in 3 completely different permutations across the 3 nodes!
      for (const msg of [m1, m2a, m2b, m3]) nodeA.groupRepo.insertMessage(msg);
      for (const msg of [m3, m2b, m1, m2a]) nodeB.groupRepo.insertMessage(msg);
      for (const msg of [m2b, m3, m2a, m1]) nodeC.groupRepo.insertMessage(msg);

      const expectedUids = ['uid-001', 'uid-002-a', 'uid-002-b', 'uid-003'];
      for (const node of [nodeA, nodeB, nodeC]) {
        const listed = node.groupRepo.listMessages({ channelId: MAIN_GROUP_CHANNEL_ID, limit: 10 });
        assert.deepEqual(
          listed.messages.map((m) => m.msgUid),
          expectedUids,
        );

        const summary = node.groupRepo.getChannelSummary(MAIN_GROUP_CHANNEL_ID);
        assert.equal(summary?.lastMessagePreview, 'Final latest preview message');
        assert.equal(summary?.lastMessageAt, '2026-12-11T10:00:02.000Z');

        const listedSummaries = node.groupRepo.listChannelsWithSummaries();
        const mainSummary = listedSummaries.find((c) => c.id === MAIN_GROUP_CHANNEL_ID);
        assert.equal(mainSummary?.lastMessagePreview, 'Final latest preview message');

        // Backward pagination from `uid-002-b` using canonical HLC `beforeCursor`
        const anchorCursor = listed.messages[2].sortKey;
        const pageBefore = node.groupRepo.listMessages({
          channelId: MAIN_GROUP_CHANNEL_ID,
          beforeCursor: anchorCursor,
          limit: 2,
        });
        assert.deepEqual(
          pageBefore.messages.map((m) => m.msgUid),
          ['uid-001', 'uid-002-a'],
        );
        assert.equal(pageBefore.hasMore, false);
      }
    } finally {
      nodeA.db.close();
      nodeB.db.close();
      nodeC.db.close();
    }
  });

  it('B12: archived project group rejects live sendMessage with 403 CHANNEL_ARCHIVED_READONLY while allowing historical sync replay', async () => {
    const { db, groupRepo, agentsRepo, tasksRepo, syncService } = createTestDb('peer-b12');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-b12-'));
    try {
      const tasksService = createTasksService({
        workbenchRoot: tmpRoot,
        repository: tasksRepo,
        agentsRepository: agentsRepo,
        syncService,
        getSelfPeerId: () => 'peer-b12',
        broadcast: () => undefined,
      });
      const groupService = createGroupChatService({
        repository: groupRepo,
        agentsRepository: agentsRepo,
        tasksService,
        syncService,
        getNodeId: () => 'peer-b12',
      });

      const project = await tasksService.createTask({ id: 'proj-b12', title: 'B12 归档测试项目' });
      const { channel } = groupService.ensureProjectGroupChannel({
        projectId: project.id,
        projectNodeId: 'peer-b12',
        projectTitle: project.title,
        projectStatus: 'in_progress',
        members: [],
      });

      // Active project accepts messages normally.
      const beforeArchive = await groupService.sendMessage({
        channelId: channel.id,
        senderType: 'user',
        content: '归档前消息',
      });
      assert.equal(beforeArchive.message.content, '归档前消息');

      // Archive project & sync channel status.
      await tasksService.updateTask(project.id, { status: 'archived' });
      groupService.syncProjectGroupChannel({
        projectId: project.id,
        projectNodeId: 'peer-b12',
        projectTitle: project.title,
        projectStatus: 'archived',
        members: [],
      });

      // 1. Live user sendMessage -> 403 CHANNEL_ARCHIVED_READONLY.
      await assert.rejects(
        () =>
          groupService.sendMessage({
            channelId: channel.id,
            senderType: 'user',
            content: '归档后禁发',
          }),
        (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === 'CHANNEL_ARCHIVED_READONLY',
      );

      // 2. Historical replay via syncService (`isReplay: true`) MUST still persist unconditionally!
      const applied = syncService.applySyncOps(
        [
          {
            originPeerId: 'peer-remote',
            originEpoch: 'epoch-remote',
            originSeq: 1,
            hlc: '0000000000001_0000_peer-remote',
            domain: 'message',
            entityKey: 'b12-replay-hist',
            opType: 'append',
            payload: {
              msgUid: 'b12-replay-hist',
              sortKey: '0000000000001_0000_peer-remote:b12-replay-hist',
              channelId: channel.id,
              senderType: 'member',
              senderName: 'RemoteAgent',
              nodeId: 'peer-remote',
              nodeName: 'Remote',
              taskId: project.id,
              taskTitle: project.title,
              sessionId: null,
              provider: null,
              kind: 'chat',
              background: null,
              conclusion: null,
              content: '历史回放消息',
              artifacts: [],
              attachments: [],
              mentions: [],
              needsUserAttention: false,
              createdAt: '2026-12-11T09:50:00.000Z',
            },
          },
        ],
        { isReplay: true },
      );
      assert.equal(applied.appliedOps.length, 1);
      const msgs = groupService.readMessages({ channelId: channel.id, limit: 10 }).messages;
      assert.ok(msgs.some((m) => m.msgUid === 'b12-replay-hist' && m.content === '历史回放消息'));
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('B17: subtask composite (assigneeNodeId, assigneeAgentId) isolates same-ID _friday across nodes and merges borrowedAssignedTasks', async () => {
    const { db, agentsRepo, tasksRepo } = createTestDb('node-self');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-b17-'));
    try {
      const agentsService = createAgentsService({
        workbenchRoot: tmpRoot,
        agentsRepository: agentsRepo,
        tasksRepository: tasksRepo,
      });
      const tasksService = createTasksService({
        workbenchRoot: tmpRoot,
        repository: tasksRepo,
        agentsRepository: agentsRepo,
        getSelfPeerId: () => 'node-self',
        broadcast: () => undefined,
      });

      // Local Node C has its own `_friday` coordinator.
      await agentsService.createAgent({
        id: '_friday',
        name: '节点C星期五',
        isCoordinator: true,
        skipSessionBootstrap: true,
      });

      const parent = await tasksService.createTask({ id: 'proj-cross', title: '跨机项目' });
      const subRemote = await tasksService.createTask({
        id: 'sub-node-b',
        parentId: parent.id,
        title: '指派给 Node B 的星期五',
        assigneeAgentId: '_friday',
        assigneeNodeId: 'node-b',
      });
      const subLocal = await tasksService.createTask({
        id: 'sub-local',
        parentId: parent.id,
        title: '指派给本机星期五',
        assigneeAgentId: '_friday',
      });

      assert.equal(subRemote.assigneeAgentId, '_friday');
      assert.equal(subRemote.assigneeNodeId, 'node-b');
      assert.equal(subLocal.assigneeAgentId, '_friday');
      assert.equal(subLocal.assigneeNodeId, 'node-self');

      // Node C's local `_friday` MUST ONLY see `sub-local` — NEVER `sub-node-b`!
      const localList = await agentsService.listAgents({ scope: 'local' });
      const localFriday = localList.agents.find((a) => a.id === '_friday');
      assert.deepEqual(
        (localFriday?.assignedTasks ?? []).map((t) => t.id),
        ['sub-local'],
      );

      // Node C exposes `sub-node-b` under `borrowedAssignedTasks` keyed to `('node-b', '_friday')`.
      assert.equal(localList.borrowedAssignedTasks?.length, 1);
      assert.equal(localList.borrowedAssignedTasks?.[0].agentNodeId, 'node-b');
      assert.equal(localList.borrowedAssignedTasks?.[0].agentId, '_friday');
      assert.deepEqual(
        localList.borrowedAssignedTasks?.[0].tasks.map((t) => t.id),
        ['sub-node-b'],
      );

      // Filtering listTasksPayload by composite `(assigneeAgentId, assigneeNodeId)` isolates cleanly.
      const onlyNodeB = await tasksService.listTasksPayload({
        assigneeAgentId: '_friday',
        assigneeNodeId: 'node-b',
      });
      assert.deepEqual(
        onlyNodeB.tasks.map((t) => t.id),
        ['sub-node-b'],
      );

      // Deleting local `_friday` clears `sub-local` ONLY, leaving `sub-node-b` intact!
      await agentsService.updateAgent('_friday', { status: 'archived' });
      await agentsService.deleteAgent('_friday');
      const reloadedRemote = await tasksService.readTask('sub-node-b');
      const reloadedLocal = await tasksService.readTask('sub-local');
      assert.equal(reloadedRemote?.assigneeAgentId, '_friday');
      assert.equal(reloadedRemote?.assigneeNodeId, 'node-b');
      assert.equal(reloadedLocal?.assigneeAgentId, null);
      assert.equal(reloadedLocal?.assigneeNodeId, null);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('B06 & R02: cross-node /ws/group-sync hot-pushes sync_delta(task) and syncs same-user read_cursor across group & canonical DM channels without looping', async () => {
    const storeA = createTestDb('peer-a');
    const storeB = createTestDb('peer-b');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-b06-r02-'));
    const token = 'test-pair-token';

    const pairedNodeB = {
      id: 'peer-b',
      name: 'Node-B',
      url: 'http://127.0.0.1:0',
      token,
      insecureTls: false,
      peerId: 'peer-b',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const serviceA = createGroupChatService({
      repository: storeA.groupRepo,
      syncService: storeA.syncService,
      getNodeId: () => 'peer-a',
      getNodeName: () => 'Node-A',
      listRemoteNodes: () => [pairedNodeB],
    });
    const serviceB = createGroupChatService({
      repository: storeB.groupRepo,
      syncService: storeB.syncService,
      getNodeId: () => 'peer-b',
      getNodeName: () => 'Node-B',
    });

    const wsBrowserA = createMockWsClient();
    const wsBrowserB = createMockWsClient();
    serviceA.handleWebSocketConnection(wsBrowserA);
    serviceB.handleWebSocketConnection(wsBrowserB);

    const serverB = http.createServer();
    const wssB = new WebSocketServer({ noServer: true });
    const syncB = createGroupChatSyncManager({
      groupChatService: serviceB,
      syncService: storeB.syncService,
    });
    serverB.on('upgrade', (req, socket, head) => {
      wssB.handleUpgrade(req, socket, head, (ws) => {
        syncB.handleSyncConnection(ws);
      });
    });
    serverB.listen(0, '127.0.0.1');
    await once(serverB, 'listening');
    const portB = (serverB.address() as AddressInfo).port;

    const syncA = createGroupChatSyncManager({
      groupChatService: serviceA,
      syncService: storeA.syncService,
      nodesService: {
        listStoredRemoteNodes: () => [
          {
            id: 'peer-b',
            name: 'Node-B',
            url: `http://127.0.0.1:${portB}`,
            token,
            insecureTls: false,
            peerId: 'peer-b',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        onNodesChanged: () => () => undefined,
        getSelfId: () => 'peer-a',
      },
    });

    try {
      syncB.start();
      syncA.start();
      await waitForCondition(() => syncA.getStatusSnapshots()[0]?.state === 'connected');
      await new Promise((resolve) => setTimeout(resolve, 40));

      // 1. B06: Task mutation on Node B pushes `task` op over `/ws/group-sync` -> Node A broadcasts `sync_delta` with `domains: ['task']` on `/ws/group`.
      const tasksServiceB = createTasksService({
        workbenchRoot: tmpRoot,
        repository: storeB.tasksRepo,
        agentsRepository: storeB.agentsRepo,
        syncService: storeB.syncService,
        getSelfPeerId: () => 'peer-b',
        broadcast: () => undefined,
      });
      await tasksServiceB.createTask({ id: 'proj-hot-b', title: '热推送项目' });

      await waitForCondition(() =>
        wsBrowserA.sent.some((f) => f.type === 'sync_delta' && Array.isArray(f.domains) && f.domains.includes('task')),
      );
      assert.ok(
        wsBrowserB.sent.some((f) => f.type === 'sync_delta' && Array.isArray(f.domains) && f.domains.includes('task')),
      );
      assert.ok(
        storeA.syncRepo.listReplicatedTasks({ ownerPeerIds: ['peer-b'] }).some((t) => t.taskId === 'proj-hot-b'),
      );

      // 2. R02: Agent sends a message on Node B -> synced to Node A (both nodes have unreadCount = 1).
      const sentOnB = await serviceB.sendMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member',
        senderName: 'B-Worker',
        content: '跨端已读同步测试消息',
      });
      await waitForCondition(() => serviceA.readMessages({ channelId: MAIN_GROUP_CHANNEL_ID, limit: 10 }).messages.length === 1);
      assert.equal(serviceA.getUserUnreadCount(), 1);
      assert.equal(serviceB.getUserUnreadCount(), 1);

      // User reads on Node A -> Node A broadcasts `group_chat.read` + `sync_delta` AND syncs `read_cursor` op to Node B!
      serviceA.markRead({ channelId: MAIN_GROUP_CHANNEL_ID, readerId: USER_READER_ID });
      assert.equal(serviceA.getUserUnreadCount(), 0);
      assert.ok(
        wsBrowserA.sent.some(
          (f) => f.type === 'group_chat.read' && f.channelId === MAIN_GROUP_CHANNEL_ID && f.channelUnreadCount === 0,
        ),
      );

      await waitForCondition(() => serviceB.getUserUnreadCount() === 0);
      assert.ok(
        wsBrowserB.sent.some(
          (f) => f.type === 'sync_delta' && Array.isArray(f.domains) && f.domains.includes('read_cursor'),
        ),
      );
      assert.equal(
        storeB.groupRepo.getCursor(USER_READER_ID, MAIN_GROUP_CHANNEL_ID).lastReadSortKey,
        sentOnB.message.sortKey,
      );

      // 3. R02 DM channel canonical ID symmetry (identical across all nodes — zero perspective rewriting!):
      const dmChannelId = buildDmChannelId('user:global', 'agent:peer-b:eng-b');
      storeB.syncService.emitLocalOp({
        domain: 'channel',
        entityKey: dmChannelId,
        opType: 'upsert',
        payload: {
          id: dmChannelId,
          kind: 'dm',
          title: 'B工程师',
          participants: [
            { key: 'user:global', kind: 'user', nodeId: 'peer-b', label: '我' },
            { key: 'agent:peer-b:eng-b', kind: 'task', nodeId: 'peer-b', agentId: 'eng-b', label: 'B工程师' },
          ],
          rev: 1,
        },
        suppressLiveWakeup: true,
      });
      const dmMsg = await serviceB.sendMessage({
        channelId: dmChannelId,
        senderType: 'member',
        senderName: 'B工程师',
        agentId: 'eng-b',
        content: 'DM 未读消息',
      });
      await waitForCondition(() => serviceA.readMessages({ channelId: dmChannelId, limit: 10 }).messages.length === 1);
      assert.equal(serviceA.getUserUnreadCount(), 1);
      assert.equal(serviceB.getUserUnreadCount(), 1);

      serviceA.markRead({ channelId: dmChannelId, readerId: USER_READER_ID });
      await waitForCondition(() => serviceB.getUserUnreadCount() === 0);
      assert.equal(storeB.groupRepo.getCursor(USER_READER_ID, dmChannelId).lastReadSortKey, dmMsg.message.sortKey);
    } finally {
      wsBrowserA.close();
      wsBrowserB.close();
      syncA.stop();
      syncB.stop();
      wssB.close();
      await new Promise<void>((resolve) => serverB.close(() => resolve()));
      storeA.db.close();
      storeB.db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('B25: delivery-confirmation does not falsely confirm cold-start Claude boot idle status before injection completes', async () => {
    const { db, groupRepo } = createTestDb();
    const groupChatService = createGroupChatService({ repository: groupRepo });

    const spawnTimeMs = 1_700_000_000_000;
    const bootIdleFileMs = spawnTimeMs + 3_000;
    const injectionCompletedMs = spawnTimeMs + 5_000;

    let pendingInjection = true;
    const nudgedKeys: string[] = [];
    const manager = createDeliveryConfirmationManager({
      groupChatService,
      dispatchPty: () => ({ status: 'reused', ptyKey: 'pty-claude-cold', sessionId: 'sess-cold', provider: 'claude', cwd: '/tmp' }),
      nudgePtyEnter: (ptyKey) => {
        nudgedKeys.push(ptyKey);
        return { nudged: true };
      },
      getPtySnapshot: (): ManagedPtyStatusSnapshot => ({
        taskId: 'proj-cold',
        agentId: 'agent-cold',
        provider: 'claude',
        sessionId: 'sess-cold',
        ptyKey: 'pty-claude-cold',
        cwd: '/tmp',
        alive: true,
        attachedClients: 0,
        busy: false,
        state: 'idle',
        turnCompleted: null,
        recentOutput: '',
        lastOutputAt: null,
        lastDispatchedAt: new Date(spawnTimeMs).toISOString(),
        userTypingActive: false,
        externalLockDetected: false,
        agySummary: null,
        pendingInjection,
        lastInjectionCompletedAt: pendingInjection ? null : new Date(injectionCompletedMs).toISOString(),
        claudeStatusUpdatedAt: bootIdleFileMs,
      }),
      hasCustomSnapshotProvider: true,
      listTaskPtySnapshots: () => [],
      listAllPtySnapshots: () => [],
      deliveryConfirmDelayMs: 25,
      deliveryRetryDelayMs: 0,
      deliveryInjectionPollMs: 10,
      deliveryInjectionMaxWaitMs: 2_000,
      isStopped: () => false,
      now: () => injectionCompletedMs + 100,
    });

    try {
      manager.schedule({
        wakeKey: 'agent:agent-cold',
        taskId: 'proj-cold',
        channelId: 'group',
        provider: 'claude',
        sessionId: 'sess-cold',
        ptyKey: 'pty-claude-cold',
        cwd: '/tmp',
        prompt: 'hello',
        dispatchStatus: 'created',
        dispatchedAt: spawnTimeMs,
        pendingInjection: true,
        baselineSortKey: '',
        baselineAgyLastModifiedMs: null,
        baselineClaudeStatusUpdatedAt: null,
      });

      await new Promise((resolve) => setTimeout(resolve, 25));
      pendingInjection = false;
      await new Promise((resolve) => setTimeout(resolve, 70));

      assert.deepEqual(
        nudgedKeys,
        ['pty-claude-cold'],
        'boot-time claudeStatusUpdatedAt <= lastInjectionCompletedAt must not short-circuit Stage 1 Enter nudge',
      );
    } finally {
      manager.clearAll();
      db.close();
    }
  });

  it('B27: persists group_messages.avatar_pokemon_id and SQLite replicated_agents so offline remote coordinator (#487 Giratina) never loses avatar across restarts', () => {
    const { db, groupRepo, agentsRepo, syncService } = createTestDb('peer-mac');
    try {
      // 1. Before restart: Xiaoxin (`peer-xiaoxin`) replicated its agents (#487 Giratina, #383 Groudon)
      //    and a message from Giratina into Mac's SQLite via sync_ops.
      syncService.applySyncOps(
        [
          {
            originPeerId: 'peer-xiaoxin',
            originEpoch: 'epoch-xiaoxin',
            originSeq: 1,
            hlc: '0000000000001_0000_peer-xiaoxin',
            domain: 'agent',
            entityKey: 'peer-xiaoxin:_friday',
            opType: 'upsert',
            payload: {
              ownerPeerId: 'peer-xiaoxin',
              agentId: '_friday',
              name: '骑拉帝纳',
              isCoordinator: true,
              provider: 'claude',
              sessionId: 'sess-giratina',
              avatarPokemonId: 487,
              status: 'active',
              rev: 1,
              updatedAt: '2026-12-11T12:00:00.000Z',
            },
          },
          {
            originPeerId: 'peer-xiaoxin',
            originEpoch: 'epoch-xiaoxin',
            originSeq: 2,
            hlc: '0000000000002_0000_peer-xiaoxin',
            domain: 'agent',
            entityKey: 'peer-xiaoxin:win-dev',
            opType: 'upsert',
            payload: {
              ownerPeerId: 'peer-xiaoxin',
              agentId: 'win-dev',
              name: '固拉多',
              isCoordinator: false,
              provider: 'codex',
              sessionId: 'sess-groudon',
              avatarPokemonId: 383,
              status: 'active',
              rev: 1,
              updatedAt: '2026-12-11T12:00:00.000Z',
            },
          },
          {
            originPeerId: 'peer-xiaoxin',
            originEpoch: 'epoch-xiaoxin',
            originSeq: 3,
            hlc: '0000000000003_0000_peer-xiaoxin',
            domain: 'message',
            entityKey: 'b27-giratina-msg-1',
            opType: 'append',
            payload: {
              msgUid: 'b27-giratina-msg-1',
              sortKey: '0000000000003_0000_peer-xiaoxin:b27-giratina-msg-1',
              channelId: MAIN_GROUP_CHANNEL_ID,
              senderType: 'owner',
              senderName: '骑拉帝纳',
              nodeId: 'peer-xiaoxin',
              nodeName: '小新',
              taskId: '_friday',
              taskTitle: '星期五',
              agentId: '_friday',
              sessionId: 'sess-giratina',
              provider: 'claude',
              avatarPokemonId: 487,
              kind: 'chat',
              background: null,
              conclusion: null,
              content: '小新在线汇报',
              artifacts: [],
              attachments: [],
              mentions: [],
              needsUserAttention: false,
              createdAt: '2026-12-11T12:00:00.000Z',
            },
          },
        ],
        { isReplay: true },
      );

      const dmChannelId = buildDmChannelId('user:global', 'agent:peer-xiaoxin:_friday');
      groupRepo.upsertChannel({
        id: dmChannelId,
        kind: 'dm',
        title: '我 ↔ 骑拉帝纳',
        participants: [
          { key: 'user:global', kind: 'user', nodeId: 'peer-mac', label: '我' },
          {
            key: 'agent:peer-xiaoxin:_friday',
            kind: 'owner',
            nodeId: 'peer-xiaoxin',
            taskId: '_friday',
            agentId: '_friday',
            sessionId: 'sess-giratina',
            avatarPokemonId: 487,
            label: '骑拉帝纳',
          },
        ],
      });

      // Verify SQLite `group_messages.avatar_pokemon_id` was persisted directly on the row.
      const rawRow = db
        .prepare('SELECT avatar_pokemon_id FROM group_messages WHERE msg_uid = ?')
        .get('b27-giratina-msg-1') as { avatar_pokemon_id: number | null } | undefined;
      assert.equal(rawRow?.avatar_pokemon_id, 487);

      // Insert a legacy historical row with `avatar_pokemon_id = NULL` (simulating pre-B27 data).
      groupRepo.insertMessage({
        msgUid: 'b27-legacy-null-msg',
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'member',
        senderName: '固拉多',
        nodeId: 'peer-xiaoxin',
        nodeName: '小新',
        taskId: 'win-dev',
        agentId: 'win-dev',
        sessionId: 'sess-groudon',
        kind: 'chat',
        content: '历史消息无 avatar_pokemon_id 列',
        createdAt: '2026-12-11T12:01:00.000Z',
      });

      // 2. Simulate full server restart with fresh service instance while Xiaoxin is OFFLINE (zero network calls).
      const serviceAfterRestart = createGroupChatService({
        repository: groupRepo,
        agentsRepository: agentsRepo,
        syncService,
        getNodeId: () => 'peer-mac',
        listRemoteNodes: () => [
          {
            id: 'peer-xiaoxin',
            name: '小新',
            url: 'http://127.0.0.1:39999',
            token: 'tok-xiaoxin',
            insecureTls: false,
            peerId: 'peer-xiaoxin',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      });

      const readAfterRestart = serviceAfterRestart.readMessages({
        channelId: MAIN_GROUP_CHANNEL_ID,
        limit: 10,
      });
      const giratinaMsg = readAfterRestart.messages.find((m) => m.msgUid === 'b27-giratina-msg-1');
      const groudonMsg = readAfterRestart.messages.find((m) => m.msgUid === 'b27-legacy-null-msg');
      assert.equal(giratinaMsg?.avatarPokemonId, 487, 'persisted remote coordinator avatar #487 must survive restart offline');
      assert.equal(groudonMsg?.avatarPokemonId, 383, 'legacy NULL row must hydrate #383 from SQLite replicated_agents');

      const channelsAfterRestart = serviceAfterRestart.listChannels().channels;
      const dmChannel = channelsAfterRestart.find((c) => c.id === dmChannelId);
      const giratinaParticipant = dmChannel?.participants.find((p) => p.nodeId === 'peer-xiaoxin');
      assert.equal(giratinaParticipant?.avatarPokemonId, 487);
    } finally {
      db.close();
    }
  });
});
