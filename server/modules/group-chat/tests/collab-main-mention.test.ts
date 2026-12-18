import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

import { buildCanonicalAgentKey } from '@shared/sync-contract.js';
import {
  createGroupChatRepository,
  createWorkbenchAgentsRepository,
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  SYNC_V3_TABLES_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import {
  buildMainGroupUserMentionPrompt,
  createGroupChatCoordinator,
  createGroupChatService,
  MAIN_GROUP_CHANNEL_ID,
  OWNER_TASK_ID,
  messageMentionsLocalOwner,
  resolveMainGroupOwnerMentionTargets,
  resolveMainGroupUserMentionTargets,
  resolveProjectGroupWakeTargets,
  validateAndNormalizeMentions,
} from '@/modules/group-chat/index.js';
import { createSyncBlobStore, createSyncRepository, createSyncService } from '@/modules/sync/index.js';
import type { DispatchManagedPtyInput } from '@/modules/websocket/index.js';
import type { GroupMessageRecord } from '@/shared/types.js';

function createMainMentionEnv(peerId = 'node-mac', nodeName = 'MacBook') {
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-main-mention-'));
  const blobsDir = path.join(tmpDir, 'blobs');
  const assetsDir = path.join(tmpDir, 'assets');
  const groupRepo = createGroupChatRepository(() => db);
  const agentsRepo = createWorkbenchAgentsRepository(() => db);
  const syncRepo = createSyncRepository(() => db);
  const blobStore = createSyncBlobStore({ repository: syncRepo, blobsDir });
  const syncService = createSyncService({
    repository: syncRepo,
    blobStore,
    getSelfPeerId: () => peerId,
  });

  const cleanup = () => {
    try {
      db.close();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return { db, peerId, nodeName, tmpDir, assetsDir, groupRepo, agentsRepo, syncService, cleanup };
}

function makeMainMsg(overrides: Partial<GroupMessageRecord> = {}): GroupMessageRecord {
  return {
    msgUid: 'main-msg-1',
    sortKey: '1797168000000_0000_node-mac:a:000001',
    channelId: MAIN_GROUP_CHANNEL_ID,
    senderType: 'member',
    senderName: '工程 1 号',
    nodeId: 'node-mac',
    nodeName: 'MacBook',
    taskId: 'eng-1',
    taskTitle: '工程 1 号',
    agentId: 'eng-1',
    sessionId: 'sess-eng-1',
    provider: 'codex',
    avatarPokemonId: 9,
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '@Alice 请看下这个边界',
    artifacts: [],
    attachments: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: '2026-12-13T13:20:00.000Z',
    ...overrides,
  };
}

describe('collab-main-mention: main group explicit structured mentions for all non-system senders', () => {
  it('routes explicit structured mentions from user, coordinator, and members while excluding self, all, plain text, system, and archived agents, and deduplicates same-batch mentions', () => {
    const selfPeerId = 'node-mac';
    const localAgents = [
      { id: OWNER_TASK_ID, name: '星期五', isCoordinator: true, sessionId: 'sess-friday', status: 'active' },
      { id: 'eng-1', name: '工程 1 号', isCoordinator: false, sessionId: 'sess-eng-1', status: 'active' },
      { id: 'eng-2', name: '工程 2 号', isCoordinator: false, sessionId: 'sess-eng-2', status: 'active' },
      { id: 'eng-old', name: '离职成员', isCoordinator: false, sessionId: 'sess-old', status: 'archived' },
    ];

    // 1. Member mentioning another member (with duplicate agent + session mention) -> wakes eng-2 ONCE, excludes self (`eng-1`), `all`, `user:global`, and archived `eng-old`.
    const memberToMember = resolveMainGroupUserMentionTargets(
      makeMainMsg({
        senderType: 'member',
        agentId: 'eng-1',
        taskId: 'eng-1',
        sessionId: 'sess-eng-1',
        mentions: [
          'all',
          'user:global',
          buildCanonicalAgentKey(selfPeerId, 'eng-1'),
          `session:${selfPeerId}:eng-1:sess-eng-1`,
          buildCanonicalAgentKey(selfPeerId, 'eng-2'),
          `session:${selfPeerId}:eng-2:sess-eng-2`,
          buildCanonicalAgentKey(selfPeerId, 'eng-old'),
          buildCanonicalAgentKey('node-win', 'win-eng'),
        ],
      }),
      { selfPeerId, localAgents },
    );
    assert.deepEqual(
      memberToMember.map((t) => ({ taskId: t.taskId, agentId: t.agentId, sessionId: t.sessionId })),
      [{ taskId: 'eng-2', agentId: 'eng-2', sessionId: 'sess-eng-2' }],
    );

    // 2. Coordinator mentioning a member -> wakes eng-2 cleanly.
    const ownerToMember = resolveMainGroupUserMentionTargets(
      makeMainMsg({
        senderType: 'owner',
        senderName: '星期五',
        agentId: OWNER_TASK_ID,
        taskId: OWNER_TASK_ID,
        sessionId: 'sess-friday',
        mentions: [buildCanonicalAgentKey(selfPeerId, 'eng-2')],
      }),
      { selfPeerId, localAgents },
    );
    assert.deepEqual(ownerToMember.map((t) => t.agentId), ['eng-2']);

    // 3. Plain-text `@工程 2 号` without structured mentions or `all` ONLY -> wakes NOBODY.
    const plainOnly = resolveMainGroupUserMentionTargets(
      makeMainMsg({ content: '@工程 2 号 帮我看下', mentions: [] }),
      { selfPeerId, localAgents },
    );
    assert.deepEqual(plainOnly, []);
    const allOnly = resolveMainGroupUserMentionTargets(
      makeMainMsg({ content: '@all 全员注意', mentions: ['all'] }),
      { selfPeerId, localAgents },
    );
    assert.deepEqual(allOnly, []);

    // 4. `system` / `system_fallback` NEVER wakes ordinary members.
    const systemAlert = resolveMainGroupUserMentionTargets(
      makeMainMsg({
        senderType: 'system',
        kind: 'system_fallback',
        mentions: [buildCanonicalAgentKey(selfPeerId, 'eng-2')],
      }),
      { selfPeerId, localAgents },
    );
    assert.deepEqual(systemAlert, []);

    // 5. Prompt displays real sender (NOT hardcoded "用户 @了你") for coordinator/member/cross-node senders.
    const ownerPrompt = buildMainGroupUserMentionPrompt({
      targetTaskId: 'eng-2',
      targetSessionId: 'sess-eng-2',
      messages: [
        makeMainMsg({
          senderType: 'owner',
          senderName: '星期五',
          nodeId: 'node-win',
          nodeName: 'Win工作机',
          content: '请协助排查打包',
        }),
      ],
    });
    assert.ok(ownerPrompt.includes('[总工作群 · 星期五 @了你 · 共 1 条] 星期五在总工作群点名了你'));
    assert.ok(ownerPrompt.includes('[Win工作机 · 星期五]'));
    assert.ok(!ownerPrompt.includes('用户 @了你'));
    assert.ok(!ownerPrompt.includes('用户在总工作群点名了你'));

    const userPrompt = buildMainGroupUserMentionPrompt({
      targetTaskId: 'eng-2',
      messages: [
        makeMainMsg({
          senderType: 'user',
          senderName: '黄皮耗子',
          content: '确认下发布状态',
        }),
      ],
    });
    assert.ok(userPrompt.includes('[总工作群 · 黄皮耗子 @了你 · 共 1 条] 黄皮耗子在总工作群点名了你'));
    assert.ok(userPrompt.includes('务必调用 `send_group_message` 简短回复'));

    // 6. Same-node coordinator A mentioning coordinator B wakes B (excludes self), and archived coordinator
    //    mentioned by `session:...` is strictly blocked.
    const multiOwners = [
      { id: 'coord-a', name: '总控 A', isCoordinator: true, sessionId: 'sess-coord-a', status: 'active' },
      { id: 'coord-b', name: '总控 B', isCoordinator: true, sessionId: 'sess-coord-b', status: 'active' },
      { id: 'coord-z', name: '归档总控', isCoordinator: true, sessionId: 'sess-coord-z', status: 'archived' },
    ];
    const ownerAtoB = resolveMainGroupOwnerMentionTargets(
      makeMainMsg({
        senderType: 'owner',
        senderName: '总控 A',
        agentId: 'coord-a',
        taskId: OWNER_TASK_ID,
        sessionId: 'sess-coord-a',
        mentions: [
          buildCanonicalAgentKey(selfPeerId, 'coord-a'),
          buildCanonicalAgentKey(selfPeerId, 'coord-b'),
        ],
      }),
      { selfPeerId, localAgents: multiOwners },
    );
    assert.deepEqual(ownerAtoB, [
      { taskId: OWNER_TASK_ID, agentId: 'coord-b', sessionId: 'sess-coord-b' },
    ]);

    const archivedOwnerBySession = resolveMainGroupOwnerMentionTargets(
      makeMainMsg({
        senderType: 'member',
        senderName: '工程 1 号',
        agentId: 'eng-1',
        taskId: 'eng-1',
        sessionId: 'sess-eng-1',
        mentions: [`session:${selfPeerId}:${OWNER_TASK_ID}:sess-coord-z`],
      }),
      { selfPeerId, localAgents: multiOwners },
    );
    assert.deepEqual(archivedOwnerBySession, []);
  });

  it('wakes local members from local coordinator, local member, and cross-node member mentions in Main Group, suppresses self/all/plain text, and enforces loop protection', async () => {
    const env = createMainMentionEnv('node-mac', 'MacBook');
    try {
      env.agentsRepo.createAgent({
        id: OWNER_TASK_ID,
        nodeId: env.peerId,
        name: '星期五',
        isCoordinator: true,
        provider: 'codex',
        sessionId: 'sess-friday',
        workspaceDir: path.join(env.tmpDir, 'tasks', '_friday'),
        launchCwd: path.join(env.tmpDir, 'tasks', '_friday'),
      });
      env.agentsRepo.createAgent({
        id: 'eng-1',
        nodeId: env.peerId,
        name: '工程 1 号',
        isCoordinator: false,
        provider: 'codex',
        sessionId: 'sess-eng-1',
        workspaceDir: path.join(env.tmpDir, 'agents', 'eng-1'),
        launchCwd: path.join(env.tmpDir, 'agents', 'eng-1'),
      });
      env.agentsRepo.createAgent({
        id: 'eng-2',
        nodeId: env.peerId,
        name: '工程 2 号',
        isCoordinator: false,
        provider: 'claude',
        sessionId: 'sess-eng-2',
        workspaceDir: path.join(env.tmpDir, 'agents', 'eng-2'),
        launchCwd: path.join(env.tmpDir, 'agents', 'eng-2'),
      });
      env.agentsRepo.createAgent({
        id: 'eng-3',
        nodeId: env.peerId,
        name: '工程 3 号',
        isCoordinator: false,
        provider: 'codex',
        sessionId: 'sess-eng-3',
        workspaceDir: path.join(env.tmpDir, 'agents', 'eng-3'),
        launchCwd: path.join(env.tmpDir, 'agents', 'eng-3'),
      });

      const service = createGroupChatService({
        repository: env.groupRepo,
        agentsRepository: env.agentsRepo,
        syncService: env.syncService,
        getNodeId: () => env.peerId,
        getNodeName: () => env.nodeName,
        assetsDir: env.assetsDir,
      });

      const dispatched: DispatchManagedPtyInput[] = [];
      const coordinator = createGroupChatCoordinator({
        workbenchRoot: env.tmpDir,
        groupChatService: service,
        tasksService: { readTask: async () => null },
        syncService: env.syncService,
        agentsRepository: env.agentsRepo,
        dispatchPty: (input) => {
          dispatched.push(input);
          return {
            status: 'reused',
            provider: input.provider,
            sessionId: input.sessionId ?? 'sess-x',
            ptyKey: `pty:${input.agentId ?? input.taskId}`,
            cwd: input.cwd,
          };
        },
        listTaskPtySnapshots: () => [],
        listAllPtySnapshots: () => [],
        subscribePtyLifecycle: () => () => {},
        registerHotPtyProtection: () => () => {},
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
        deliveryConfirmDelayMs: 0,
        maxAgentDmHops: 2,
      });
      coordinator.start();

      try {
        // 1. Coordinator mentions `eng-2` in Main Group -> wakes `eng-2` with real sender "星期五" (not "用户").
        await service.sendMessage({
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'owner',
          senderName: '星期五',
          agentId: OWNER_TASK_ID,
          taskId: OWNER_TASK_ID,
          sessionId: 'sess-friday',
          mentions: [buildCanonicalAgentKey(env.peerId, 'eng-2')],
          content: '@工程 2 号 总控请你确认一下接口',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));

        assert.equal(dispatched.length, 1);
        assert.equal(dispatched[0]!.agentId, 'eng-2');
        assert.ok(dispatched[0]!.prompt.includes('星期五 @了你'));
        assert.ok(dispatched[0]!.prompt.includes('MacBook · 星期五'));
        assert.ok(!dispatched[0]!.prompt.includes('用户 @了你'));

        // 2. Plain text `@工程 2 号` & `mentions: ['all']` & self-mention -> 0 new dispatches!
        await service.sendMessage({
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'member',
          senderName: '工程 1 号',
          agentId: 'eng-1',
          taskId: 'eng-1',
          sessionId: 'sess-eng-1',
          mentions: [],
          content: '@工程 2 号 纯文本不唤醒',
        });
        await service.sendMessage({
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'member',
          senderName: '工程 1 号',
          agentId: 'eng-1',
          taskId: 'eng-1',
          sessionId: 'sess-eng-1',
          mentions: ['all'],
          content: '@all 总群禁止广播全员',
        });
        await service.sendMessage({
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'member',
          senderName: '工程 1 号',
          agentId: 'eng-1',
          taskId: 'eng-1',
          sessionId: 'sess-eng-1',
          mentions: [buildCanonicalAgentKey(env.peerId, 'eng-1')],
          content: '@工程 1 号 自己点自己不唤醒',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));
        assert.equal(dispatched.length, 1);

        // 3. Cross-node member (`node-win` Win 工程) mentions local `eng-2` (hop #1) -> wakes `eng-2` with `[Win工作机 · Win 工程]`!
        await service.sendMessage({
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'member',
          senderName: 'Win 工程',
          nodeId: 'node-win',
          nodeName: 'Win工作机',
          agentId: 'win-eng',
          taskId: 'win-eng',
          mentions: [
            buildCanonicalAgentKey(env.peerId, 'eng-2'),
            `session:${env.peerId}:eng-2:sess-eng-2`,
          ],
          content: '@工程 2 号 跨节点发来联调请求',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));

        assert.equal(dispatched.length, 2);
        assert.equal(dispatched[1]!.agentId, 'eng-2');
        assert.ok(dispatched[1]!.prompt.includes('Win 工程 @了你'));
        assert.ok(dispatched[1]!.prompt.includes('[Win工作机 · Win 工程]'));

        // 4. Local member `eng-2` mentions `eng-1` (pair `(eng-1, eng-2)` hop #1, within limit 2) -> wakes `eng-1`!
        await service.sendMessage({
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'member',
          senderName: '工程 2 号',
          agentId: 'eng-2',
          taskId: 'eng-2',
          sessionId: 'sess-eng-2',
          mentions: [buildCanonicalAgentKey(env.peerId, 'eng-1')],
          content: '@工程 1 号 收到请看下第 1 轮',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));

        assert.equal(dispatched.length, 3);
        assert.equal(dispatched[2]!.agentId, 'eng-1');
        assert.ok(dispatched[2]!.prompt.includes('工程 2 号 @了你'));

        // 5. `eng-1` replies mentioning `eng-2` (pair `(eng-1, eng-2)` hop #2, boundary `<= 2`) -> still allowed!
        await service.sendMessage({
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'member',
          senderName: '工程 1 号',
          agentId: 'eng-1',
          taskId: 'eng-1',
          sessionId: 'sess-eng-1',
          mentions: [buildCanonicalAgentKey(env.peerId, 'eng-2')],
          content: '@工程 2 号 第 2 轮仍在配额内',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));

        assert.equal(dispatched.length, 4);
        assert.equal(dispatched[3]!.agentId, 'eng-2');

        // 6. Pair `(eng-1, eng-2)` hop #3 exceeds `maxAgentDmHops=2` -> blocks `(eng-1, eng-2)` and alerts local coordinator!
        await service.sendMessage({
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'member',
          senderName: '工程 2 号',
          agentId: 'eng-2',
          taskId: 'eng-2',
          sessionId: 'sess-eng-2',
          mentions: [buildCanonicalAgentKey(env.peerId, 'eng-1')],
          content: '@工程 1 号 第 3 轮应被防循环拦住',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));

        assert.equal(
          dispatched.some((d) => d.agentId === 'eng-1' && d.prompt.includes('第 3 轮应被防循环拦住')),
          false,
          'Loop breaker MUST block member wakeup for looping pair after maxAgentDmHops',
        );
        const sysAlerts = env.groupRepo
          .listMessages({ channelId: MAIN_GROUP_CHANNEL_ID, limit: 20 })
          .messages.filter((m) => m.kind === 'system_fallback' && m.content.includes('总工作群'));
        assert.equal(sysAlerts.length, 1);

        // 7. Pair isolation (both same-message multi-mention AND third-party sender):
        //    While `(eng-1, eng-2)` is paused:
        //    (a) a SINGLE message from `eng-2` mentioning BOTH `eng-1` (paused) AND `eng-3` (unpaused)
        //        MUST block `eng-1` while STILL waking `eng-3`!
        await service.sendMessage({
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'member',
          senderName: '工程 2 号',
          agentId: 'eng-2',
          taskId: 'eng-2',
          sessionId: 'sess-eng-2',
          mentions: [
            buildCanonicalAgentKey(env.peerId, 'eng-1'),
            buildCanonicalAgentKey(env.peerId, 'eng-3'),
          ],
          content: '@工程 1 号 @工程 3 号 同条消息点名第三人不应连坐',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));

        assert.equal(
          dispatched.some((d) => d.agentId === 'eng-1' && d.prompt.includes('同条消息点名第三人不应连坐')),
          false,
          'Paused pair `(eng-1, eng-2)` MUST remain blocked in multi-mention message',
        );
        assert.equal(
          dispatched.some((d) => d.agentId === 'eng-3' && d.prompt.includes('同条消息点名第三人不应连坐')),
          true,
          'Unrelated third party `eng-3` in the SAME message MUST NOT be collaterally blocked',
        );

        //    (b) an unrelated third-party sender (`win-eng`) mentioning `eng-1` MUST NOT be blocked!
        await service.sendMessage({
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'member',
          senderName: 'Win 工程',
          nodeId: 'node-win',
          nodeName: 'Win工作机',
          agentId: 'win-eng',
          taskId: 'win-eng',
          sessionId: 'sess-win-eng',
          mentions: [buildCanonicalAgentKey(env.peerId, 'eng-1')],
          content: '@工程 1 号 第三方成员不受前一对限流影响',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));

        assert.equal(
          dispatched.some((d) => d.agentId === 'eng-1' && d.prompt.includes('第三方成员不受前一对限流影响')),
          true,
          'Loop breaker on one member pair MUST NOT block a third member',
        );

        // 8. User message resets the main-group loop breaker so `(eng-1, eng-2)` can wake again!
        await service.sendMessage({
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'user',
          senderName: '黄皮耗子',
          mentions: [buildCanonicalAgentKey(env.peerId, 'eng-1')],
          content: '@工程 1 号 我介入了，继续吧',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));
        await service.sendMessage({
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'member',
          senderName: '工程 1 号',
          agentId: 'eng-1',
          taskId: 'eng-1',
          sessionId: 'sess-eng-1',
          mentions: [buildCanonicalAgentKey(env.peerId, 'eng-2')],
          content: '@工程 2 号 重置后恢复唤醒',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));

        assert.ok(
          dispatched.some((d) => d.agentId === 'eng-2' && d.prompt.includes('重置后恢复唤醒')),
          'User message should reset main-group loop breaker',
        );
      } finally {
        coordinator.stop();
      }
    } finally {
      env.cleanup();
    }
  });
});

describe('structured mentions preserve case-sensitive identities', () => {
  it('canonicalizes syntax and reserved tokens without folding identifiers', () => {
    assert.deepEqual(validateAndNormalizeMentions([
      '@AGENT:node-A:qa-A', 'agent:node-A:qa-A', 'agent:node-A:qa-a', 'agent:node-a:qa-A',
      'ALL', 'all', 'User:Global', 'user:global', 'node-A:t:s', 'session:node-A:t:s',
    ]), {
      valid: ['agent:node-A:qa-A', 'agent:node-A:qa-a', 'agent:node-a:qa-A', 'all', 'user:global', 'session:node-A:t:s'],
      invalid: [],
    });
  });

  it('matches the local coordinator by exact peer and agent ID', () => {
    const options = { selfPeerId: 'node-A', localCoordinatorAgentIds: ['qa-A'] };
    assert.equal(messageMentionsLocalOwner({ mentions: ['agent:node-A:qa-A'] }, options), true);
    assert.equal(messageMentionsLocalOwner({ mentions: ['agent:node-A:qa-a', 'agent:node-a:qa-A'] }, options), false);
  });

  it('preserves the existing artifact deduplication rule on direct insert', () => {
    const env = createMainMentionEnv();
    try {
      const message = makeMainMsg({
        artifacts: ['file.md', 'File.md'],
        mentions: ['agent:node-A:qa-A', 'agent:node-A:qa-a', 'agent:node-A:qa-A'],
      });
      env.groupRepo.insertMessage(message);
      const saved = env.groupRepo.getMessageByUid(message.msgUid);
      assert.deepEqual(saved?.artifacts, ['file.md']);
      assert.deepEqual(saved?.mentions, message.mentions.slice(0, 2));
    } finally {
      env.cleanup();
    }
  });

  for (const useSync of [true, false]) {
    it(`keeps both orders and wakes each target once in main and project groups (sync=${useSync})`, async (t) => {
      const env = createMainMentionEnv('node-A');
      t.after(env.cleanup);
      const service = createGroupChatService({
        repository: env.groupRepo,
        agentsRepository: env.agentsRepo,
        syncService: useSync ? env.syncService : undefined,
        getNodeId: () => env.peerId,
        getNodeName: () => env.nodeName,
        isPeerOnline: () => true,
        assetsDir: env.assetsDir,
      });
      const members = [
        { agentNodeId: 'node-A', agentId: 'qa-A', sessionId: 'sid-1' },
        { agentNodeId: 'node-A', agentId: 'qa-a', sessionId: 'sid-2' },
        { agentNodeId: 'node-a', agentId: 'qa-A', sessionId: 'sid-3' },
      ];
      const { channel } = service.ensureProjectGroupChannel({
        projectId: 'case', projectTitle: 'Case', members, announceOnCreate: false,
      });
      const delivered: GroupMessageRecord[] = [];
      t.after(service.onMessageCreated((message) => delivered.push(message)));
      for (const channelId of [MAIN_GROUP_CHANNEL_ID, channel.id]) {
        for (const [orderIdx, order] of [members, [...members].reverse()].entries()) {
          const expected = order.map((m) => buildCanonicalAgentKey(m.agentNodeId, m.agentId));
          const { message } = await service.sendMessage({
            channelId, senderType: 'user', senderName: 'Tester', content: '请各自确认',
            mentions: [...expected, ...expected],
            msgUid: `mention-order-${channelId}-${orderIdx}`,
          });
          assert.deepEqual(message.mentions, expected);
          assert.deepEqual(env.groupRepo.getMessageByUid(message.msgUid)?.mentions, expected);
          assert.equal(delivered.length, 1);
          const wake = delivered.shift()!;
          assert.deepEqual(wake.mentions, expected);
          for (const selfPeerId of ['node-A', 'node-a']) {
            const local = order.filter((m) => m.agentNodeId === selfPeerId);
            const localAgents = local.map((m) => ({
              id: m.agentId, name: m.agentId, isCoordinator: false, sessionId: m.sessionId,
            }));
            const options = { selfPeerId, localAgents };
            const targets = channelId === MAIN_GROUP_CHANNEL_ID
              ? resolveMainGroupUserMentionTargets(wake, options)
              : resolveProjectGroupWakeTargets(wake, channel, options);
            assert.deepEqual(targets.map((target) => target.agentId), local.map((m) => m.agentId));
          }
        }
      }
    });
  }
});
