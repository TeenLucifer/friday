import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import {
  buildCanonicalAgentKey,
  buildCanonicalDmChannelId,
  USER_GLOBAL_ID,
} from '@shared/sync-contract.js';
import { createAgentsService } from '@/modules/agents/index.js';
import { getOrCreateNodeToken } from '@/modules/auth/index.js';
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
  createGroupChatCoordinator,
  createGroupChatRouter,
  createGroupChatService,
  resolveDmWakeTargets,
  resolveProjectGroupWakeTargets,
} from '@/modules/group-chat/index.js';
import type { StoredRemoteNode } from '@/modules/nodes/index.js';
import { createSyncBlobStore, createSyncRepository, createSyncService } from '@/modules/sync/index.js';
import { createTasksService } from '@/modules/tasks/index.js';
import type { DispatchManagedPtyInput, ManagedPtyStatusSnapshot } from '@/modules/websocket/index.js';

const tempDirs: string[] = [];
const openDbs: Database.Database[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMemoryDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec([
    APP_CONFIG_TABLE_SCHEMA_SQL,
    WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
    WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
    GROUP_CHANNELS_TABLE_SCHEMA_SQL,
    GROUP_MESSAGES_TABLE_SCHEMA_SQL,
    GROUP_CURSORS_TABLE_SCHEMA_SQL,
    SYNC_V3_TABLES_SCHEMA_SQL,
  ].join('\n'));
  openDbs.push(db);
  return db;
}

function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind ephemeral port'));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()?.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('FRIDAY v3.0.2 Track 1 fixes (B28, B30, B33, B34, B40-B1/B2/B3)', () => {
  it('B28: refreshes stale DM participant.sessionId from authoritative agent registry and wakes live session without cloning', async () => {
    const dir = makeTempDir('friday-b28-');
    const db = createMemoryDb();
    const selfPeerId = 'node-b28-win';
    const syncRepo = createSyncRepository(() => db);
    const blobStore = createSyncBlobStore({ repository: syncRepo, blobsDir: path.join(dir, 'blobs') });
    const syncService = createSyncService({
      repository: syncRepo,
      blobStore,
      getSelfPeerId: () => selfPeerId,
      getSelfDisplayName: () => 'Win-B28',
    });
    const groupRepo = createGroupChatRepository(() => db);
    const agentsRepo = createWorkbenchAgentsRepository(() => db);

    const oldSessionId = '5b3fb209-old-session-e2e';
    const newSessionId = '74b11bea-new-session-e2e';

    agentsRepo.createAgent({
      id: 'giratina',
      nodeId: selfPeerId,
      name: '骑拉帝纳',
      isCoordinator: false,
      provider: 'claude',
      sessionId: oldSessionId,
      workspaceDir: dir,
      launchCwd: dir,
    });

    const groupChat = createGroupChatService({
      repository: groupRepo,
      agentsRepository: agentsRepo,
      syncService,
      workbenchRoot: dir,
      assetsDir: path.join(dir, 'assets'),
      getNodeId: () => selfPeerId,
      getNodeName: () => 'Win-B28',
    });

    // Create DM while oldSessionId is active -> persists oldSessionId in group_channels.participants_json.
    const dmRes = await groupChat.ensureDmChannel({
      toAgentId: 'giratina',
      toNodeId: selfPeerId,
    });
    assert.equal(dmRes.channel.participants[1]?.sessionId, oldSessionId);

    // Switch authoritative sessionId in workbench_agents (simulating session reset/switch).
    agentsRepo.updateAgent('giratina', { sessionId: newSessionId });

    // 1. listChannels() MUST hydrate participant.sessionId with authoritative newSessionId!
    const listed = groupChat.listChannels();
    const dmChannel = listed.channels.find((ch) => ch.id === dmRes.channel.id);
    assert.ok(dmChannel);
    assert.equal(
      dmChannel.participants.find((p) => p.agentId === 'giratina')?.sessionId,
      newSessionId,
      'hydrateChannelSummary must override stale participant.sessionId with authoritative agent sessionId',
    );

    // 2. resolveDmWakeTargets & resolveProjectGroupWakeTargets MUST prefer localAgents' authoritative sessionId.
    // v3.1.0 Red Line 9: persisted `group_channels.participants_json` no longer stores `sessionId`.
    const rawStoredChannel = groupRepo.getChannelById(dmRes.channel.id)!;
    assert.equal(rawStoredChannel.participants[1]?.sessionId, undefined, 'persisted participants_json must not store sessionId');

    const localAgents = agentsRepo.listAgents({ nodeId: selfPeerId });
    const fakeUserMsg = {
      msgUid: 'msg-b28-1',
      sortKey: '0000000000100_0000_b28:1',
      channelId: dmRes.channel.id,
      senderType: 'user' as const,
      senderName: '老板',
      nodeId: selfPeerId,
      nodeName: 'Win-B28',
      taskId: null,
      taskTitle: null,
      agentId: null,
      sessionId: null,
      provider: null,
      kind: 'chat' as const,
      background: null,
      conclusion: null,
      content: '检查一下',
      artifacts: [],
      attachments: [],
      mentions: [],
      needsUserAttention: false,
      createdAt: new Date().toISOString(),
    };
    const dmTargets = resolveDmWakeTargets(fakeUserMsg, rawStoredChannel, {
      selfPeerId,
      localAgents,
    });
    assert.equal(dmTargets.length, 1);
    assert.equal(dmTargets[0].sessionId, newSessionId);
    assert.equal(dmTargets[0].agentId, 'giratina');

    const projTargets = resolveProjectGroupWakeTargets(
      {
        ...fakeUserMsg,
        channelId: 'project:11111111-1111-4111-8111-111111111111',
        mentions: [buildCanonicalAgentKey(selfPeerId, 'giratina')],
      },
      {
        ...rawStoredChannel,
        id: 'project:11111111-1111-4111-8111-111111111111',
        kind: 'group',
        projectId: 'proj-b28',
        projectNodeId: selfPeerId,
        projectStatus: 'in_progress',
      },
      { selfPeerId, localAgents },
    );
    assert.equal(projTargets.length, 1);
    assert.equal(projTargets[0].sessionId, newSessionId);

    // 3. End-to-end coordinator wakeup reuses the live PTY for newSessionId (never spawns clone on oldSessionId).
    const dispatches: DispatchManagedPtyInput[] = [];
    const livePty: ManagedPtyStatusSnapshot = {
      taskId: 'giratina',
      agentId: 'giratina',
      provider: 'claude',
      sessionId: newSessionId,
      ptyKey: 'pty-giratina-live',
      cwd: dir,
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
    const coordinator = createGroupChatCoordinator({
      workbenchRoot: dir,
      groupChatService: groupChat,
      tasksService: { readTask: async () => null },
      agentsRepository: agentsRepo,
      listTaskPtySnapshots: () => [livePty],
      listAllPtySnapshots: () => [livePty],
      dispatchPty: (input) => {
        dispatches.push(input);
        return {
          status: 'reused',
          ptyKey: livePty.ptyKey,
          provider: input.provider,
          sessionId: input.sessionId ?? newSessionId,
          taskId: input.taskId,
          cwd: input.cwd,
        };
      },
      wakeupDebounceMs: 0,
      deliveryConfirmDelayMs: 0,
      pollIntervalMs: 0,
    });
    coordinator.start();
    try {
      await groupChat.sendMessage({
        channelId: dmRes.channel.id,
        senderType: 'user',
        senderName: '老板',
        content: 'B28 实测私聊唤醒',
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(dispatches.length, 1);
      assert.equal(
        dispatches[0].sessionId,
        newSessionId,
        'DM wakeup must reuse authoritative newSessionId instead of stale oldSessionId',
      );
    } finally {
      coordinator.stop();
    }
  });

  it('B30: exposes active 2-hop relayed peer in channels/members/agents/tasks while still hiding dead orphans and purged unpaired peers', async () => {
    const dir = makeTempDir('friday-b30-');
    const db = createMemoryDb();
    const peerA = 'node-b30-aaa';
    const peerB = 'node-b30-bbb'; // direct paired peer
    const peerC = 'node-b30-ccc'; // 2-hop relay peer (NOT in A's nodes.json, present in replicated_nodes)
    const deadOrphan = 'node-b30-dead-orphan'; // NOT in nodes.json and NOT in replicated_nodes

    const syncRepo = createSyncRepository(() => db);
    const blobStore = createSyncBlobStore({ repository: syncRepo, blobsDir: path.join(dir, 'blobs') });
    const syncService = createSyncService({
      repository: syncRepo,
      blobStore,
      getSelfPeerId: () => peerA,
      getSelfDisplayName: () => 'Node-A',
    });
    const groupRepo = createGroupChatRepository(() => db);
    const agentsRepo = createWorkbenchAgentsRepository(() => db);
    const tasksRepo = createWorkbenchTasksRepository(() => db);

    const storedDirectB: StoredRemoteNode = {
      id: peerB,
      peerId: peerB,
      name: 'Node-B',
      url: 'http://127.0.0.1:39991',
      token: 'tok-b',
      insecureTls: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const mockNodesService = {
      getSelfId: () => peerA,
      listStoredRemoteNodes: () => [storedDirectB],
      isPeerOnline: (pid: string) => pid === peerA || pid === peerB,
      getStoredNodeById: (pid: string) => (pid === peerB ? storedDirectB : null),
    };

    const tasksService = createTasksService({
      workbenchRoot: dir,
      repository: tasksRepo,
      agentsRepository: agentsRepo,
      syncService,
      nodesService: mockNodesService as never,
      nodeId: peerA,
    });
    const agentsService = createAgentsService({
      workbenchRoot: dir,
      agentsRepository: agentsRepo,
      tasksRepository: tasksRepo,
      syncService,
      nodesService: mockNodesService as never,
      nodeId: peerA,
      nodeName: 'Node-A',
    });
    const groupChat = createGroupChatService({
      repository: groupRepo,
      agentsRepository: agentsRepo,
      tasksService,
      syncService,
      workbenchRoot: dir,
      assetsDir: path.join(dir, 'assets'),
      getNodeId: () => peerA,
      getNodeName: () => 'Node-A',
      listRemoteNodes: () => [storedDirectB],
      isPeerOnline: (pid) => pid === peerA || pid === peerB,
    });

    // Seed C's replicated node, agent, task, subtask, project group, and DM on A (relayed through B).
    const hlc = '1797000000000_0000_node-b30-ccc';
    syncService.applySyncOps(
      [
        {
          originPeerId: peerC,
          originEpoch: 'ep-c',
          originSeq: 1,
          hlc,
          domain: 'node',
          entityKey: peerC,
          opType: 'upsert',
          payload: { peerId: peerC, displayName: 'Node-C-Relay', platform: 'linux', rev: 1 },
        },
        {
          originPeerId: peerC,
          originEpoch: 'ep-c',
          originSeq: 2,
          hlc: '1797000000001_0000_node-b30-ccc',
          domain: 'agent',
          entityKey: `${peerC}:agent-c1`,
          opType: 'upsert',
          payload: {
            ownerPeerId: peerC,
            agentId: 'agent-c1',
            name: 'C端工程师',
            isCoordinator: false,
            provider: 'claude',
            status: 'active',
            avatarPokemonId: 25,
          },
        },
        {
          originPeerId: peerC,
          originEpoch: 'ep-c',
          originSeq: 3,
          hlc: '1797000000002_0000_node-b30-ccc',
          domain: 'task',
          entityKey: `${peerC}:proj-c1`,
          opType: 'upsert',
          payload: {
            ownerPeerId: peerC,
            taskId: 'proj-c1',
            title: 'C节点项目',
            status: 'in_progress',
            priority: 'high',
            sortOrder: 1,
          },
        },
      ],
      { isReplay: true },
    );

    const dmC = buildCanonicalDmChannelId(USER_GLOBAL_ID, buildCanonicalAgentKey(peerC, 'agent-c1'));
    const projC = 'project:22222222-2222-4222-8222-222222222222';
    const dmDeadOrphan = buildCanonicalDmChannelId(USER_GLOBAL_ID, buildCanonicalAgentKey(deadOrphan, 'ghost'));
    groupRepo.upsertChannel({
      id: dmC,
      kind: 'dm',
      title: 'C端工程师',
      participants: [
        { key: USER_GLOBAL_ID, kind: 'user', nodeId: peerA, label: '我' },
        { key: buildCanonicalAgentKey(peerC, 'agent-c1'), kind: 'task', nodeId: peerC, agentId: 'agent-c1', label: 'C端工程师' },
      ],
    });
    groupRepo.upsertChannel({
      id: projC,
      kind: 'group',
      title: 'C节点项目 · 项目群',
      projectNodeId: peerC,
      projectId: 'proj-c1',
      projectStatus: 'in_progress',
      participants: [],
    });
    groupRepo.upsertChannel({
      id: dmDeadOrphan,
      kind: 'dm',
      title: '死孤儿',
      participants: [
        { key: USER_GLOBAL_ID, kind: 'user', nodeId: peerA, label: '我' },
        { key: buildCanonicalAgentKey(deadOrphan, 'ghost'), kind: 'task', nodeId: deadOrphan, agentId: 'ghost', label: '死孤儿' },
      ],
    });

    // 1. Active 2-hop peer C MUST be visible across channels, members, agents, and tasks; deadOrphan MUST be hidden!
    const channelIds = groupChat.listChannels().channels.map((ch) => ch.id);
    assert.ok(channelIds.includes(dmC), '2-hop active peer DM must be visible');
    assert.ok(channelIds.includes(projC), '2-hop active peer project group must be visible');
    assert.ok(!channelIds.includes(dmDeadOrphan), 'dead orphan DM must stay hidden');

    const membersRes = await groupChat.listMembers({ scope: 'all' });
    assert.ok(membersRes.nodes.some((n) => n.nodeId === peerC && n.nodeName === 'Node-C-Relay'));
    assert.ok(membersRes.members.some((m) => m.nodeId === peerC && m.agentId === 'agent-c1'));

    const agentsRes = await agentsService.listAgents({ scope: 'all' });
    assert.ok(agentsRes.nodes.some((n) => n.nodeId === peerC && n.nodeName === 'Node-C-Relay'));
    assert.ok(agentsRes.agents.some((a) => a.nodeId === peerC && a.id === 'agent-c1'));

    const tasksRes = await tasksService.listTasksPayload({ scope: 'all' });
    assert.ok(tasksRes.tasks.some((t) => t.nodeId === peerC && t.id === 'proj-c1'));

    // 2. After Unpair (`purgeUnpairedPeer(peerC)`), C is cleanly hidden everywhere again!
    syncService.repository.purgeUnpairedPeer(peerC);
    assert.ok(!groupChat.listChannels().channels.some((ch) => ch.id === dmC || ch.id === projC));
    assert.ok(!(await groupChat.listMembers({ scope: 'all' })).members.some((m) => m.nodeId === peerC));
    assert.ok(!(await agentsService.listAgents({ scope: 'all' })).agents.some((a) => a.nodeId === peerC));
    assert.ok(!(await tasksService.listTasksPayload({ scope: 'all' })).tasks.some((t) => t.nodeId === peerC));
  });

  it('B33: rejects deprecated local/user:local/hub:* on POST /api/group/channels/dm (zero dirty DB rows) and empty channelId on POST /api/group/read', async () => {
    const dir = makeTempDir('friday-b33-');
    const db = createMemoryDb();
    const selfPeerId = 'node-b33-mac';
    const groupRepo = createGroupChatRepository(() => db);
    const agentsRepo = createWorkbenchAgentsRepository(() => db);

    const groupChat = createGroupChatService({
      repository: groupRepo,
      agentsRepository: agentsRepo,
      workbenchRoot: dir,
      assetsDir: path.join(dir, 'assets'),
      getNodeId: () => selfPeerId,
      getNodeName: () => 'Mac-B33',
    });

    const nodeToken = getOrCreateNodeToken();
    const app = express();
    app.use('/api/group', createGroupChatRouter(groupChat, { workbenchRoot: dir }));
    const server = http.createServer(app);
    const port = await listenServer(server);

    try {
      const badDmPayloads = [
        { toAgentId: '_friday', toNodeId: 'local' },
        { toAgentId: '_friday', toNodeId: 'hub:legacy' },
        { toAgentId: '_friday', toNodeId: 'user:local' },
        { toAgentId: '_friday', toNodeId: '   ' },
        { toMemberId: 'agent:local:_friday' },
        { toMemberId: 'hub:legacy:_friday' },
      ];

      for (const payload of badDmPayloads) {
        const res = await fetch(`http://127.0.0.1:${port}/api/group/channels/dm`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Node-Token': nodeToken },
          body: JSON.stringify(payload),
        });
        assert.equal(res.status, 400, `Expected 400 for payload ${JSON.stringify(payload)}`);
      }

      // Verify ZERO dirty DM channels were written to SQLite!
      const dirtyRows = db.prepare("SELECT id FROM group_channels WHERE kind = 'dm'").all();
      assert.equal(dirtyRows.length, 0);

      // Empty / whitespace / null channelId on POST /api/group/read must return 400!
      for (const badRead of [{ channelId: '' }, { channelId: '   ' }, { channelId: null }]) {
        const res = await fetch(`http://127.0.0.1:${port}/api/group/read`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Node-Token': nodeToken },
          body: JSON.stringify(badRead),
        });
        assert.equal(res.status, 400, `Expected 400 on /read for ${JSON.stringify(badRead)}`);
      }

      // Valid read still succeeds with 200.
      const okRead = await fetch(`http://127.0.0.1:${port}/api/group/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Node-Token': nodeToken },
        body: JSON.stringify({ channelId: 'group' }),
      });
      assert.equal(okRead.status, 200);
    } finally {
      await closeServer(server);
    }
  });

  it('B34: hydrateMessage refreshes historical message avatarPokemonId & senderName after agent evolution', async () => {
    const dir = makeTempDir('friday-b34-');
    const db = createMemoryDb();
    const peerA = 'node-b34-aaa';
    const peerB = 'node-b34-bbb';
    const syncRepo = createSyncRepository(() => db);
    const blobStore = createSyncBlobStore({ repository: syncRepo, blobsDir: path.join(dir, 'blobs') });
    const syncService = createSyncService({
      repository: syncRepo,
      blobStore,
      getSelfPeerId: () => peerA,
      getSelfDisplayName: () => 'Node-A',
    });
    const groupRepo = createGroupChatRepository(() => db);
    const agentsRepo = createWorkbenchAgentsRepository(() => db);

    const groupChat = createGroupChatService({
      repository: groupRepo,
      agentsRepository: agentsRepo,
      syncService,
      workbenchRoot: dir,
      assetsDir: path.join(dir, 'assets'),
      getNodeId: () => peerA,
      getNodeName: () => 'Node-A',
    });

    // Historical message persisted when agent was #1 Bulbasaur.
    groupRepo.insertMessage({
      msgUid: 'msg-b34-hist',
      sortKey: '0000000000100_0000_b34:1',
      channelId: 'group',
      senderType: 'member',
      senderName: '妙蛙种子',
      nodeId: peerB,
      agentId: 'starter-b',
      avatarPokemonId: 1,
      kind: 'chat',
      content: '进化前的历史消息',
    });

    // Agent evolves to #2 Ivysaur and renames in replicated_agents.
    syncService.applySyncOps(
      [
        {
          originPeerId: peerB,
          originEpoch: 'ep-b',
          originSeq: 1,
          hlc: '1797000000010_0000_node-b34-bbb',
          domain: 'agent',
          entityKey: `${peerB}:starter-b`,
          opType: 'upsert',
          payload: {
            ownerPeerId: peerB,
            agentId: 'starter-b',
            name: '妙蛙草',
            isCoordinator: false,
            provider: 'claude',
            status: 'active',
            avatarPokemonId: 2,
          },
        },
      ],
      { isReplay: true },
    );

    const read = groupChat.readMessages({ channelId: 'group' });
    assert.equal(read.messages.length, 1);
    assert.equal(read.messages[0].senderName, '妙蛙草');
    assert.equal(read.messages[0].avatarPokemonId, 2, 'historical message avatar must refresh to evolved #2');
  });

  it('B40-B1/B2/B3: localizes remote image attachment paths via sync_blobs, waits for in-flight blob before wakeup, and appends graceful note on timeout', async () => {
    const dir = makeTempDir('friday-b40-');
    const blobsDir = path.join(dir, 'blobs');
    const db = createMemoryDb();
    const peerWin = 'node-b40-win';
    const peerMac = 'node-b40-mac';

    const syncRepo = createSyncRepository(() => db);
    const blobStore = createSyncBlobStore({ repository: syncRepo, blobsDir });
    const syncService = createSyncService({
      repository: syncRepo,
      blobStore,
      getSelfPeerId: () => peerWin,
      getSelfDisplayName: () => 'Win-B40',
    });
    const groupRepo = createGroupChatRepository(() => db);
    const agentsRepo = createWorkbenchAgentsRepository(() => db);

    agentsRepo.createAgent({
      id: 'win-dev',
      nodeId: peerWin,
      name: 'Win 工程师',
      isCoordinator: false,
      provider: 'claude',
      sessionId: 'sess-win-b40',
      workspaceDir: dir,
      launchCwd: dir,
    });

    const groupChat = createGroupChatService({
      repository: groupRepo,
      agentsRepository: agentsRepo,
      syncService,
      workbenchRoot: dir,
      assetsDir: path.join(dir, 'assets'),
      getNodeId: () => peerWin,
      getNodeName: () => 'Win-B40',
    });

    // Prepare a real PNG file to materialize into Win's blobStore.
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
    const shaReady = crypto.createHash('sha256').update(pngBytes).digest('hex');
    const shaMissing = 'f'.repeat(64);
    const remoteMacPath = '/Users/wangjintao/.cloudcli/assets/1797-mac-shot.png';

    const dmChannel = (await groupChat.ensureDmChannel({ toAgentId: 'win-dev', toNodeId: peerWin })).channel;

    // 1. B40-B1 + B40-B2: Remote message arrives while blob is NOT yet ready; blob lands 35ms later!
    const dispatches: DispatchManagedPtyInput[] = [];
    const livePty: ManagedPtyStatusSnapshot = {
      taskId: 'win-dev',
      agentId: 'win-dev',
      provider: 'claude',
      sessionId: 'sess-win-b40',
      ptyKey: 'pty-win-b40',
      cwd: dir,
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
    const coordinator = createGroupChatCoordinator({
      workbenchRoot: dir,
      groupChatService: groupChat,
      tasksService: { readTask: async () => null },
      agentsRepository: agentsRepo,
      listTaskPtySnapshots: () => [livePty],
      listAllPtySnapshots: () => [livePty],
      dispatchPty: (input) => {
        dispatches.push(input);
        return {
          status: 'reused',
          ptyKey: livePty.ptyKey,
          provider: input.provider,
          sessionId: input.sessionId ?? 'sess-win-b40',
          taskId: input.taskId,
          cwd: input.cwd,
        };
      },
      wakeupDebounceMs: 0,
      deliveryConfirmDelayMs: 0,
      pollIntervalMs: 0,
      blobWaitMaxMs: 500,
      blobWaitPollIntervalMs: 15,
    });
    coordinator.start();

    try {
      // Materialize blob 35ms AFTER sending the remote message!
      setTimeout(() => {
        blobStore.saveBlobBuffer(pngBytes, 'image/png', shaReady);
      }, 35);

      const syncMsgOp = {
        originPeerId: peerMac,
        originEpoch: 'ep-mac',
        originSeq: 1,
        hlc: '1797000001000_0000_node-b40-mac',
        domain: 'message' as const,
        entityKey: 'msg-b40-ready',
        opType: 'upsert' as const,
        payload: {
          msgUid: 'msg-b40-ready',
          sortKey: '1797000001000_0000_node-b40-mac:ep-mac:0000000001',
          channelId: dmChannel.id,
          senderType: 'user',
          senderName: '黄皮耗子',
          nodeId: peerMac,
          nodeName: 'MacBook',
          kind: 'chat',
          content: '帮我看下这张 Mac 截图',
          artifacts: [remoteMacPath],
          attachments: [
            {
              kind: 'image',
              filename: '1797-mac-shot.png',
              url: '/api/group/assets/1797-mac-shot.png',
              name: 'shot.png',
              nodeId: peerMac,
              originalPath: remoteMacPath,
              sha256: shaReady,
              mimeType: 'image/png',
              blobUrl: `/api/sync/blobs/${shaReady}`,
            },
          ],
          mentions: [],
          needsUserAttention: false,
          createdAt: new Date().toISOString(),
        },
      };
      syncService.applySyncOps([syncMsgOp], { isReplay: false });
      const storedMsg = groupRepo.getMessageByUid('msg-b40-ready')!;
      // Simulate live_op wakeup notification for the remote message.
      groupChat.repository.getChannelById(dmChannel.id);
      await coordinator.flushTaskWakeup('win-dev', dmChannel.id, 'sess-win-b40', 'win-dev');

      const expectedLocalBlobPath = blobStore.getReadyBlob(shaReady)?.localPath;
      assert.ok(expectedLocalBlobPath && fs.existsSync(expectedLocalBlobPath));

      // Wakeup prompt MUST contain the localized Win blob path instead of the Mac path, with NO timeout hint!
      assert.equal(dispatches.length, 1);
      assert.ok(
        dispatches[0].prompt.includes(expectedLocalBlobPath),
        `Expected wakeup prompt to contain local blob path ${expectedLocalBlobPath}`,
      );
      assert.ok(!dispatches[0].prompt.includes(remoteMacPath), 'Wakeup prompt must replace unreachable Mac path');
      assert.ok(!dispatches[0].prompt.includes('图片仍在同步中'));

      // readMessages (shared with MCP read_group_messages) MUST expose localPath, preserve originalPath, and localize artifacts!
      const readRes = groupChat.readMessages({ channelId: dmChannel.id });
      const hydratedMsg = readRes.messages.find((m) => m.msgUid === storedMsg.msgUid)!;
      assert.deepEqual(hydratedMsg.artifacts, [expectedLocalBlobPath]);
      const imgAtt = hydratedMsg.attachments?.[0];
      assert.equal(imgAtt?.kind, 'image');
      if (imgAtt?.kind === 'image') {
        assert.equal(imgAtt.localPath, expectedLocalBlobPath);
        assert.equal(imgAtt.originalPath, remoteMacPath);
      }
    } finally {
      coordinator.stop();
    }

    // 2. B40-B3 timeout path: when blob never arrives within bounded wait, coordinator still dispatches with graceful hint!
    const timeoutDispatches: DispatchManagedPtyInput[] = [];
    const timeoutCoordinator = createGroupChatCoordinator({
      workbenchRoot: dir,
      groupChatService: groupChat,
      tasksService: { readTask: async () => null },
      agentsRepository: agentsRepo,
      listTaskPtySnapshots: () => [livePty],
      listAllPtySnapshots: () => [livePty],
      dispatchPty: (input) => {
        timeoutDispatches.push(input);
        return {
          status: 'reused',
          ptyKey: livePty.ptyKey,
          provider: input.provider,
          sessionId: input.sessionId ?? 'sess-win-b40',
          taskId: input.taskId,
          cwd: input.cwd,
        };
      },
      wakeupDebounceMs: 0,
      deliveryConfirmDelayMs: 0,
      pollIntervalMs: 0,
      blobWaitMaxMs: 50,
      blobWaitPollIntervalMs: 15,
    });
    timeoutCoordinator.start();
    try {
      groupRepo.insertMessage({
        msgUid: 'msg-b40-timeout',
        sortKey: '1797000002000_0000_node-b40-mac:ep-mac:0000000002',
        channelId: dmChannel.id,
        senderType: 'user',
        senderName: '黄皮耗子',
        nodeId: peerMac,
        nodeName: 'MacBook',
        kind: 'chat',
        content: '另一张同步较慢的图',
        artifacts: ['/Users/wangjintao/.cloudcli/assets/slow.png'],
        attachments: [
          {
            kind: 'image',
            filename: 'slow.png',
            url: '/api/group/assets/slow.png',
            name: 'slow.png',
            nodeId: peerMac,
            originalPath: '/Users/wangjintao/.cloudcli/assets/slow.png',
            sha256: shaMissing,
            mimeType: 'image/png',
            blobUrl: `/api/sync/blobs/${shaMissing}`,
          },
        ],
      });
      await timeoutCoordinator.flushTaskWakeup('win-dev', dmChannel.id, 'sess-win-b40', 'win-dev');
      assert.equal(timeoutDispatches.length, 1);
      assert.ok(timeoutDispatches[0].prompt.includes('图片仍在同步中'));
      assert.ok(timeoutDispatches[0].prompt.includes('read_group_messages'));
    } finally {
      timeoutCoordinator.stop();
    }
  });
});
