import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import { WebSocketServer } from 'ws';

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
  buildProjectOffboardingPrompt,
  createGroupChatCoordinator,
  createGroupChatService,
  createGroupChatSyncManager,
  OWNER_TASK_ID,
} from '@/modules/group-chat/index.js';
import { createSyncBlobStore, createSyncRepository, createSyncService } from '@/modules/sync/index.js';
import type { WorkbenchTaskRecord } from '@/modules/tasks/index.js';
import type {
  DispatchManagedPtyInput,
  ManagedPtyLifecycleEvent,
  ManagedPtyStatusSnapshot,
} from '@/modules/websocket/index.js';

function createOffboardingEnv(peerId: string, nodeName: string) {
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-leave-wakeup-'));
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

function makeTask(
  id: string,
  title: string,
  taskDir: string,
  overrides: Partial<WorkbenchTaskRecord> = {},
): WorkbenchTaskRecord {
  fs.mkdirSync(taskDir, { recursive: true });
  return {
    id,
    title,
    status: 'in_progress',
    priority: 'medium',
    repos: ['friday'],
    sessions: [],
    taskDir,
    readmePath: path.join(taskDir, 'README.md'),
    checklist: { done: 0, total: 0 },
    files: [],
    createdAt: '2026-12-13T13:00:00.000Z',
    updatedAt: '2026-12-13T13:00:00.000Z',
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

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.fail(`Condition not met within ${timeoutMs}ms`);
}

describe('collab-leave-wakeup: silent offboarding wakeup, strict target verification, busy queueing & cross-node WS delivery', () => {
  it('formats silent offboarding prompt with exact prefix, project memory.md path, remote node attribution, and strict chat silence rule', () => {
    const localPrompt = buildProjectOffboardingPrompt({
      projectNodeId: 'node-mac',
      projectId: 'proj-alpha',
      projectTitle: '协作体系',
      projectDir: '/Users/dev/workbench/tasks/proj-alpha',
      repos: ['friday'],
      agentId: 'eng-1',
      sessionId: 'sess-1',
    });
    assert.ok(localPrompt.startsWith('[项目离组沉淀 · 协作体系] 你已被移出项目'));
    assert.ok(localPrompt.includes('/Users/dev/workbench/tasks/proj-alpha/memory.md'));
    assert.ok(localPrompt.includes('环境约定'));
    assert.ok(localPrompt.includes('红线'));
    assert.ok(localPrompt.includes('踩坑'));
    assert.ok(localPrompt.includes('未完交接项'));
    assert.ok(localPrompt.includes('跳过'));
    assert.ok(localPrompt.includes('严禁'));
    assert.ok(localPrompt.includes('send_group_message'));

    const remotePrompt = buildProjectOffboardingPrompt({
      projectNodeId: 'node-mac',
      projectNodeName: 'MacBook',
      projectId: 'proj-alpha',
      projectTitle: '协作体系',
      projectDir: '/Users/dev/workbench/tasks/proj-alpha',
      agentId: 'win-eng',
      agentNodeId: 'node-win',
      sessionId: 'sess-win',
      isCrossNodeProject: true,
    });
    assert.ok(remotePrompt.startsWith('[项目离组沉淀 · 协作体系] 你已被移出项目'));
    assert.ok(remotePrompt.includes('/Users/dev/workbench/tasks/proj-alpha/memory.md'));
    assert.ok(remotePrompt.includes('位于项目所属节点 MacBook (node-mac)'));
  });

  it('enforces local offboarding guards (coordinator, archived, never-launched, session/provider mismatch, dedupe) and delivers once even after membership removal', async () => {
    const env = createOffboardingEnv('node-mac', 'MacBook');
    try {
      const activeDir = path.join(env.tmpDir, 'tasks', 'proj-live');
      const archivedDir = path.join(env.tmpDir, 'tasks', 'proj-arch');
      const tasksMap = new Map<string, WorkbenchTaskRecord>([
        ['proj-live', makeTask('proj-live', '活跃项目', activeDir)],
        ['proj-arch', makeTask('proj-arch', '归档项目', archivedDir, { status: 'archived' })],
      ]);

      env.agentsRepo.createAgent({
        id: 'friday-high',
        nodeId: env.peerId,
        name: '阿尔宙斯',
        isCoordinator: true,
        provider: 'codex',
        sessionId: 'sess-coord',
        workspaceDir: path.join(env.tmpDir, 'tasks', '_friday'),
        launchCwd: path.join(env.tmpDir, 'tasks', '_friday'),
      });
      env.agentsRepo.createAgent({
        id: 'eng-launched',
        nodeId: env.peerId,
        name: '已启动成员',
        isCoordinator: false,
        provider: 'claude',
        sessionId: 'sess-launched',
        workspaceDir: path.join(env.tmpDir, 'agents', 'eng-launched'),
        launchCwd: path.join(env.tmpDir, 'agents', 'eng-launched'),
      });
      env.agentsRepo.createAgent({
        id: 'eng-never',
        nodeId: env.peerId,
        name: '未启动成员',
        isCoordinator: false,
        provider: 'codex',
        sessionId: null,
        workspaceDir: path.join(env.tmpDir, 'agents', 'eng-never'),
        launchCwd: path.join(env.tmpDir, 'agents', 'eng-never'),
      });

      const service = createGroupChatService({
        repository: env.groupRepo,
        agentsRepository: env.agentsRepo,
        syncService: env.syncService,
        getNodeId: () => env.peerId,
        getNodeName: () => env.nodeName,
        assetsDir: env.assetsDir,
      });
      // Channel deliberately has ZERO members (simulating post-unbind state)!
      const { channel } = service.ensureProjectGroupChannel({
        projectId: 'proj-live',
        projectNodeId: env.peerId,
        projectTitle: '活跃项目',
        members: [],
      });

      const dispatched: DispatchManagedPtyInput[] = [];
      const coordinator = createGroupChatCoordinator({
        workbenchRoot: env.tmpDir,
        groupChatService: service,
        tasksService: {
          readTask: async (id) => tasksMap.get(id) ?? null,
          // Returns empty list (simulating member already removed from project!)
          listTaskMembers: async () => [] as never,
        },
        syncService: env.syncService,
        agentsRepository: env.agentsRepo,
        dispatchPty: (input) => {
          dispatched.push(input);
          return {
            status: 'reused',
            provider: input.provider,
            sessionId: input.sessionId ?? 'unexpected-new',
            ptyKey: `pty:${input.agentId}`,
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

      // 1. Coordinator skipped.
      assert.deepEqual(
        await coordinator.wakeAgentForProjectOffboarding({
          projectNodeId: env.peerId,
          projectId: 'proj-live',
          projectTitle: '活跃项目',
          projectDir: activeDir,
          repos: ['friday'],
          projectChannelId: channel.id,
          agentId: 'friday-high',
          agentNodeId: env.peerId,
          provider: 'codex',
          sessionId: 'sess-coord',
        }),
        { status: 'skipped', reason: 'owner_self' },
      );

      // 2. Archived project skipped.
      assert.deepEqual(
        await coordinator.wakeAgentForProjectOffboarding({
          projectNodeId: env.peerId,
          projectId: 'proj-arch',
          projectTitle: '归档项目',
          projectDir: archivedDir,
          repos: ['friday'],
          projectChannelId: null,
          agentId: 'eng-launched',
          agentNodeId: env.peerId,
          provider: 'claude',
          sessionId: 'sess-launched',
        }),
        { status: 'skipped', reason: 'subtask_or_archived' },
      );

      // 3. Never-launched member skipped.
      assert.deepEqual(
        await coordinator.wakeAgentForProjectOffboarding({
          projectNodeId: env.peerId,
          projectId: 'proj-live',
          projectTitle: '活跃项目',
          projectDir: activeDir,
          repos: ['friday'],
          projectChannelId: channel.id,
          agentId: 'eng-never',
          agentNodeId: env.peerId,
          provider: 'codex',
          sessionId: '',
        }),
        { status: 'skipped', reason: 'never_launched' },
      );

      // 4. Mismatched sessionId or provider skipped (MUST NOT create new session or rebind!).
      assert.deepEqual(
        await coordinator.wakeAgentForProjectOffboarding({
          projectNodeId: env.peerId,
          projectId: 'proj-live',
          projectTitle: '活跃项目',
          projectDir: activeDir,
          repos: ['friday'],
          projectChannelId: channel.id,
          agentId: 'eng-launched',
          agentNodeId: env.peerId,
          provider: 'claude',
          sessionId: 'sess-wrong-old',
        }),
        { status: 'skipped', reason: 'session_mismatch' },
      );
      assert.deepEqual(
        await coordinator.wakeAgentForProjectOffboarding({
          projectNodeId: env.peerId,
          projectId: 'proj-live',
          projectTitle: '活跃项目',
          projectDir: activeDir,
          repos: ['friday'],
          projectChannelId: channel.id,
          agentId: 'eng-launched',
          agentNodeId: env.peerId,
          provider: 'codex',
          sessionId: 'sess-launched',
        }),
        { status: 'skipped', reason: 'session_mismatch' },
      );
      assert.equal(dispatched.length, 0);

      // 5. Valid local offboarding dispatches ONCE into exact `(claude, sess-launched)` with ZERO onSessionBound & ZERO chat messages!
      const okRes = await coordinator.wakeAgentForProjectOffboarding({
        projectNodeId: env.peerId,
        projectId: 'proj-live',
        projectTitle: '活跃项目',
        projectDir: activeDir,
        repos: ['friday'],
        projectChannelId: channel.id,
        agentId: 'eng-launched',
        agentNodeId: env.peerId,
        provider: 'claude',
        sessionId: 'sess-launched',
      });
      assert.equal(okRes.status, 'dispatched');
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0]!.provider, 'claude');
      assert.equal(dispatched[0]!.sessionId, 'sess-launched');
      assert.equal(dispatched[0]!.requireResume, true);
      assert.equal(dispatched[0]!.onSessionBound, undefined);
      assert.ok(dispatched[0]!.prompt.startsWith('[项目离组沉淀 · 活跃项目] 你已被移出项目'));
      assert.ok(dispatched[0]!.prompt.includes(path.join(activeDir, 'memory.md')));
      assert.equal(env.groupRepo.listMessages({ channelId: channel.id, limit: 10 }).messages.length, 0);

      // 6. Duplicate notification of the SAME unbind is deduplicated!
      assert.deepEqual(
        await coordinator.wakeAgentForProjectOffboarding({
          projectNodeId: env.peerId,
          projectId: 'proj-live',
          projectTitle: '活跃项目',
          projectDir: activeDir,
          repos: ['friday'],
          projectChannelId: channel.id,
          agentId: 'eng-launched',
          agentNodeId: env.peerId,
          provider: 'claude',
          sessionId: 'sess-launched',
        }),
        { status: 'skipped', reason: 'deduplicated' },
      );
      assert.equal(dispatched.length, 1);

      // 7. Re-joining the project clears prior offboarding dedupe so a quick subsequent removal STILL wakes once!
      await coordinator.wakeAgentForProjectOnboarding({
        projectId: 'proj-live',
        projectTitle: '活跃项目',
        projectDir: activeDir,
        projectChannelId: channel.id,
        agentId: 'eng-launched',
        agentNodeId: env.peerId,
      });
      const rejoinUnbindRes = await coordinator.wakeAgentForProjectOffboarding({
        projectNodeId: env.peerId,
        projectId: 'proj-live',
        projectTitle: '活跃项目',
        projectDir: activeDir,
        repos: ['friday'],
        projectChannelId: channel.id,
        agentId: 'eng-launched',
        agentNodeId: env.peerId,
        provider: 'claude',
        sessionId: 'sess-launched',
      });
      assert.equal(rejoinUnbindRes.status, 'dispatched');

      // 8. Explicit `unbindEventId` deduplicates identical event IDs while allowing a fresh unbind event immediately.
      const eventARes = await coordinator.wakeAgentForProjectOffboarding({
        projectNodeId: env.peerId,
        projectId: 'proj-live',
        projectTitle: '活跃项目',
        projectDir: activeDir,
        repos: ['friday'],
        projectChannelId: channel.id,
        agentId: 'eng-launched',
        agentNodeId: env.peerId,
        provider: 'claude',
        sessionId: 'sess-launched',
        unbindEventId: 'unbind-evt-A',
      });
      assert.equal(eventARes.status, 'dispatched');
      assert.deepEqual(
        await coordinator.wakeAgentForProjectOffboarding({
          projectNodeId: env.peerId,
          projectId: 'proj-live',
          projectTitle: '活跃项目',
          projectDir: activeDir,
          repos: ['friday'],
          projectChannelId: channel.id,
          agentId: 'eng-launched',
          agentNodeId: env.peerId,
          provider: 'claude',
          sessionId: 'sess-launched',
          unbindEventId: 'unbind-evt-A',
        }),
        { status: 'skipped', reason: 'deduplicated' },
      );
      const eventBRes = await coordinator.wakeAgentForProjectOffboarding({
        projectNodeId: env.peerId,
        projectId: 'proj-live',
        projectTitle: '活跃项目',
        projectDir: activeDir,
        repos: ['friday'],
        projectChannelId: channel.id,
        agentId: 'eng-launched',
        agentNodeId: env.peerId,
        provider: 'claude',
        sessionId: 'sess-launched',
        unbindEventId: 'unbind-evt-B',
      });
      assert.equal(eventBRes.status, 'dispatched');
      assert.equal(env.agentsRepo.getAgent('eng-launched')?.sessionId, 'sess-launched');
    } finally {
      env.cleanup();
    }
  });

  it('queues offboarding while busy, cancels stale queued onboarding for the removed project, and flushes offboarding once on turn_idle', async () => {
    const env = createOffboardingEnv('node-mac', 'MacBook');
    try {
      const projDir = path.join(env.tmpDir, 'tasks', 'proj-busy');
      const taskRec = makeTask('proj-busy', '忙碌离组项目', projDir);
      env.agentsRepo.createAgent({
        id: 'eng-busy',
        nodeId: env.peerId,
        name: '忙碌成员',
        isCoordinator: false,
        provider: 'codex',
        sessionId: 'sess-busy',
        workspaceDir: path.join(env.tmpDir, 'agents', 'eng-busy'),
        launchCwd: path.join(env.tmpDir, 'agents', 'eng-busy'),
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
        projectId: 'proj-busy',
        projectNodeId: env.peerId,
        projectTitle: '忙碌离组项目',
        members: [],
      });

      let ptyBusy = true;
      const lifecycleHolder: { emit: ((event: ManagedPtyLifecycleEvent) => void) | null } = { emit: null };
      const dispatched: DispatchManagedPtyInput[] = [];
      const currentSnapshot = (): ManagedPtyStatusSnapshot =>
        makePtySnapshot({
          ptyKey: 'pty-eng-busy',
          taskId: 'proj-busy',
          provider: 'codex',
          sessionId: 'sess-busy',
          cwd: env.tmpDir,
          busy: ptyBusy,
        });

      const coordinator = createGroupChatCoordinator({
        workbenchRoot: env.tmpDir,
        groupChatService: service,
        tasksService: { readTask: async (id) => (id === 'proj-busy' ? taskRec : null) },
        syncService: env.syncService,
        agentsRepository: env.agentsRepo,
        dispatchPty: (input) => {
          dispatched.push(input);
          return {
            status: 'reused',
            provider: input.provider,
            sessionId: input.sessionId ?? 'sess-busy',
            ptyKey: 'pty-eng-busy',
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
        // 1. Member bound while busy -> onboarding queued.
        const onbRes = await coordinator.wakeAgentForProjectOnboarding({
          projectId: 'proj-busy',
          projectTitle: '忙碌离组项目',
          projectDir: projDir,
          projectChannelId: channel.id,
          agentId: 'eng-busy',
          agentNodeId: env.peerId,
        });
        assert.equal(onbRes.status, 'queued_busy');

        // 2. Member unbound BEFORE becoming idle -> stale onboarding cancelled, offboarding queued!
        const offRes = await coordinator.wakeAgentForProjectOffboarding({
          projectNodeId: env.peerId,
          projectId: 'proj-busy',
          projectTitle: '忙碌离组项目',
          projectDir: projDir,
          repos: ['friday'],
          projectChannelId: channel.id,
          agentId: 'eng-busy',
          agentNodeId: env.peerId,
          provider: 'codex',
          sessionId: 'sess-busy',
        });
        assert.equal(offRes.status, 'queued_busy');
        assert.equal(dispatched.length, 0);

        // 3. PTY becomes idle -> concurrent `turn_idle` x2 + `pollManagedPtysOnce()` MUST dispatch
        //    ONLY ONCE with `requireResume: true`; stale onboarding MUST NOT replay!
        ptyBusy = false;
        const idleEvent: ManagedPtyLifecycleEvent = {
          type: 'turn_idle',
          ptyKey: 'pty-eng-busy',
          taskId: 'proj-busy',
          provider: 'codex',
          sessionId: 'sess-busy',
          cwd: env.tmpDir,
          recentOutput: '',
          lastDispatchedAt: Date.now(),
        };
        await Promise.all([
          coordinator.handleLifecycleEvent(idleEvent),
          coordinator.handleLifecycleEvent(idleEvent),
          coordinator.pollManagedPtysOnce(),
        ]);

        assert.equal(dispatched.length, 1);
        assert.equal(dispatched[0]!.requireResume, true);
        assert.ok(dispatched[0]!.prompt.startsWith('[项目离组沉淀 · 忙碌离组项目] 你已被移出项目'));
        assert.ok(!dispatched[0]!.prompt.includes('[项目入组通知'));

        // Subsequent idle event MUST NOT re-send offboarding.
        lifecycleHolder.emit?.({
          type: 'turn_idle',
          ptyKey: 'pty-eng-busy',
          taskId: 'proj-busy',
          provider: 'codex',
          sessionId: 'sess-busy',
          cwd: env.tmpDir,
          recentOutput: '',
          lastDispatchedAt: Date.now(),
        });
        await new Promise((resolve) => setTimeout(resolve, 25));
        assert.equal(dispatched.length, 1);

        // 4. `quick` counterexample: while busy, join as `member` -> unbind -> within 10s rejoin as `pm` -> idle
        //    MUST deliver ONLY the latest `pm` onboarding (not blocked by prior `member` onboarding dedupe window!).
        ptyBusy = true;
        dispatched.length = 0;
        const qJoin1 = await coordinator.wakeAgentForProjectOnboarding({
          projectNodeId: env.peerId,
          projectId: 'proj-busy',
          projectTitle: '忙碌离组项目',
          projectDir: projDir,
          projectChannelId: channel.id,
          agentId: 'eng-busy',
          agentNodeId: env.peerId,
          memberRole: 'member',
        });
        assert.equal(qJoin1.status, 'queued_busy');
        const qLeave = await coordinator.wakeAgentForProjectOffboarding({
          projectNodeId: env.peerId,
          projectId: 'proj-busy',
          projectTitle: '忙碌离组项目',
          projectDir: projDir,
          projectChannelId: channel.id,
          agentId: 'eng-busy',
          agentNodeId: env.peerId,
          provider: 'codex',
          sessionId: 'sess-busy',
          unbindEventId: 'evt-quick-leave',
        });
        assert.equal(qLeave.status, 'queued_busy');
        const qJoinPm = await coordinator.wakeAgentForProjectOnboarding({
          projectNodeId: env.peerId,
          projectId: 'proj-busy',
          projectTitle: '忙碌离组项目',
          projectDir: projDir,
          projectChannelId: channel.id,
          agentId: 'eng-busy',
          agentNodeId: env.peerId,
          memberRole: 'pm',
        });
        assert.equal(qJoinPm.status, 'queued_busy');
        ptyBusy = false;
        await coordinator.handleLifecycleEvent(idleEvent);
        assert.equal(dispatched.length, 1);
        assert.ok(dispatched[0]!.prompt.startsWith('[项目入组通知'));
        assert.ok(dispatched[0]!.prompt.includes('friday-pm'));

        // 5. `repeat` counterexample: `unbind-1` dispatched -> busy rejoin -> replay old `unbind-1`
        //    MUST return `deduplicated` WITHOUT cancelling queued `rejoin`, then `unbind-2` dispatches freshly!
        dispatched.length = 0;
        const rUnbind1 = await coordinator.wakeAgentForProjectOffboarding({
          projectNodeId: env.peerId,
          projectId: 'proj-busy',
          projectTitle: '忙碌离组项目',
          projectDir: projDir,
          projectChannelId: channel.id,
          agentId: 'eng-busy',
          agentNodeId: env.peerId,
          provider: 'codex',
          sessionId: 'sess-busy',
          unbindEventId: 'evt-repeat-1',
        });
        assert.equal(rUnbind1.status, 'dispatched');
        ptyBusy = true;
        const rRejoin = await coordinator.wakeAgentForProjectOnboarding({
          projectNodeId: env.peerId,
          projectId: 'proj-busy',
          projectTitle: '忙碌离组项目',
          projectDir: projDir,
          projectChannelId: channel.id,
          agentId: 'eng-busy',
          agentNodeId: env.peerId,
          memberRole: 'member',
        });
        assert.equal(rRejoin.status, 'queued_busy');
        const rReplayOld = await coordinator.wakeAgentForProjectOffboarding({
          projectNodeId: env.peerId,
          projectId: 'proj-busy',
          projectTitle: '忙碌离组项目',
          projectDir: projDir,
          projectChannelId: channel.id,
          agentId: 'eng-busy',
          agentNodeId: env.peerId,
          provider: 'codex',
          sessionId: 'sess-busy',
          unbindEventId: 'evt-repeat-1',
        });
        assert.deepEqual(rReplayOld, { status: 'skipped', reason: 'deduplicated' });
        ptyBusy = false;
        await coordinator.handleLifecycleEvent(idleEvent);
        assert.equal(dispatched.length, 2);
        assert.ok(dispatched[0]!.prompt.startsWith('[项目离组沉淀'));
        assert.ok(dispatched[1]!.prompt.startsWith('[项目入组通知'));

        const rUnbind2 = await coordinator.wakeAgentForProjectOffboarding({
          projectNodeId: env.peerId,
          projectId: 'proj-busy',
          projectTitle: '忙碌离组项目',
          projectDir: projDir,
          projectChannelId: channel.id,
          agentId: 'eng-busy',
          agentNodeId: env.peerId,
          provider: 'codex',
          sessionId: 'sess-busy',
          unbindEventId: 'evt-repeat-2',
        });
        assert.equal(rUnbind2.status, 'dispatched');
        assert.equal(dispatched.length, 3);
        assert.ok(dispatched[2]!.prompt.startsWith('[项目离组沉淀'));
      } finally {
        coordinator.stop();
      }
    } finally {
      env.cleanup();
    }
  });

  it('delivers silent offboarding cross-node over /ws/group-sync, verifies target session/provider on remote node, and never posts chat messages', async () => {
    const macEnv = createOffboardingEnv('node-mac', 'MacBook');
    const winEnv = createOffboardingEnv('node-win', 'Win工作机');
    const winServer = http.createServer();
    const winWss = new WebSocketServer({ server: winServer, path: '/ws/group-sync' });

    try {
      const macProjDir = path.join(macEnv.tmpDir, 'tasks', 'proj-cross');
      const macTask = makeTask('proj-cross', '跨机项目', macProjDir);
      winEnv.agentsRepo.createAgent({
        id: 'win-dev',
        nodeId: winEnv.peerId,
        name: 'Win 研发',
        isCoordinator: false,
        provider: 'codex',
        sessionId: 'sess-win-dev',
        workspaceDir: path.join(winEnv.tmpDir, 'agents', 'win-dev'),
        launchCwd: path.join(winEnv.tmpDir, 'agents', 'win-dev'),
      });
      winEnv.agentsRepo.createAgent({
        id: OWNER_TASK_ID,
        nodeId: winEnv.peerId,
        name: 'Win 星期五',
        isCoordinator: true,
        provider: 'codex',
        sessionId: 'sess-win-coord',
        workspaceDir: path.join(winEnv.tmpDir, 'tasks', '_friday'),
        launchCwd: path.join(winEnv.tmpDir, 'tasks', '_friday'),
      });

      const macService = createGroupChatService({
        repository: macEnv.groupRepo,
        agentsRepository: macEnv.agentsRepo,
        syncService: macEnv.syncService,
        getNodeId: () => macEnv.peerId,
        getNodeName: () => macEnv.nodeName,
        assetsDir: macEnv.assetsDir,
      });
      const winService = createGroupChatService({
        repository: winEnv.groupRepo,
        agentsRepository: winEnv.agentsRepo,
        syncService: winEnv.syncService,
        getNodeId: () => winEnv.peerId,
        getNodeName: () => winEnv.nodeName,
        assetsDir: winEnv.assetsDir,
      });

      const winDispatched: DispatchManagedPtyInput[] = [];
      const winCoordinator = createGroupChatCoordinator({
        workbenchRoot: winEnv.tmpDir,
        groupChatService: winService,
        tasksService: { readTask: async () => null },
        syncService: winEnv.syncService,
        agentsRepository: winEnv.agentsRepo,
        dispatchPty: (input) => {
          winDispatched.push(input);
          return {
            status: 'reused',
            provider: input.provider,
            sessionId: input.sessionId ?? 'sess-win-dev',
            ptyKey: 'pty-win-dev',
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

      const macCoordinator = createGroupChatCoordinator({
        workbenchRoot: macEnv.tmpDir,
        groupChatService: macService,
        tasksService: { readTask: async (id) => (id === 'proj-cross' ? macTask : null) },
        syncService: macEnv.syncService,
        agentsRepository: macEnv.agentsRepo,
        listTaskPtySnapshots: () => [],
        listAllPtySnapshots: () => [],
        subscribePtyLifecycle: () => () => {},
        registerHotPtyProtection: () => () => {},
        pollIntervalMs: 0,
        wakeupDebounceMs: 0,
        deliveryConfirmDelayMs: 0,
      });

      const winSync = createGroupChatSyncManager({
        groupChatService: winService,
        syncService: winEnv.syncService,
        onProjectOffboardingWakeup: (payload) =>
          winCoordinator.wakeAgentForProjectOffboarding(payload).then(() => undefined),
      });
      winWss.on('connection', (ws) => {
        winSync.handleSyncConnection(ws);
      });

      await new Promise<void>((resolve) => {
        winServer.listen(0, '127.0.0.1', () => resolve());
      });
      const address = winServer.address();
      assert.ok(address && typeof address === 'object');
      const winUrl = `http://127.0.0.1:${address.port}`;

      const macSync = createGroupChatSyncManager({
        groupChatService: macService,
        syncService: macEnv.syncService,
        nodesService: {
          getSelfId: () => macEnv.peerId,
          listStoredRemoteNodes: () => [
            {
              id: winEnv.peerId,
              peerId: winEnv.peerId,
              name: 'Win工作机',
              url: winUrl,
              token: 'tok-test',
              status: 'online',
              createdAt: '2026-12-13T13:00:00.000Z',
              updatedAt: '2026-12-13T13:00:00.000Z',
            } as never,
          ],
          onNodesChanged: () => () => {},
        },
        initialBackoffMs: 50,
      });
      macCoordinator.setRemoteOffboardingDispatcher((targetPeerId, payload) =>
        macSync.dispatchRemoteProjectOffboarding(targetPeerId, payload),
      );

      winSync.start();
      macSync.start();
      try {
        await waitFor(() => macSync.hasAnyLiveConnectionForPeer(winEnv.peerId));

        // 1. Valid cross-node offboarding Mac -> Win delivers silently to Win `win-dev`!
        const remoteRes = await macCoordinator.wakeAgentForProjectOffboarding({
          projectNodeId: macEnv.peerId,
          projectId: 'proj-cross',
          projectTitle: '跨机项目',
          projectDir: macProjDir,
          repos: ['friday'],
          projectChannelId: null,
          agentId: 'win-dev',
          agentNodeId: winEnv.peerId,
          provider: 'codex',
          sessionId: 'sess-win-dev',
        });
        assert.deepEqual(remoteRes, {
          status: 'remote_notified',
          agentId: 'win-dev',
          agentNodeId: winEnv.peerId,
          projectId: 'proj-cross',
        });

        await waitFor(() => winDispatched.length === 1);
        assert.equal(winDispatched[0]!.agentId, 'win-dev');
        assert.equal(winDispatched[0]!.provider, 'codex');
        assert.equal(winDispatched[0]!.sessionId, 'sess-win-dev');
        assert.ok(winDispatched[0]!.prompt.startsWith('[项目离组沉淀 · 跨机项目] 你已被移出项目'));
        assert.ok(winDispatched[0]!.prompt.includes(path.join(macProjDir, 'memory.md')));
        assert.ok(winDispatched[0]!.prompt.includes('位于项目所属节点 MacBook (node-mac)'));
        assert.equal(macEnv.groupRepo.listMessages({ channelId: 'group', limit: 10 }).messages.length, 0);
        assert.equal(winEnv.groupRepo.listMessages({ channelId: 'group', limit: 10 }).messages.length, 0);

        // 2. Mismatched sessionId sent cross-node is rejected on target node (ZERO new session / rebind)!
        const mismatchRes = await macCoordinator.wakeAgentForProjectOffboarding({
          projectNodeId: macEnv.peerId,
          projectId: 'proj-cross',
          projectTitle: '跨机项目',
          projectDir: macProjDir,
          repos: ['friday'],
          projectChannelId: null,
          agentId: 'win-dev',
          agentNodeId: winEnv.peerId,
          provider: 'codex',
          sessionId: 'sess-stale-different',
        });
        assert.equal(mismatchRes.status, 'remote_notified');
        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.equal(winDispatched.length, 1);

        // 3. Unreachable peer returns skipped (`remote_unavailable`), zero chat messages!
        const offlineRes = await macCoordinator.wakeAgentForProjectOffboarding({
          projectNodeId: macEnv.peerId,
          projectId: 'proj-cross',
          projectTitle: '跨机项目',
          projectDir: macProjDir,
          repos: ['friday'],
          projectChannelId: null,
          agentId: 'ghost-dev',
          agentNodeId: 'node-offline',
          provider: 'codex',
          sessionId: 'sess-ghost',
        });
        assert.deepEqual(offlineRes, { status: 'skipped', reason: 'remote_unavailable' });

        // 4. Unbinding a REMOTE member with the SAME `agentId` as a LOCAL agent on Mac MUST NOT
        //    wipe the local agent's own queued onboarding on Mac!
        macEnv.agentsRepo.createAgent({
          id: 'win-dev',
          name: 'Mac 同名工程',
          isCoordinator: false,
          provider: 'claude',
          sessionId: 'sess-mac-same-id',
          workspaceDir: path.join(macEnv.tmpDir, 'agents', 'win-dev'),
          launchCwd: path.join(macEnv.tmpDir, 'agents', 'win-dev'),
        });
        let macBusy = true;
        const macDispatched: DispatchManagedPtyInput[] = [];
        const macLocalOnlyCoord = createGroupChatCoordinator({
          workbenchRoot: macEnv.tmpDir,
          groupChatService: macService,
          tasksService: { readTask: async () => macTask },
          syncService: macEnv.syncService,
          agentsRepository: macEnv.agentsRepo,
          dispatchPty: (input) => {
            macDispatched.push(input);
            return {
              status: 'reused',
              provider: input.provider,
              sessionId: input.sessionId ?? 'sess-mac-same-id',
              ptyKey: 'pty-mac-same-id',
              cwd: input.cwd,
            };
          },
          listTaskPtySnapshots: () => [],
          listAllPtySnapshots: () => [
            makePtySnapshot({
              ptyKey: 'pty-mac-same-id',
              taskId: 'proj-cross',
              provider: 'claude',
              sessionId: 'sess-mac-same-id',
              cwd: macEnv.tmpDir,
              busy: macBusy,
            }),
          ],
          subscribePtyLifecycle: () => () => {},
          registerHotPtyProtection: () => () => {},
          pollIntervalMs: 0,
          wakeupDebounceMs: 0,
          deliveryConfirmDelayMs: 0,
        });
        macLocalOnlyCoord.setRemoteOffboardingDispatcher(() => true);
        const localCh = macService.ensureProjectGroupChannel({
          projectId: 'proj-cross',
          projectNodeId: macEnv.peerId,
          projectTitle: '跨机项目',
          members: [{ agentId: 'win-dev', agentNodeId: macEnv.peerId, memberRole: 'member' }],
        }).channel;
        const queuedOnb = await macLocalOnlyCoord.wakeAgentForProjectOnboarding({
          projectId: 'proj-cross',
          projectTitle: '跨机项目',
          projectDir: macProjDir,
          projectChannelId: localCh.id,
          agentId: 'win-dev',
          agentNodeId: macEnv.peerId,
        });
        assert.equal(queuedOnb.status, 'queued_busy');

        // Now unbind the REMOTE `win-dev` (`node-win`) from `proj-cross` on Mac!
        const remoteSameIdOff = await macLocalOnlyCoord.wakeAgentForProjectOffboarding({
          projectNodeId: macEnv.peerId,
          projectId: 'proj-cross',
          projectTitle: '跨机项目',
          projectDir: macProjDir,
          projectChannelId: localCh.id,
          agentId: 'win-dev',
          agentNodeId: winEnv.peerId,
          provider: 'codex',
          sessionId: 'sess-win-dev',
        });
        assert.equal(remoteSameIdOff.status, 'remote_notified');

        // Local Mac `win-dev` becomes idle -> its queued onboarding MUST still flush intact!
        macBusy = false;
        await macLocalOnlyCoord.pollManagedPtysOnce();
        assert.equal(macDispatched.length, 1);
        assert.ok(macDispatched[0]!.prompt.includes('[项目入组通知'));
        macLocalOnlyCoord.stop();
      } finally {
        macSync.stop();
        winSync.stop();
      }
    } finally {
      winWss.close();
      await new Promise<void>((resolve) => winServer.close(() => resolve()));
      macEnv.cleanup();
      winEnv.cleanup();
    }
  });
});
