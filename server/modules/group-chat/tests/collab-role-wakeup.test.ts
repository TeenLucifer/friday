import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

import {
  buildCanonicalAgentKey,
  USER_GLOBAL_ID,
} from '@shared/sync-contract.js';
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
  buildDmWakeupPrompt,
  buildMainGroupUserMentionPrompt,
  buildOwnerWakeupPrompt,
  buildProjectGroupWakeupPrompt,
  buildProjectOnboardingPrompt,
  createGroupChatCoordinator,
  createGroupChatService,
  MAIN_GROUP_CHANNEL_ID,
  OWNER_TASK_ID,
} from '@/modules/group-chat/index.js';
import { createSyncBlobStore, createSyncRepository, createSyncService } from '@/modules/sync/index.js';
import type { WorkbenchTaskRecord } from '@/modules/tasks/index.js';
import type {
  DispatchManagedPtyInput,
  ManagedPtyLifecycleEvent,
  ManagedPtyStatusSnapshot,
} from '@/modules/websocket/index.js';
import type { GroupMessageRecord } from '@/shared/types.js';

function createRoleWakeupEnv(peerId: string, nodeName: string) {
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-role-wakeup-'));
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

  return {
    db,
    peerId,
    nodeName,
    tmpDir,
    assetsDir,
    groupRepo,
    agentsRepo,
    syncRepo,
    syncService,
    cleanup,
  };
}

function makeTaskRecord(
  id: string,
  title: string,
  taskDir: string,
  repos: string[] = ['friday'],
): WorkbenchTaskRecord {
  fs.mkdirSync(taskDir, { recursive: true });
  return {
    id,
    title,
    status: 'in_progress',
    priority: 'medium',
    repos,
    sessions: [],
    taskDir,
    readmePath: path.join(taskDir, 'README.md'),
    checklist: { done: 0, total: 0 },
    files: [],
    createdAt: '2026-12-13T13:00:00.000Z',
    updatedAt: '2026-12-13T13:00:00.000Z',
  };
}

function makeSampleMessage(overrides: Partial<GroupMessageRecord> = {}): GroupMessageRecord {
  return {
    msgUid: 'msg-sample-1',
    sortKey: '1797167688167_0000_node-mac:a:000001',
    channelId: 'project:00000000-0000-4000-8000-000000000001',
    senderType: 'user',
    senderName: '老板',
    nodeId: 'node-mac',
    nodeName: 'MacBook',
    taskId: null,
    taskTitle: null,
    agentId: null,
    sessionId: null,
    provider: null,
    avatarPokemonId: null,
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '开工推进',
    artifacts: [],
    attachments: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: '2026-12-13T13:15:00.000Z',
    ...overrides,
  };
}

function makePtySnapshot(options: {
  ptyKey: string;
  taskId: string;
  provider: string;
  sessionId: string;
  cwd: string;
  busy: boolean;
}): ManagedPtyStatusSnapshot {
  return {
    ptyKey: options.ptyKey,
    taskId: options.taskId,
    provider: options.provider,
    sessionId: options.sessionId,
    cwd: options.cwd,
    alive: true,
    busy: options.busy,
    state: options.busy ? 'running' : 'idle',
    attachedClients: 0,
    turnCompleted: !options.busy,
    userTypingActive: false,
    externalLockDetected: false,
    recentOutput: '',
    lastDispatchedAt: null,
    lastOutputAt: null,
    agySummary: null,
  };
}

describe('collab-role-wakeup: project-scoped role identity, shared memory.md, batch/queued/cross-node wakeups & onboarding', () => {
  it('formats project group & onboarding prompts by project role, cross-node attribution, and leaves main-group/DM prompts untouched', () => {
    const sampleMsg = makeSampleMessage();

    const pmPrompt = buildProjectGroupWakeupPrompt({
      channelId: sampleMsg.channelId,
      channelTitle: '协作体系 · 项目群',
      targetTaskId: 'pm-agent',
      targetSessionId: 'sess-pm',
      memberRole: 'PM',
      projectId: 'collab-proj',
      projectDir: '/Users/dev/workbench/tasks/collab-proj',
      repos: ['friday'],
      messages: [sampleMsg],
    });
    assert.ok(pmPrompt.includes('本项目身份：PM（遵循 friday-pm skill 推进）'));
    assert.ok(pmPrompt.includes('项目目录：`/Users/dev/workbench/tasks/collab-proj`'));
    assert.ok(pmPrompt.includes('关联仓库：`friday`'));
    assert.ok(
      pmPrompt.includes(
        '项目经验文档：`/Users/dev/workbench/tasks/collab-proj/memory.md`（开干前先读；有环境约定、红线或踩坑经验，按文档头规则直接补充更新）',
      ),
    );
    assert.ok(!pmPrompt.includes('项目所属节点：'));

    const memberPrompt = buildProjectGroupWakeupPrompt({
      channelId: sampleMsg.channelId,
      channelTitle: '协作体系 · 项目群',
      targetTaskId: 'dev-agent',
      memberRole: 'dev',
      projectId: 'collab-proj',
      projectDir: 'D:\\workbench\\tasks\\collab-proj\\',
      repos: ['friday'],
      messages: [sampleMsg],
    });
    assert.ok(memberPrompt.includes('本项目身份：成员（按当前任务加载对应岗位 skill）'));
    assert.ok(!memberPrompt.includes('friday-pm'));
    assert.ok(memberPrompt.includes('项目经验文档：`D:\\workbench\\tasks\\collab-proj\\memory.md`'));

    const crossNodePmPrompt = buildProjectGroupWakeupPrompt({
      channelId: sampleMsg.channelId,
      channelTitle: '协作体系 · 项目群',
      targetTaskId: 'win-pm',
      memberRole: 'pm',
      projectId: 'collab-proj',
      projectDir: null,
      projectNodeId: 'node-mac',
      projectNodeName: 'MacBook',
      isCrossNodeProject: true,
      messages: [sampleMsg],
    });
    assert.ok(crossNodePmPrompt.includes('本项目身份：PM（遵循 friday-pm skill 推进）'));
    assert.ok(crossNodePmPrompt.includes('项目所属节点：MacBook (node-mac)'));
    assert.ok(crossNodePmPrompt.includes('项目目录：`tasks/collab-proj`'));
    assert.ok(
      crossNodePmPrompt.includes(
        '项目经验文档：`tasks/collab-proj/memory.md`（位于项目所属节点 MacBook (node-mac)，开干前先读；有环境约定、红线或踩坑经验，按文档头规则直接补充更新）',
      ),
    );

    const pmOnboard = buildProjectOnboardingPrompt({
      projectId: 'collab-proj',
      projectTitle: '协作体系',
      projectDir: '/Users/dev/workbench/tasks/collab-proj',
      repos: ['friday'],
      projectChannelId: sampleMsg.channelId,
      agentId: 'pm-agent',
      memberRole: 'pm',
    });
    assert.ok(pmOnboard.includes('friday-pm'));
    assert.ok(pmOnboard.includes('README.md'));
    assert.ok(pmOnboard.includes('/Users/dev/workbench/tasks/collab-proj/memory.md'));
    assert.ok(!pmOnboard.includes('写入你自己的'));

    const memberOnboard = buildProjectOnboardingPrompt({
      projectId: 'collab-proj',
      projectTitle: '协作体系',
      projectDir: '/Users/dev/workbench/tasks/collab-proj',
      projectChannelId: sampleMsg.channelId,
      agentId: 'dev-agent',
      memberRole: 'member',
    });
    assert.ok(memberOnboard.includes('本项目身份：成员（按当前任务加载对应岗位 skill）'));
    assert.ok(memberOnboard.includes('README.md'));
    assert.ok(memberOnboard.includes('/Users/dev/workbench/tasks/collab-proj/memory.md'));
    assert.ok(!memberOnboard.includes('friday-pm'));
    assert.ok(!memberOnboard.includes('写入你自己的'));

    // Main group & DM prompts MUST stay untouched (zero project role / project memory injection).
    const ownerPrompt = buildOwnerWakeupPrompt([sampleMsg]);
    const mainMentionPrompt = buildMainGroupUserMentionPrompt({
      targetTaskId: 'dev-agent',
      messages: [sampleMsg],
    });
    const dmPrompt = buildDmWakeupPrompt({
      channelId: 'dm:agent:node-mac:dev-agent__user:global',
      targetTaskId: 'dev-agent',
      messages: [sampleMsg],
    });
    for (const nonProjectPrompt of [ownerPrompt, mainMentionPrompt, dmPrompt]) {
      assert.ok(!nonProjectPrompt.includes('本项目身份：'));
      assert.ok(!nonProjectPrompt.includes('项目经验文档：'));
      assert.ok(!nonProjectPrompt.includes('friday-pm'));
    }
  });

  it('dynamically resolves per-(recipient, project) role across two projects and mixed @all batch wakeups', async () => {
    const env = createRoleWakeupEnv('node-mac', 'MacBook');
    try {
      const projADir = path.join(env.tmpDir, 'tasks', 'proj-a');
      const projBDir = path.join(env.tmpDir, 'tasks', 'proj-b');
      const tasksMap = new Map<string, WorkbenchTaskRecord>([
        ['proj-a', makeTaskRecord('proj-a', '项目 A', projADir, ['friday'])],
        ['proj-b', makeTaskRecord('proj-b', '项目 B', projBDir, ['claudecodeui'])],
      ]);

      env.agentsRepo.createAgent({
        id: 'alice',
        nodeId: env.peerId,
        name: 'Alice',
        isCoordinator: false,
        provider: 'codex',
        sessionId: 'sess-alice',
        workspaceDir: path.join(env.tmpDir, 'agents', 'alice'),
        launchCwd: env.tmpDir,
      });
      env.agentsRepo.createAgent({
        id: 'bob',
        nodeId: env.peerId,
        name: 'Bob',
        isCoordinator: false,
        provider: 'claude',
        sessionId: 'sess-bob',
        workspaceDir: path.join(env.tmpDir, 'agents', 'bob'),
        launchCwd: path.join(env.tmpDir, 'agents', 'bob'),
      });

      const membersByProject = new Map<string, Array<{
        agentId: string;
        agentNodeId: string;
        memberRole: string;
        agent?: { sessionId?: string | null; isCoordinator?: boolean | null };
      }>>([
        [
          'proj-a',
          [
            { agentId: 'alice', agentNodeId: env.peerId, memberRole: 'pm', agent: { sessionId: 'sess-alice', isCoordinator: false } },
            { agentId: 'bob', agentNodeId: env.peerId, memberRole: 'dev', agent: { sessionId: 'sess-bob', isCoordinator: false } },
          ],
        ],
        [
          'proj-b',
          [
            { agentId: 'alice', agentNodeId: env.peerId, memberRole: 'member', agent: { sessionId: 'sess-alice', isCoordinator: false } },
            { agentId: 'bob', agentNodeId: env.peerId, memberRole: 'pm', agent: { sessionId: 'sess-bob', isCoordinator: false } },
          ],
        ],
      ]);

      const service = createGroupChatService({
        repository: env.groupRepo,
        agentsRepository: env.agentsRepo,
        syncService: env.syncService,
        getNodeId: () => env.peerId,
        getNodeName: () => env.nodeName,
        assetsDir: env.assetsDir,
      });

      const { channel: chA } = service.ensureProjectGroupChannel({
        projectId: 'proj-a',
        projectNodeId: env.peerId,
        projectTitle: '项目 A',
        members: [
          { agentId: 'alice', agentNodeId: env.peerId, name: 'Alice', memberRole: 'pm' },
          { agentId: 'bob', agentNodeId: env.peerId, name: 'Bob', memberRole: 'dev' },
        ],
      });
      const { channel: chB } = service.ensureProjectGroupChannel({
        projectId: 'proj-b',
        projectNodeId: env.peerId,
        projectTitle: '项目 B',
        members: [
          { agentId: 'alice', agentNodeId: env.peerId, name: 'Alice', memberRole: 'member' },
          { agentId: 'bob', agentNodeId: env.peerId, name: 'Bob', memberRole: 'pm' },
        ],
      });

      const dispatched: DispatchManagedPtyInput[] = [];
      const coordinator = createGroupChatCoordinator({
        workbenchRoot: env.tmpDir,
        groupChatService: service,
        tasksService: {
          readTask: async (id) => tasksMap.get(id) ?? null,
          listTaskMembers: async (id) => (membersByProject.get(id) ?? []) as never,
        },
        syncService: env.syncService,
        agentsRepository: env.agentsRepo,
        dispatchPty: (input) => {
          dispatched.push(input);
          return {
            status: 'reused',
            provider: input.provider,
            sessionId: input.sessionId ?? 'sess-new',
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
      });
      coordinator.start();

      try {
        // 1. Single `@all` batch in Project A: Alice is PM, Bob is member!
        await service.sendMessage({
          channelId: chA.id,
          senderType: 'user',
          senderName: '老板',
          mentions: ['all'],
          content: '项目 A 全员开工',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));

        const aAlice = dispatched.find((d) => d.agentId === 'alice' && d.prompt.includes('项目 A 全员开工'));
        const aBob = dispatched.find((d) => d.agentId === 'bob' && d.prompt.includes('项目 A 全员开工'));
        assert.ok(aAlice, 'Alice should be woken in Project A');
        assert.ok(aBob, 'Bob should be woken in Project A');
        assert.equal(aAlice.cwd, path.join(env.tmpDir, 'agents', 'alice'));
        assert.equal(aAlice.sessionId, 'sess-alice');
        assert.ok(aAlice.prompt.includes('本项目身份：PM（遵循 friday-pm skill 推进）'));
        assert.ok(aAlice.prompt.includes(path.join(projADir, 'memory.md')));
        assert.ok(aBob.prompt.includes('本项目身份：成员（按当前任务加载对应岗位 skill）'));
        assert.ok(!aBob.prompt.includes('friday-pm'));
        assert.ok(aBob.prompt.includes(path.join(projADir, 'memory.md')));

        // 2. Single `@all` batch in Project B: roles flip — Alice is member, Bob is PM!
        await service.sendMessage({
          channelId: chB.id,
          senderType: 'user',
          senderName: '老板',
          mentions: ['all'],
          content: '项目 B 全员对齐',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));

        const bAlice = dispatched.find((d) => d.agentId === 'alice' && d.prompt.includes('项目 B 全员对齐'));
        const bBob = dispatched.find((d) => d.agentId === 'bob' && d.prompt.includes('项目 B 全员对齐'));
        assert.ok(bAlice, 'Alice should be woken in Project B');
        assert.ok(bBob, 'Bob should be woken in Project B');
        assert.ok(bAlice.prompt.includes('本项目身份：成员（按当前任务加载对应岗位 skill）'));
        assert.ok(!bAlice.prompt.includes('friday-pm'));
        assert.ok(bAlice.prompt.includes(path.join(projBDir, 'memory.md')));
        assert.ok(bBob.prompt.includes('本项目身份：PM（遵循 friday-pm skill 推进）'));
        assert.ok(bBob.prompt.includes(path.join(projBDir, 'memory.md')));

        // 3. Main group & DM wakeups MUST NOT receive project identity or project memory.md guidance.
        const dmRes = await service.ensureDmChannel({
          toAgentId: 'alice',
          toNodeId: env.peerId,
        });
        await service.sendMessage({
          channelId: dmRes.channel.id,
          senderType: 'user',
          senderName: '老板',
          content: '私聊问候 Alice',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));
        await service.sendMessage({
          channelId: MAIN_GROUP_CHANNEL_ID,
          senderType: 'user',
          senderName: '老板',
          mentions: [buildCanonicalAgentKey(env.peerId, 'alice')],
          content: '总群点名 Alice',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));

        const dmDispatch = dispatched.find((d) => d.prompt.includes('私聊问候 Alice'));
        const mainDispatch = dispatched.find((d) => d.prompt.includes('总群点名 Alice'));
        assert.ok(dmDispatch, 'DM wakeup should dispatch');
        assert.ok(mainDispatch, 'Main group mention wakeup should dispatch');
        for (const nonProj of [dmDispatch, mainDispatch]) {
          assert.ok(!nonProj.prompt.includes('本项目身份：'));
          assert.ok(!nonProj.prompt.includes('项目经验文档：'));
          assert.ok(!nonProj.prompt.includes('friday-pm'));
        }
      } finally {
        coordinator.stop();
      }
    } finally {
      env.cleanup();
    }
  });

  it('queues busy project wakeups, batches multiple triggering messages, and dynamically resolves updated project role on turn_idle flush', async () => {
    const env = createRoleWakeupEnv('node-mac', 'MacBook');
    try {
      const projDir = path.join(env.tmpDir, 'tasks', 'proj-queue');
      const taskRec = makeTaskRecord('proj-queue', '排队测试项目', projDir, ['friday']);
      env.agentsRepo.createAgent({
        id: 'alice',
        nodeId: env.peerId,
        name: 'Alice',
        isCoordinator: false,
        provider: 'codex',
        sessionId: 'sess-alice-q',
        workspaceDir: path.join(env.tmpDir, 'agents', 'alice'),
        launchCwd: path.join(env.tmpDir, 'agents', 'alice'),
      });

      let currentAliceRole = 'member';
      const service = createGroupChatService({
        repository: env.groupRepo,
        agentsRepository: env.agentsRepo,
        syncService: env.syncService,
        getNodeId: () => env.peerId,
        getNodeName: () => env.nodeName,
        assetsDir: env.assetsDir,
      });
      const { channel } = service.ensureProjectGroupChannel({
        projectId: 'proj-queue',
        projectNodeId: env.peerId,
        projectTitle: '排队测试项目',
        members: [{ agentId: 'alice', agentNodeId: env.peerId, name: 'Alice', memberRole: 'member' }],
      });

      let ptyBusy = true;
      const lifecycleHolder: { emit: ((event: ManagedPtyLifecycleEvent) => void) | null } = { emit: null };
      const dispatched: DispatchManagedPtyInput[] = [];
      const currentSnapshot = (): ManagedPtyStatusSnapshot =>
        makePtySnapshot({
          ptyKey: 'pty-alice-q',
          taskId: 'proj-queue', // Intentionally differs from wakeup key `alice::sess-alice-q`!
          provider: 'codex',
          sessionId: 'sess-alice-q',
          cwd: env.tmpDir,
          busy: ptyBusy,
        });

      const coordinator = createGroupChatCoordinator({
        workbenchRoot: env.tmpDir,
        groupChatService: service,
        tasksService: {
          readTask: async (id) => (id === 'proj-queue' ? taskRec : null),
          listTaskMembers: async () =>
            [
              {
                agentId: 'alice',
                agentNodeId: env.peerId,
                memberRole: currentAliceRole,
                agent: { sessionId: 'sess-alice-q', isCoordinator: false },
              },
            ] as never,
        },
        syncService: env.syncService,
        agentsRepository: env.agentsRepo,
        dispatchPty: (input) => {
          dispatched.push(input);
          return {
            status: 'reused',
            provider: input.provider,
            sessionId: input.sessionId ?? 'sess-alice-q',
            ptyKey: 'pty-alice-q',
            cwd: input.cwd,
          };
        },
        listTaskPtySnapshots: () => [currentSnapshot()],
        listAllPtySnapshots: () => [currentSnapshot()],
        subscribePtyLifecycle: (listener) => {
          lifecycleHolder.emit = listener;
          return () => {
            lifecycleHolder.emit = null;
          };
        },
        registerHotPtyProtection: () => () => {},
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
        deliveryConfirmDelayMs: 0,
      });
      coordinator.start();

      try {
        // Two messages arrive while Alice's PTY is busy -> both queued, 0 dispatches.
        await service.sendMessage({
          channelId: channel.id,
          senderType: 'user',
          senderName: '老板',
          mentions: [buildCanonicalAgentKey(env.peerId, 'alice')],
          content: '第一条排队消息',
        });
        await service.sendMessage({
          channelId: channel.id,
          senderType: 'user',
          senderName: '老板',
          mentions: [buildCanonicalAgentKey(env.peerId, 'alice')],
          content: '第二条排队消息',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));
        assert.equal(dispatched.length, 0);

        // Role promoted to `pm` while queued; PTY goes idle -> flushed batch MUST reflect latest PM role & both messages!
        currentAliceRole = 'pm';
        ptyBusy = false;
        lifecycleHolder.emit?.({
          type: 'turn_idle',
          ptyKey: 'pty-alice-q',
          taskId: 'proj-queue',
          provider: 'codex',
          sessionId: 'sess-alice-q',
          cwd: env.tmpDir,
          recentOutput: '',
          lastDispatchedAt: Date.now(),
        });
        await new Promise((resolve) => setTimeout(resolve, 25));

        assert.equal(dispatched.length, 1);
        const prompt = dispatched[0]!.prompt;
        assert.ok(prompt.includes('共 2 条'));
        assert.ok(prompt.includes('第一条排队消息'));
        assert.ok(prompt.includes('第二条排队消息'));
        assert.ok(prompt.includes('本项目身份：PM（遵循 friday-pm skill 推进）'));
        assert.ok(prompt.includes(path.join(projDir, 'memory.md')));
      } finally {
        coordinator.stop();
      }
    } finally {
      env.cleanup();
    }
  });

  it('handles cross-node project ownership (without leaking local taskDir), cross-node message source, and same-agentId isolation across nodes', async () => {
    const winEnv = createRoleWakeupEnv('node-win', 'Win工作机');
    const macEnv = createRoleWakeupEnv('node-mac', 'MacBook');
    try {
      // --- 1. On node-win: project is owned by node-mac; node-win has a local `_friday` task that MUST NEVER leak! ---
      const winLocalFridayDir = path.join(winEnv.tmpDir, 'tasks', '_friday');
      const winLocalTasks = new Map<string, WorkbenchTaskRecord>([
        [OWNER_TASK_ID, makeTaskRecord(OWNER_TASK_ID, 'Win 星期五', winLocalFridayDir, ['win-only-repo'])],
      ]);
      winEnv.agentsRepo.createAgent({
        id: OWNER_TASK_ID,
        nodeId: winEnv.peerId,
        name: 'Win 星期五',
        isCoordinator: true,
        provider: 'codex',
        sessionId: 'sess-win-friday',
        workspaceDir: winLocalFridayDir,
        launchCwd: winLocalFridayDir,
      });
      winEnv.agentsRepo.createAgent({
        id: 'win-dev',
        nodeId: winEnv.peerId,
        name: 'Win 工程',
        isCoordinator: false,
        provider: 'claude',
        sessionId: 'sess-win-dev',
        workspaceDir: path.join(winEnv.tmpDir, 'agents', 'win-dev'),
        launchCwd: path.join(winEnv.tmpDir, 'agents', 'win-dev'),
      });
      const winService = createGroupChatService({
        repository: winEnv.groupRepo,
        agentsRepository: winEnv.agentsRepo,
        syncService: winEnv.syncService,
        getNodeId: () => winEnv.peerId,
        getNodeName: () => winEnv.nodeName,
        resolveRemoteNodeName: (peerId) => (peerId === 'node-mac' ? 'MacBook' : null),
        assetsDir: winEnv.assetsDir,
      });
      const { channel: remoteOwnedCh } = winService.ensureProjectGroupChannel({
        projectId: 'mac-proj',
        projectNodeId: 'node-mac',
        projectTitle: 'Mac 主项目',
        members: [
          { agentId: OWNER_TASK_ID, agentNodeId: 'node-win', name: 'Win 星期五', isCoordinator: true, memberRole: 'pm' },
          { agentId: 'win-dev', agentNodeId: 'node-win', name: 'Win 工程', memberRole: 'member' },
          { agentId: 'mac-lead', agentNodeId: 'node-mac', name: 'Mac 主管', memberRole: 'member' },
        ],
      });

      const winDispatched: DispatchManagedPtyInput[] = [];
      const winCoordinator = createGroupChatCoordinator({
        workbenchRoot: winEnv.tmpDir,
        groupChatService: winService,
        tasksService: {
          readTask: async (id) => winLocalTasks.get(id) ?? null,
        },
        syncService: winEnv.syncService,
        agentsRepository: winEnv.agentsRepo,
        dispatchPty: (input) => {
          winDispatched.push(input);
          return {
            status: 'reused',
            provider: input.provider,
            sessionId: input.sessionId ?? 'sess-win-x',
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
      });
      winCoordinator.start();

      try {
        await winService.sendMessage({
          channelId: remoteOwnedCh.id,
          senderType: 'member',
          senderName: 'Mac 主管',
          nodeId: 'node-mac',
          nodeName: 'MacBook',
          agentId: 'mac-lead',
          taskId: 'mac-lead',
          mentions: ['all'],
          content: '跨节点来自 Mac 的协作消息',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));

        const winPmCall = winDispatched.find((d) => d.agentId === OWNER_TASK_ID);
        const winDevCall = winDispatched.find((d) => d.agentId === 'win-dev');
        assert.ok(winPmCall, 'Remote-owned project PM on Win should be woken');
        assert.ok(winDevCall, 'Remote-owned project member on Win should be woken');

        assert.ok(winPmCall.prompt.includes('本项目身份：PM（遵循 friday-pm skill 推进）'));
        assert.ok(winPmCall.prompt.includes('项目所属节点：MacBook (node-mac)'));
        assert.ok(winPmCall.prompt.includes('项目经验文档：`tasks/mac-proj/memory.md`（位于项目所属节点 MacBook (node-mac)'));
        assert.ok(!winPmCall.prompt.includes(winLocalFridayDir), 'MUST NOT leak local Win _friday taskDir for Mac-owned project');
        assert.ok(!winPmCall.prompt.includes('win-only-repo'), 'MUST NOT leak local Win _friday repos');

        assert.ok(winDevCall.prompt.includes('本项目身份：成员（按当前任务加载对应岗位 skill）'));
        assert.ok(!winDevCall.prompt.includes('friday-pm'));
        assert.ok(winDevCall.prompt.includes('项目所属节点：MacBook (node-mac)'));
        assert.ok(winDevCall.prompt.includes('项目经验文档：`tasks/mac-proj/memory.md`（位于项目所属节点 MacBook (node-mac)'));
      } finally {
        winCoordinator.stop();
      }

      // --- 2. On node-mac: local project receives a cross-node message from node-win, and BOTH nodes have `_friday` with DIFFERENT roles! ---
      const macProjDir = path.join(macEnv.tmpDir, 'tasks', 'mac-proj');
      const macTask = makeTaskRecord('mac-proj', 'Mac 主项目', macProjDir, ['friday']);
      macEnv.agentsRepo.createAgent({
        id: OWNER_TASK_ID,
        nodeId: macEnv.peerId,
        name: 'Mac 星期五',
        isCoordinator: true,
        provider: 'codex',
        sessionId: 'sess-mac-friday',
        workspaceDir: path.join(macEnv.tmpDir, 'tasks', '_friday'),
        launchCwd: path.join(macEnv.tmpDir, 'tasks', '_friday'),
      });
      const macService = createGroupChatService({
        repository: macEnv.groupRepo,
        agentsRepository: macEnv.agentsRepo,
        syncService: macEnv.syncService,
        getNodeId: () => macEnv.peerId,
        getNodeName: () => macEnv.nodeName,
        assetsDir: macEnv.assetsDir,
      });
      const { channel: macCh } = macService.ensureProjectGroupChannel({
        projectId: 'mac-proj',
        projectNodeId: macEnv.peerId,
        projectTitle: 'Mac 主项目',
        members: [
          // Win's `_friday` is PM, while Mac's `_friday` is only a regular member!
          { agentId: OWNER_TASK_ID, agentNodeId: 'node-win', name: 'Win 星期五', isCoordinator: true, memberRole: 'pm' },
          { agentId: 'win-dev', agentNodeId: 'node-win', name: 'Win 工程', memberRole: 'member' },
          { agentId: OWNER_TASK_ID, agentNodeId: 'node-mac', name: 'Mac 星期五', isCoordinator: true, memberRole: 'member' },
        ],
      });

      const macDispatched: DispatchManagedPtyInput[] = [];
      const macCoordinator = createGroupChatCoordinator({
        workbenchRoot: macEnv.tmpDir,
        groupChatService: macService,
        tasksService: {
          readTask: async (id) => (id === 'mac-proj' ? macTask : null),
          listTaskMembers: async () =>
            [
              // Deliberately list remote `node-win`'s `_friday` (pm) FIRST before local `node-mac`'s `_friday` (member)!
              { agentId: OWNER_TASK_ID, agentNodeId: 'node-win', memberRole: 'pm', agent: { isCoordinator: true } },
              {
                agentId: OWNER_TASK_ID,
                agentNodeId: 'node-mac',
                memberRole: 'member',
                agent: { sessionId: 'sess-mac-friday', isCoordinator: true },
              },
            ] as never,
        },
        syncService: macEnv.syncService,
        agentsRepository: macEnv.agentsRepo,
        dispatchPty: (input) => {
          macDispatched.push(input);
          return {
            status: 'reused',
            provider: input.provider,
            sessionId: input.sessionId ?? 'sess-mac-friday',
            ptyKey: 'pty-mac-friday',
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
      });
      macCoordinator.start();

      try {
        await macService.sendMessage({
          channelId: macCh.id,
          senderType: 'member',
          senderName: 'Win 工程',
          nodeId: 'node-win',
          nodeName: 'Win工作机',
          agentId: 'win-dev',
          taskId: 'win-dev',
          mentions: [buildCanonicalAgentKey('node-mac', OWNER_TASK_ID)],
          content: 'Win 发往 Mac 成员的消息',
        });
        await new Promise((resolve) => setTimeout(resolve, 25));

        assert.equal(macDispatched.length, 1);
        const prompt = macDispatched[0]!.prompt;
        assert.ok(prompt.includes('本项目身份：成员（按当前任务加载对应岗位 skill）'));
        assert.ok(!prompt.includes('friday-pm'), 'MUST NOT inherit remote node-win _friday PM role');
        assert.ok(prompt.includes(path.join(macProjDir, 'memory.md')));
        assert.ok(!prompt.includes('项目所属节点：'));
      } finally {
        macCoordinator.stop();
      }
    } finally {
      winEnv.cleanup();
      macEnv.cleanup();
    }
  });

  it('delivers role-aware onboarding prompts (local PM, local member, queued busy flush, and remote agent welcome) without personal memory.md instruction', async () => {
    const env = createRoleWakeupEnv('node-mac', 'MacBook');
    try {
      const projDir = path.join(env.tmpDir, 'tasks', 'proj-onboard');
      const taskRec = makeTaskRecord('proj-onboard', '入组测试项目', projDir, ['friday']);

      env.agentsRepo.createAgent({
        id: 'pm-new',
        nodeId: env.peerId,
        name: 'PM 新人',
        isCoordinator: false,
        provider: 'codex',
        sessionId: 'sess-pm-new',
        workspaceDir: path.join(env.tmpDir, 'agents', 'pm-new'),
        launchCwd: path.join(env.tmpDir, 'agents', 'pm-new'),
      });
      env.agentsRepo.createAgent({
        id: 'dev-new',
        nodeId: env.peerId,
        name: '研发新人',
        isCoordinator: false,
        provider: 'claude',
        sessionId: 'sess-dev-new',
        workspaceDir: path.join(env.tmpDir, 'agents', 'dev-new'),
        launchCwd: path.join(env.tmpDir, 'agents', 'dev-new'),
      });

      const service = createGroupChatService({
        repository: env.groupRepo,
        agentsRepository: env.agentsRepo,
        syncService: env.syncService,
        getNodeId: () => env.peerId,
        getNodeName: () => env.nodeName,
        assetsDir: env.assetsDir,
      });
      const { channel } = service.ensureProjectGroupChannel({
        projectId: 'proj-onboard',
        projectNodeId: env.peerId,
        projectTitle: '入组测试项目',
        members: [
          { agentId: OWNER_TASK_ID, agentNodeId: env.peerId, name: '星期五', isCoordinator: true, memberRole: 'member' },
          { agentId: 'pm-new', agentNodeId: env.peerId, name: 'PM 新人', memberRole: 'pm' },
          { agentId: 'dev-new', agentNodeId: env.peerId, name: '研发新人', memberRole: 'member' },
          { agentId: 'win-pm', agentNodeId: 'node-win', name: 'Win PM', memberRole: 'pm' },
        ],
      });

      let devBusy = true;
      const lifecycleHolder: { emit: ((event: ManagedPtyLifecycleEvent) => void) | null } = { emit: null };
      const dispatched: DispatchManagedPtyInput[] = [];
      const devSnapshot = (): ManagedPtyStatusSnapshot =>
        makePtySnapshot({
          ptyKey: 'pty-dev-new',
          taskId: 'proj-onboard',
          provider: 'claude',
          sessionId: 'sess-dev-new',
          cwd: env.tmpDir,
          busy: devBusy,
        });

      const coordinator = createGroupChatCoordinator({
        workbenchRoot: env.tmpDir,
        groupChatService: service,
        tasksService: {
          readTask: async (id) => (id === 'proj-onboard' ? taskRec : null),
          listTaskMembers: async () =>
            [
              { agentId: 'pm-new', agentNodeId: env.peerId, memberRole: 'pm', agent: { sessionId: 'sess-pm-new' } },
              { agentId: 'dev-new', agentNodeId: env.peerId, memberRole: 'member', agent: { sessionId: 'sess-dev-new' } },
            ] as never,
        },
        syncService: env.syncService,
        agentsRepository: env.agentsRepo,
        dispatchPty: (input) => {
          dispatched.push(input);
          return {
            status: 'reused',
            provider: input.provider,
            sessionId: input.sessionId ?? 'sess-x',
            ptyKey: `pty:${input.agentId}`,
            cwd: input.cwd,
          };
        },
        listTaskPtySnapshots: () => [devSnapshot()],
        listAllPtySnapshots: () => [devSnapshot()],
        subscribePtyLifecycle: (listener) => {
          lifecycleHolder.emit = listener;
          return () => {
            lifecycleHolder.emit = null;
          };
        },
        registerHotPtyProtection: () => () => {},
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
        deliveryConfirmDelayMs: 0,
      });
      coordinator.start();

      try {
        // 1. Local PM onboarding (even when caller omits `memberRole`, dynamically resolves `'pm'`!).
        const pmRes = await coordinator.wakeAgentForProjectOnboarding({
          projectId: 'proj-onboard',
          projectTitle: '入组测试项目',
          projectChannelId: channel.id,
          agentId: 'pm-new',
          agentNodeId: env.peerId,
        });
        assert.equal(pmRes.status, 'dispatched');
        const pmCall = dispatched.find((d) => d.agentId === 'pm-new');
        assert.ok(pmCall);
        assert.ok(pmCall.prompt.includes('friday-pm'));
        assert.ok(pmCall.prompt.includes('README.md'));
        assert.ok(pmCall.prompt.includes(path.join(projDir, 'memory.md')));
        assert.ok(!pmCall.prompt.includes('写入你自己的'));

        // 2. Local member onboarding while busy -> queued, then flushed on turn_idle!
        const devQueued = await coordinator.wakeAgentForProjectOnboarding({
          projectId: 'proj-onboard',
          projectTitle: '入组测试项目',
          projectChannelId: channel.id,
          agentId: 'dev-new',
          agentNodeId: env.peerId,
          memberRole: 'member',
        });
        assert.equal(devQueued.status, 'queued_busy');

        devBusy = false;
        lifecycleHolder.emit?.({
          type: 'turn_idle',
          ptyKey: 'pty-dev-new',
          taskId: 'proj-onboard',
          provider: 'claude',
          sessionId: 'sess-dev-new',
          cwd: env.tmpDir,
          recentOutput: '',
          lastDispatchedAt: Date.now(),
        });
        await new Promise((resolve) => setTimeout(resolve, 25));

        const devCall = dispatched.find((d) => d.agentId === 'dev-new');
        assert.ok(devCall);
        assert.ok(devCall.prompt.includes('本项目身份：成员（按当前任务加载对应岗位 skill）'));
        assert.ok(!devCall.prompt.includes('friday-pm'));
        assert.ok(devCall.prompt.includes('README.md'));
        assert.ok(devCall.prompt.includes(path.join(projDir, 'memory.md')));
        assert.ok(!devCall.prompt.includes('写入你自己的'));

        // 3. Remote PM onboarding -> dispatches via targeted remote onboarding transport (ZERO chat welcome message,
        //    works even when no coordinator is in the project group!), and skips cleanly when offline.
        const remoteDispatches: Array<{ targetPeerId: string; payload: Parameters<typeof coordinator.wakeAgentForProjectOnboarding>[0] }> = [];
        coordinator.setRemoteOnboardingDispatcher((targetPeerId, payload) => {
          remoteDispatches.push({ targetPeerId, payload });
          return true;
        });
        const remoteRes = await coordinator.wakeAgentForProjectOnboarding({
          projectNodeId: env.peerId,
          projectId: 'proj-onboard',
          projectTitle: '入组测试项目',
          projectChannelId: channel.id,
          agentId: 'win-pm',
          agentNodeId: 'node-win',
        });
        assert.equal(remoteRes.status, 'remote_notified');
        assert.equal(remoteDispatches.length, 1);
        assert.equal(remoteDispatches[0]!.targetPeerId, 'node-win');
        assert.equal(remoteDispatches[0]!.payload.memberRole, 'pm');
        assert.equal(remoteDispatches[0]!.payload.projectNodeId, env.peerId);
        assert.equal(remoteDispatches[0]!.payload.projectChannelId, channel.id);
        assert.equal(
          env.groupRepo.listMessages({ channelId: channel.id, limit: 10 }).messages.length,
          0,
          'Remote onboarding MUST NOT post a coordinator welcome chat message',
        );

        // 3b. Cross-node receiver isolation (`join` counterexample):
        //     - Remote onboarding frame arrives BEFORE remote channel syncs while local machine has a SAME-ID project (`WRONG-LOCAL`/`WRONG-REPO`).
        //     - Two distinct remote nodes (`node-other`, `node-third`) both own same-ID `proj-onboard` and bind the same busy local agent.
        //     - Missing local target agent (`absent`) returns `skipped: invalid_input` and MUST NOT invoke `dispatchPty`.
        const localSameIdTask = makeTaskRecord('proj-onboard', '本地同名项目', path.join(env.tmpDir, 'WRONG-LOCAL'), ['WRONG-REPO']);
        let joinBusy = true;
        const joinDispatched: DispatchManagedPtyInput[] = [];
        const joinCoord = createGroupChatCoordinator({
          workbenchRoot: env.tmpDir,
          groupChatService: service,
          tasksService: {
            readTask: async (id) => (id === 'proj-onboard' ? localSameIdTask : null),
            listTaskMembers: async () => [],
          },
          syncService: env.syncService,
          agentsRepository: env.agentsRepo,
          dispatchPty: (input) => {
            joinDispatched.push(input);
            return {
              status: 'reused',
              provider: input.provider,
              sessionId: input.sessionId ?? 'sess-pm-new',
              ptyKey: 'pty-join-shared',
              cwd: input.cwd,
            };
          },
          listTaskPtySnapshots: () => [],
          listAllPtySnapshots: () => [
            makePtySnapshot({
              ptyKey: 'pty-join-shared',
              taskId: 'pm-new',
              provider: 'claude',
              sessionId: 'sess-pm-new',
              cwd: env.tmpDir,
              busy: joinBusy,
            }),
          ],
          subscribePtyLifecycle: () => () => {},
          registerHotPtyProtection: () => () => {},
          pollIntervalMs: 0,
          wakeupDebounceMs: 0,
          deliveryConfirmDelayMs: 0,
        });
        joinCoord.start();
        try {
          const rOther = await joinCoord.wakeAgentForProjectOnboarding({
            projectNodeId: 'node-other',
            projectNodeName: '远端节点A',
            projectId: 'proj-onboard',
            projectTitle: '远端同名项目A',
            projectDir: '/foreign/other/proj-onboard',
            repos: ['repo-other'],
            projectChannelId: 'project:other-ch-id',
            agentId: 'pm-new',
            agentNodeId: env.peerId,
            memberRole: 'pm',
          });
          const rThird = await joinCoord.wakeAgentForProjectOnboarding({
            projectNodeId: 'node-third',
            projectNodeName: '远端节点C',
            projectId: 'proj-onboard',
            projectTitle: '远端同名项目C',
            projectDir: '/foreign/third/proj-onboard',
            repos: ['repo-third'],
            projectChannelId: 'project:third-ch-id',
            agentId: 'pm-new',
            agentNodeId: env.peerId,
            memberRole: 'member',
          });
          assert.equal(rOther.status, 'queued_busy');
          assert.equal(rThird.status, 'queued_busy');

          joinBusy = false;
          const joinIdleEv: ManagedPtyLifecycleEvent = {
            type: 'turn_idle',
            ptyKey: 'pty-join-shared',
            taskId: 'pm-new',
            provider: 'claude',
            sessionId: 'sess-pm-new',
            cwd: env.tmpDir,
            recentOutput: '',
            lastDispatchedAt: Date.now(),
          };
          await Promise.all([
            joinCoord.handleLifecycleEvent(joinIdleEv),
            joinCoord.handleLifecycleEvent(joinIdleEv),
            joinCoord.pollManagedPtysOnce(),
          ]);

          assert.equal(joinDispatched.length, 2, 'Both distinct remote owners with same projectId MUST flush once each');
          const otherPrompt = joinDispatched.find((d) => d.prompt.includes('project:other-ch-id'))?.prompt ?? '';
          const thirdPrompt = joinDispatched.find((d) => d.prompt.includes('project:third-ch-id'))?.prompt ?? '';
          assert.ok(otherPrompt.includes('friday-pm'));
          assert.ok(otherPrompt.includes('repo-other'));
          assert.ok(!otherPrompt.includes(channel.id));
          assert.ok(!otherPrompt.includes('WRONG-REPO'));
          assert.ok(!otherPrompt.includes('WRONG-LOCAL'));
          assert.ok(thirdPrompt.includes('repo-third'));
          assert.ok(!thirdPrompt.includes('friday-pm'));
          assert.ok(!thirdPrompt.includes(channel.id));
          assert.ok(!thirdPrompt.includes('WRONG-REPO'));

          const missingRes = await joinCoord.wakeAgentForProjectOnboarding({
            projectNodeId: 'node-other',
            projectId: 'proj-onboard',
            projectTitle: '远端同名项目A',
            projectChannelId: 'project:other-ch-id',
            agentId: 'absent-agent',
            agentNodeId: env.peerId,
            memberRole: 'pm',
          });
          assert.deepEqual(missingRes, { status: 'skipped', reason: 'invalid_input' });
          assert.equal(joinDispatched.length, 2);
        } finally {
          joinCoord.stop();
        }

        // 4. Missing local project MUST NOT leak recipient's own taskDir or repos into project wakeup prompt!
        const absentChannel = service.ensureProjectGroupChannel({
          projectId: 'absent-proj',
          projectNodeId: env.peerId,
          projectTitle: '缺失项目',
          members: [{ agentId: 'pm-new', agentNodeId: env.peerId, memberRole: 'pm' }],
        }).channel;
        const absentDispatched: DispatchManagedPtyInput[] = [];
        const absentCoord = createGroupChatCoordinator({
          workbenchRoot: env.tmpDir,
          groupChatService: service,
          tasksService: {
            readTask: async (id) =>
              id === 'pm-new'
                ? makeTaskRecord('pm-new', '错误任务', path.join(env.tmpDir, 'WRONG-TASK'), ['WRONG-REPO'])
                : null,
            listTaskMembers: async () => [
              {
                projectNodeId: env.peerId,
                projectId: 'absent-proj',
                agentNodeId: env.peerId,
                agentId: 'pm-new',
                memberRole: 'pm',
                joinedAt: '2026-01-01T00:00:00.000Z',
                unboundAt: null,
              },
            ],
          },
          syncService: env.syncService,
          agentsRepository: env.agentsRepo,
          dispatchPty: (input) => {
            absentDispatched.push(input);
            return {
              status: 'reused',
              provider: input.provider,
              sessionId: input.sessionId ?? 'sess-pm-new',
              ptyKey: 'pty-pm-new',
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
        });
        absentCoord.start();
        try {
          await service.sendMessage({
            channelId: absentChannel.id,
            senderType: 'user',
            senderName: '老板',
            mentions: [buildCanonicalAgentKey(env.peerId, 'pm-new')],
            content: '请核对缺失项目路径',
          });
          await new Promise((resolve) => setTimeout(resolve, 25));
          assert.equal(absentDispatched.length, 1);
          assert.ok(!absentDispatched[0]!.prompt.includes('WRONG-TASK'));
          assert.ok(!absentDispatched[0]!.prompt.includes('WRONG-REPO'));
          assert.ok(absentDispatched[0]!.prompt.includes('tasks/absent-proj/memory.md'));
        } finally {
          absentCoord.stop();
        }
      } finally {
        coordinator.stop();
      }
    } finally {
      env.cleanup();
    }
  });
});
